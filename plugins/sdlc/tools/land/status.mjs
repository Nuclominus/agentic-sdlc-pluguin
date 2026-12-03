import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { loadDocsRepoConfig } from "./config.mjs";
import { projectContext, runGit } from "./git.mjs";
import { LOCK_NAME, isStale } from "./lock.mjs";
import { stageLabel, docsPushedStage, codeNotPushed, unsealedRuns } from "./guards.mjs";
import { listStates, stateKey, STAGES, LOCAL_LANDING, PR_LANDING } from "./state.mjs";
import { prStatus, defaultExec, failFast } from "./pr.mjs";

const MAIN_LINE = STAGES.filter((s) => s !== "abandoned" && s !== "failed" && !PR_LANDING.includes(s));
const PR_LINE = [...MAIN_LINE.slice(0, MAIN_LINE.indexOf("awaiting-decision") + 1), ...PR_LANDING, "landed", "cleaned"];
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
const blockKind = (s) => (docsPushedStage(s) ? "certain" : codeNotPushed(s) && s.docs_published ? "likely" : null);
const isLandAction = (a) => /(^|then )\/sdlc:land (?!cleanup )/.test(a);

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
      const merged = pr?.state === "MERGED" && DERIVABLE.includes(resumeAt(s));
      const derived = merged && inRemoteBase(mainRoot, cfg, s.branch) ? "pr-merged-externally" : null;
      const kind = blockKind(s);
      const openRuns = openRunsOf(s);
      const errorCurrent = currentError(s);
      const proposed = nextActionOf(s, { derived, openRuns, errorCurrent });
      const blocks = blocker && blocker.branch !== s.branch && (!kind || blockedBy === "certain");
      const blocked = Boolean(blocks && isLandAction(proposed));
      const finish = `finish /sdlc:land ${blocker?.branch} first`;
      return {
        ...s, pr, pr_ref, pr_mismatch: mismatch ? (mismatch.url ?? `#${mismatch.number}`) : null, derived,
        note: kind ? BLOCKING_NOTE[kind] : null, openRuns, last_error_current: errorCurrent,
        lock: lock && (lock.corrupt || lock.branch === s.branch) ? lock : null,
        docsAhead: docsAheadOf(cfg, s),
        nextAction: !blocked ? proposed : blockedBy === "likely" ? `likely blocked: ${finish}` : finish,
        ...(blocked && blockedBy === "likely" ? { blockedLand: proposed } : {}),
      };
    });
}

const prCell = (pr, ref) => {
  if (!pr) return ref?.url ?? "—";
  const c = pr.checks;
  return c && (c.pass || c.fail || c.pending) ? `${pr.state} ${c.pass}✓ ${c.fail}✗${c.pending ? ` ${c.pending}…` : ""}` : pr.state;
};

export function renderStatus(rows) {
  const cells = rows.map((r) => [
    r.branch, `${stageLabel(r)}${r.derived ? ` (${r.derived})` : ""}`, String((r.runs ?? []).length),
    r.docsAhead == null ? "—" : String(r.docsAhead), prCell(r.pr, r.pr_ref), r.nextAction,
  ]);
  const widths = COLUMNS.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i]))).join(" | ");
  return [line(COLUMNS), ...cells.map(line)].join("\n");
}

function stageLine(row) {
  const at = resumeAt(row);
  const line = row.landing_mode === "pr" || PR_LANDING.includes(at) ? PR_LINE : MAIN_LINE;
  return line.map((s) => (s === at ? `**[${s}]**` : s)).join(" → ");
}

function prLines(row) {
  const { pr, pr_ref: ref } = row;
  const url = pr?.url ?? ref?.url;
  const lines = [];
  if (pr) lines.push(`State: ${pr.state}${pr.state === "UNKNOWN" ? ` (${pr.reason ?? UNKNOWN_HINT})` : ""}`);
  else if (row.pr_mismatch) lines.push(`gh returned a different pull request for this branch (${row.pr_mismatch}); ignored.`);
  else if (ref) lines.push("Live status not queried at this stage.");
  else return ["No pull request queried at this stage."];
  if (url) lines.push(`URL: ${url}`);
  if (pr?.reviewDecision) lines.push(`Review: ${pr.reviewDecision}`);
  if (pr?.checks) lines.push(`Checks: ${pr.checks.pass} passing, ${pr.checks.fail} failing, ${pr.checks.pending} pending`);
  return lines;
}

export function renderHandoff(row) {
  const worktree = row.worktree ? `${row.worktree}${existsSync(row.worktree) ? "" : " (removed)"}` : "none recorded";
  const stands = [`Branch \`${row.branch}\` is at \`${stageLabel(row)}\`.`, `Worktree: ${worktree}`];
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
