import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { loadDocsRepoConfig, PR_MODES } from "./config.mjs";
import { projectContext, runGit } from "./git.mjs";
import { LOCK_NAME, isStale } from "./lock.mjs";
import { stageLabel, docsPushedStage, codeNotPushed, unsealedRuns, isRepo } from "./guards.mjs";
import { listStates, stateKey, STAGES, LOCAL_LANDING, PR_LANDING, DOCS_FIRST_LANDING } from "./state.mjs";
import { prStatus, prView, prFor, defaultExec, failFast } from "./pr.mjs";

const PR_PATH = [...PR_LANDING, ...DOCS_FIRST_LANDING];
const MAIN_LINE = STAGES.filter((s) => s !== "abandoned" && s !== "failed" && !PR_PATH.includes(s));
const UNTIL_DECISION = MAIN_LINE.slice(0, MAIN_LINE.indexOf("awaiting-decision") + 1);
const LINES = {
  local: MAIN_LINE,
  pr: [...UNTIL_DECISION, ...PR_LANDING, "landed", "cleaned"],
  "pr-docs-first": [...UNTIL_DECISION, ...DOCS_FIRST_LANDING, "landed", "cleaned"],
};
const MODE_TEXT = {
  pr: "Landing mode: pr (code PR, then docs PR, then a docs submodule bump PR).",
  "pr-docs-first": "Landing mode: pr-docs-first (docs PR first, then a commit pinning the docs submodule on the code PR; no bump PR).",
};
const HIDDEN = ["cleaned", "abandoned"];
const NO_PR_YET = ["setup", "in-progress", "docs-committed"];
const DERIVABLE = ["docs-committed", "pr-open", "awaiting-decision", ...LOCAL_LANDING, "docs-pushed"];
const DOCS_DONE = ["docs-pushed", "code-pushed", "landed", "cleaned"];
const PR_STATES = ["OPEN", "MERGED", "CLOSED"];
const UNKNOWN_HINT = "gh unavailable, not authenticated, or offline";
const BLOCKING_NOTE = {
  certain: "docs already on main, code not landed — blocks other lands; abandon is closed",
  likely: "docs may already be on main, code not landed — likely blocks other lands; abandon may be refused",
};
const RUN_FREE = ["landed", "cleaned", "abandoned", "code-pushed"];
const COLUMNS = ["branch", "stage", "runs", "docs↑", "PR", "next"];

const resumeAt = (s) => (s.stage === "failed" ? s.failed_at : s.stage);
const blockKind = (s) => (PR_PATH.includes(resumeAt(s)) ? null : docsPushedStage(s) ? "certain" : codeNotPushed(s) && s.docs_published ? "likely" : null);
const isLandAction = (a) => /(^|then )\/sdlc:land (?!cleanup )/.test(a);

const LOCAL_ONLY = [...LOCAL_LANDING, "docs-pushed", "code-pushed", "landed", "cleaned", "abandoned"];
function landingModeOf(s, cfg) {
  const at = resumeAt(s);
  if (PR_MODES.includes(s.landing_mode)) return s.landing_mode;
  if (DOCS_FIRST_LANDING.includes(at)) return "pr-docs-first";
  if (PR_LANDING.includes(at)) return "pr";
  return PR_MODES.includes(cfg.landing?.mode) && !LOCAL_ONLY.includes(at) ? cfg.landing.mode : "local";
}
const REVIEW_TEXT = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };
const WAITS_ON = {
  "pr:code-merging": ["code", "code_pr"], "pr:docs-merging": ["docs", "docs_pr"], "pr:bump-merging": ["bump", "bump_pr"],
  "docs-first:docs-merging": ["docs", "docs_pr"], "docs-first:pin-pushed": ["code", "code_pr"], "docs-first:code-merging": ["code", "code_pr"],
};
const PR_KINDS = [["Code PR", "code_pr"], ["Docs PR", "docs_pr"], ["Bump PR", "bump_pr"]];

export const normaliseNext = (text) => String(text).replace(/(^|then )land (?=\S)/g, "$1/sdlc:land ");

function readLock(commonDir) {
  let raw;
  try {
    raw = readFileSync(join(commonDir, LOCK_NAME), "utf8");
  } catch (e) {
    return e.code === "ENOENT" ? null : { corrupt: true };
  }
  try {
    const h = JSON.parse(raw);
    return h && typeof h === "object" ? h : { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

const UNREADABLE_LOCK = "lock file unreadable — run /sdlc:doctor";
const holderText = (h) => `pid ${h.pid} on ${h.host}${isStale(h) ? ", stale" : ""}`;

function docsAheadOf(cfg, state) {
  if (!cfg.enabled || !state.worktree || !state.docs_path || DOCS_DONE.includes(resumeAt(state))) return null;
  const docs = join(state.worktree, state.docs_path);
  if (!existsSync(docs)) return null;
  const r = runGit(["rev-list", "--count", `${cfg.remote}/${cfg.mainBranch}..refs/heads/${state.branch}`], { cwd: docs });
  const n = Number(r.stdout);
  return r.code === 0 && Number.isInteger(n) ? n : null;
}

function prRef(pr) {
  if (typeof pr === "string") return { url: pr, number: null };
  return pr && typeof pr === "object" ? { url: pr.url ?? null, number: pr.number ?? null } : null;
}

const sameUrl = (a, b) => a.toLowerCase().replace(/\/+$/, "") === b.toLowerCase().replace(/\/+$/, "");

function otherPr(ref, pr) {
  if (!ref || !pr || !PR_STATES.includes(pr.state)) return false;
  if (ref.number != null && pr.number != null) return ref.number !== pr.number;
  return Boolean(ref.url && pr.url && !sameUrl(ref.url, pr.url));
}

function currentError(s) {
  const le = s.last_error;
  if (!le || !["failed", "awaiting-decision"].includes(s.stage)) return false;
  if (s.stage === "failed") return true;
  const at = Date.parse(le.at);
  return !(s.history ?? []).some((h) => Date.parse(h.at) > at);
}

function openRunsOf(s) {
  if (!s.worktree || RUN_FREE.includes(resumeAt(s)) || !existsSync(s.worktree)) return [];
  return unsealedRuns(s.worktree);
}

function nextActionOf(s, { derived, openRuns, errorCurrent }) {
  if (openRuns.length) return `finish or seal run(s) ${openRuns.join(", ")} in ${s.worktree}`;
  if (derived) return `/sdlc:land ${s.branch} --docs-only`;
  if (errorCurrent && s.last_error.next_action) return normaliseNext(s.last_error.next_action);
  switch (s.stage) {
    case "setup":
    case "in-progress":
      return `run the pipeline in ${s.worktree}`;
    case "landed":
      return `/sdlc:land cleanup ${s.branch}`;
    case "cleaned":
    case "abandoned":
      return "none";
    case "failed":
      return s.next_action ? normaliseNext(s.next_action) : `/sdlc:land ${s.branch}`;
    default:
      return `/sdlc:land ${s.branch}`;
  }
}

function docsCheckout(mainRoot, cfg, s) {
  if (!mainRoot || !cfg.path) return null;
  const own = s.worktree && s.docs_path ? join(s.worktree, s.docs_path) : null;
  return [join(mainRoot, cfg.worktreesDir, "_integration", cfg.path), own, join(mainRoot, cfg.path)].find((d) => d && isRepo(d)) ?? null;
}

export function waitingPr(s, ctx) {
  const [kind, field] = WAITS_ON[resumeAt(s)] ?? [];
  return kind ? viewLandingPr(s, kind, field, ctx) : null;
}

function replacementOf(s, { mainRoot, cfg, gh }) {
  try {
    const r = prFor(s.branch, cfg.baseBranch, { cwd: mainRoot, exec: gh });
    if (!(r.number > s.code_pr.number) || !["OPEN", "MERGED"].includes(r.state) || r.crossRepo || r.base !== cfg.baseBranch) return null;
    if (r.state !== "MERGED" || !r.headOid) return r;
    const tip = runGit(["rev-parse", "--verify", "-q", `refs/heads/${s.branch}`], { cwd: mainRoot });
    return tip.code !== 0 || runGit(["merge-base", "--is-ancestor", tip.stdout, r.headOid], { cwd: mainRoot }).code === 0 ? r : null;
  } catch {
    return null;
  }
}

function heldCodePr(s, ctx, waitingOn) {
  const atDocs = resumeAt(s) === "docs-first:docs-merging";
  const v = atDocs ? viewLandingPr(s, "code", "code_pr", ctx) : waitingOn?.kind === "code" ? waitingOn : null;
  if (!v || !s.code_pr?.number) return null;
  const want = ctx.cfg.baseBranch;
  const moved = v.base && v.base !== want;
  const held = { ...v, merged_into: v.state === "MERGED" && moved ? v.base : null, retarget_to: v.state === "OPEN" && moved ? want : null, base_to: want };
  if (!held.merged_into && !held.retarget_to && v.state !== "CLOSED") return null;
  const next = replacementOf(s, ctx);
  if (next) return atDocs ? null : { ...held, replaced_by: next.number };
  return held;
}

export function earlyDocsPr(s, ctx) {
  if (resumeAt(s) !== "pr:code-merging" || !s.docs_pr?.number) return null;
  const v = viewLandingPr(s, "docs", "docs_pr", ctx);
  return v?.state === "MERGED" ? v : null;
}

export function viewLandingPr(s, kind, field, { mainRoot, cfg, gh }) {
  const ref = s[field];
  if (!ref?.number) return null;
  const cwd = kind === "docs" ? docsCheckout(mainRoot, cfg, s) : mainRoot;
  const base = { kind, number: ref.number, url: ref.url ?? null };
  if (!cwd || !existsSync(cwd)) return { ...base, state: "UNKNOWN", reason: `no ${kind === "docs" ? "docs " : ""}checkout to query gh from` };
  try {
    const v = prView(ref.number, { cwd, exec: gh });
    return { ...base, url: v.url ?? base.url, state: v.state, base: v.base, checks: v.checks, reviewDecision: v.reviewDecision, mergeable: v.mergeable, autoMerge: v.autoMerge };
  } catch (e) {
    return { ...base, state: "UNKNOWN", reason: e.message };
  }
}

export function prNextAction(s, w, early = null) {
  const land = `/sdlc:land ${s.branch}`;
  if (w?.state === "UNKNOWN" && /no (docs )?checkout/.test(w.reason ?? "")) return land;
  if (w?.state === "UNKNOWN") return `check gh (installed, gh auth status, network), then ${land}`;
  if (w?.replaced_by) return `/sdlc:land ${s.branch} (it follows code PR #${w.replaced_by})`;
  if (w?.merged_into) return `code PR #${w.number} was merged into ${w.merged_into}; open a new pull request from ${s.branch} into ${w.base_to}, then ${land} (it follows the new one); or /sdlc:land abandon ${s.branch}`;
  if (!w || !["OPEN", "CLOSED"].includes(w.state)) return land;
  const label = `${w.kind} PR #${w.number}`;
  if (w.state === "CLOSED") {
    if (w.kind === "code" && early) return `reopen ${label}, then ${land}; docs PR #${early.number} is already merged, so abandon is closed (/sdlc:doctor shows the manual way out)`;
    if (w.kind === "code") return `reopen ${label}, then ${land}; or /sdlc:land abandon ${s.branch}`;
    if (w.kind === "docs") return `reopen ${label} or open a new docs PR for ${s.branch}, then ${land}`;
    return land;
  }
  if (w.retarget_to) return `retarget ${label} to ${w.retarget_to}, then ${land}; or /sdlc:land abandon ${s.branch}`;
  if (w.kind === "bump" && w.mergeable !== "MERGEABLE") return land;
  if (w.mergeable === "CONFLICTING") return `resolve the conflicts in ${label}, then ${land}`;
  if (!w.autoMerge) return land;
  if (w.checks?.fail) return `checks are failing on ${label}; fix the required ones (it merges automatically afterwards), then ${land}`;
  if (w.reviewDecision === "CHANGES_REQUESTED") return `address the requested changes on ${label} (it merges automatically afterwards), then ${land}`;
  return `wait for ${label} to merge (${waitText(w)}), then ${land}`;
}

function waitText(w) {
  const c = w.checks;
  const parts = [w.autoMerge ? "auto-merge is on" : "auto-merge is off", REVIEW_TEXT[w.reviewDecision] ?? null];
  if (c && (c.pass || c.fail || c.pending)) parts.push(`checks ${c.pass}✓ ${c.fail}✗ ${c.pending}…`);
  return parts.filter(Boolean).join(", ");
}

function inRemoteBase(mainRoot, cfg, branch) {
  if (!cfg.enabled || !mainRoot) return false;
  return runGit(["merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/remotes/${cfg.remote}/${cfg.baseBranch}`], { cwd: mainRoot }).code === 0;
}

function needsPr(s) {
  if (HIDDEN.includes(s.stage) || s.stage === "landed") return false;
  return !(NO_PR_YET.includes(s.stage) && !s.pr);
}

export function collectStatus({ cwd, branch = null, all = false, exec = defaultExec }) {
  const { commonDir, mainRoot } = projectContext(cwd);
  if (!commonDir) return [];
  const cfg = mainRoot ? loadDocsRepoConfig(mainRoot) : { enabled: false };
  const lock = readLock(commonDir);
  const gh = failFast(exec);
  const states = listStates(commonDir).filter((s) => !s.corrupt);
  const blocker = states.find((s) => blockKind(s) === "certain") ?? states.find((s) => blockKind(s) === "likely");
  const blockedBy = blocker && blockKind(blocker);
  return states
    .filter((s) => (branch ? s.branch === branch : all || !HIDDEN.includes(s.stage)))
    .map((s) => {
      const pr_ref = prRef(s.pr);
      const live = needsPr(s) ? prStatus(s.branch, { cwd: mainRoot || cwd, exec: gh }) : null;
      const mismatch = otherPr(pr_ref, live) ? live : null;
      const pr = mismatch ? null : live;
      const landing = landingModeOf(s, cfg);
      const inPrMode = landing !== "local";
      const merged = !inPrMode && pr?.state === "MERGED" && DERIVABLE.includes(resumeAt(s));
      const derived = merged && inRemoteBase(mainRoot, cfg, s.branch) ? "pr-merged-externally" : null;
      const kind = blockKind(s);
      const openRuns = openRunsOf(s);
      const errorCurrent = currentError(s);
      const waitingOn = resumeAt(s) in WAITS_ON ? waitingPr(s, { mainRoot, cfg, gh }) : null;
      const held = heldCodePr(s, { mainRoot, cfg, gh }, waitingOn);
      const waiting = held ?? waitingOn;
      const early = waiting && waiting.state !== "UNKNOWN" ? earlyDocsPr(s, { mainRoot, cfg, gh }) : null;
      const failedStep = s.last_error?.step ?? "";
      const liveOverFailure = s.stage === "failed" && /^gh-|-pr-merge$|^(code|docs|bump)-pr$/.test(failedStep) &&
        ((waiting?.state === "MERGED" && (failedStep !== "code-pr" || /closed without merging/.test(s.last_error?.reason ?? ""))) || (waiting?.state === "OPEN" && waiting.autoMerge));
      const proposed = !openRuns.length && (resumeAt(s) in WAITS_ON) && (liveOverFailure || (!errorCurrent && s.stage in WAITS_ON))
        ? prNextAction(s, waiting, early) : nextActionOf(s, { derived, openRuns, errorCurrent });
      const blocks = blocker && blocker.branch !== s.branch && (!kind || blockedBy === "certain");
      const blocked = Boolean(blocks && isLandAction(proposed));
      const finish = `finish /sdlc:land ${blocker?.branch} first`;
      return {
        ...s, pr, pr_ref, waiting, pr_mode: inPrMode, landing, local_landing: !inPrMode && cfg.enabled && !HIDDEN.includes(s.stage), config_warnings: cfg.warnings ?? [], pr_mismatch: mismatch ? (mismatch.url ?? `#${mismatch.number}`) : null, derived,
        note: kind ? BLOCKING_NOTE[kind] : early ? `docs PR #${early.number} merged before the code PR: docs on the docs main branch describe unmerged code`
          : held && !held.replaced_by && waitingOn?.kind === "docs" && waitingOn.autoMerge ? `docs PR #${waitingOn.number} still has auto-merge on while code PR #${held.number} cannot land; /sdlc:land ${s.branch} turns it off` : null, openRuns, last_error_current: errorCurrent,
        lock: lock && (lock.corrupt || lock.branch === s.branch) ? lock : null,
        docsAhead: docsAheadOf(cfg, s),
        nextAction: !blocked ? proposed : blockedBy === "likely" ? `likely blocked: ${finish}` : finish,
        ...(blocked && blockedBy === "likely" ? { blockedLand: proposed } : {}),
      };
    });
}

const prCell = (pr, ref, waiting) => {
  if (waiting) return `${waiting.kind} #${waiting.number} ${prCell(waiting, null, null)}`;
  if (!pr) return ref?.url ?? "—";
  const c = pr.checks;
  return c && (c.pass || c.fail || c.pending) ? `${pr.state} ${c.pass}✓ ${c.fail}✗${c.pending ? ` ${c.pending}…` : ""}` : pr.state;
};

export function renderStatus(rows) {
  const cells = rows.map((r) => [
    r.branch, `${stageLabel(r)}${r.derived ? ` (${r.derived})` : ""}`, String((r.runs ?? []).length),
    r.docsAhead == null ? "—" : String(r.docsAhead), prCell(r.pr, r.pr_ref, r.waiting), r.nextAction,
  ]);
  const widths = COLUMNS.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i]))).join(" | ");
  return [line(COLUMNS), ...cells.map(line)].join("\n");
}

function stageLine(row) {
  const at = resumeAt(row);
  const line = LINES[row.landing ?? (row.pr_mode ? "pr" : "local")] ?? MAIN_LINE;
  return line.map((s) => (s === at ? `**[${s}]**` : s)).join(" → ");
}

function prLines(row) {
  const { pr, pr_ref: ref } = row;
  const url = pr?.url ?? ref?.url;
  const lines = [];
  if (pr) lines.push(`State: ${pr.state}${pr.state === "UNKNOWN" ? ` (${pr.reason ?? UNKNOWN_HINT})` : ""}`);
  else if (row.pr_mismatch) lines.push(`gh returned a different pull request for this branch (${row.pr_mismatch}); ignored.`);
  else if (ref) lines.push("Live status not queried at this stage.");
  else return ["No pull request queried at this stage.", ...(row.pr_mode ? landingPrLines(row) : [])];
  if (url) lines.push(`URL: ${url}`);
  if (pr?.reviewDecision) lines.push(`Review: ${pr.reviewDecision}`);
  if (pr?.checks) lines.push(`Checks: ${pr.checks.pass} passing, ${pr.checks.fail} failing, ${pr.checks.pending} pending`);
  return row.pr_mode ? [...lines, ...landingPrLines(row)] : lines;
}

function landingPrLines(row) {
  const lines = PR_KINDS.filter(([, f]) => row[f]?.number).map(([label, f]) => `${label}: #${row[f].number}${row[f].url ? ` ${row[f].url}` : ""}`);
  const w = row.waiting;
  if (w) {
    const extra = [w.state === "UNKNOWN" ? (w.reason ?? UNKNOWN_HINT) : null, w.state === "OPEN" ? waitText(w) : null, w.mergeable === "CONFLICTING" ? "conflicting" : null];
    lines.push(`Waiting on: ${w.kind} PR #${w.number} — ${w.state}${extra.some(Boolean) ? ` (${extra.filter(Boolean).join("; ")})` : ""}`);
  }
  return lines.length ? ["", `Landing pull requests (${row.landing ?? "pr"} mode):`, ...lines] : [];
}

export function renderHandoff(row) {
  const worktree = row.worktree ? `${row.worktree}${existsSync(row.worktree) ? "" : " (removed)"}` : "none recorded";
  const stands = [`Branch \`${row.branch}\` is at \`${stageLabel(row)}\`.`, `Worktree: ${worktree}`];
  if (row.pr_mode) stands.push(MODE_TEXT[row.landing] ?? MODE_TEXT.pr);
  else if (row.local_landing) stands.push("Landing mode: local (merge and push here, straight to the code base branch and the docs main branch; no pull requests).");
  for (const w of row.config_warnings ?? []) stands.push(`Config warning: ${w}`);
  if (row.note) stands.push(`Note: ${row.note}.`);
  if (row.openRuns?.length) stands.push(`Open run(s): ${row.openRuns.join(", ")} — finish or seal them before landing.`);
  if (row.derived) stands.push(`Derived status: ${row.derived} (the PR is merged but the stage precedes landed).`);
  if (row.lock?.corrupt) stands.push(`Merge lock: ${UNREADABLE_LOCK}.`);
  else if (row.lock) stands.push(`Holds the merge lock (${holderText(row.lock)}).`);
  const stage = [stageLine(row)];
  if (row.stage === "failed") stage.push(`Failed at \`${row.failed_at}\`: ${row.reason ?? "no reason recorded"}`);
  if (row.stage === "abandoned") stage.push("The branch was abandoned.");
  const le = row.last_error;
  if (le) {
    const current = row.last_error_current;
    const repeated = row.stage === "failed" && le.reason === row.reason;
    const why = repeated ? "." : `: ${le.reason ?? "no reason recorded"}`;
    stage.push(`${current ? "Last" : "Earlier"} land attempt failed at step \`${le.step ?? "unknown"}\`${le.at ? ` (${le.at})` : ""}${why}`);
    if (current && le.next_action) stage.push(`Its next step: ${normaliseNext(le.next_action)}`);
  }
  const runs = (row.runs ?? []).length ? row.runs.map((r) => `- ${r}`) : ["No runs recorded."];
  return `${[
    `# Land handoff: ${row.branch}`, "",
    "## Where it stands", ...stands, "",
    "## Runs", ...runs, "",
    "## Pull request", ...prLines(row), "",
    "## Merge stage", ...stage, "",
    "## Next step", row.nextAction, ...(row.blockedLand ? [`If you insist: ${row.blockedLand}`] : []),
  ].join("\n")}\n`;
}

export function writeHandoff(commonDir, row) {
  const dir = join(commonDir, "sdlc", "land");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${stateKey(row.branch)}.md`);
  writeFileSync(file, renderHandoff(row));
  return file;
}

function lockLine(h) {
  return `merge lock: ${h.corrupt ? UNREADABLE_LOCK : `held by ${h.branch ?? "unknown"} (${holderText(h)})`}`;
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { all: { type: "boolean" }, handoff: { type: "boolean" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const { positionals, values } = parsed;
  const usage = (msg) => ({ code: 2, result: { error: msg }, text: msg });
  if (positionals.length > 1) return usage("usage: status [<branch>] [--all] [--handoff] [--json]");
  if (values.handoff && positionals.length !== 1) return usage("--handoff requires exactly one branch");
  const { commonDir } = projectContext(ctx.cwd);
  if (!commonDir) {
    const msg = "not inside a git repository";
    return { code: 1, result: { error: msg }, text: msg };
  }
  const exec = ctx.exec ?? defaultExec;
  const [branch] = positionals;
  if (branch) {
    const [row] = collectStatus({ cwd: ctx.cwd, branch, exec });
    if (!row) {
      const bad = listStates(commonDir).find((s) => s.corrupt && basename(s.file) === `${stateKey(branch)}.json`);
      const msg = bad ? `land state for branch ${branch} is corrupt (${bad.error}); run /sdlc:doctor` : `no land state for branch ${branch}`;
      return { code: 1, result: { error: msg }, text: msg };
    }
    if (values.handoff) {
      const handoff_path = writeHandoff(commonDir, row);
      return { code: 0, result: { row, handoff_path }, text: `${renderHandoff(row)}handoff: ${handoff_path}` };
    }
    return { code: 0, result: { lock: readLock(commonDir), rows: [row], corrupt: [] }, text: renderStatus([row]) };
  }
  const rows = collectStatus({ cwd: ctx.cwd, all: values.all, exec });
  const corrupt = listStates(commonDir).filter((s) => s.corrupt);
  const lock = readLock(commonDir);
  const text = [
    ...(lock ? [lockLine(lock)] : []),
    rows.length ? renderStatus(rows) : "no active land branches",
    ...(corrupt.length ? ["", "corrupt state files (run /sdlc:doctor):", ...corrupt.map((c) => `  ${c.file}: ${c.error}`)] : []),
  ].join("\n");
  return { code: 0, result: { lock, rows, corrupt }, text };
}
