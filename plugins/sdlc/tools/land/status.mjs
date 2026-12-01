import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadDocsRepoConfig } from "./config.mjs";
import { projectContext, runGit } from "./git.mjs";
import { LOCK_NAME, isStale } from "./lock.mjs";
import { stageLabel } from "./guards.mjs";
import { listStates, stateKey, STAGES } from "./state.mjs";
import { prStatus, defaultExec } from "./pr.mjs";

const MAIN_LINE = STAGES.filter((s) => s !== "abandoned" && s !== "failed");
const HIDDEN = ["cleaned", "abandoned"];
const NO_PR_YET = ["setup", "in-progress", "docs-committed"];
const BEFORE_LANDED = MAIN_LINE.slice(0, MAIN_LINE.indexOf("landed"));
const COLUMNS = ["branch", "stage", "runs", "docs↑", "PR", "next"];

function readLock(commonDir) {
  try {
    const h = JSON.parse(readFileSync(join(commonDir, LOCK_NAME), "utf8"));
    return h && typeof h === "object" ? h : null;
  } catch {
    return null;
  }
}

function docsAheadOf(cfg, state) {
  if (!cfg.enabled || !state.worktree || !state.docs_path) return null;
  const docs = join(state.worktree, state.docs_path);
  if (!existsSync(docs)) return null;
  const r = runGit(["rev-list", "--count", `${cfg.remote}/${cfg.mainBranch}..HEAD`], { cwd: docs });
  const n = Number(r.stdout);
  return r.code === 0 && Number.isInteger(n) ? n : null;
}

function nextActionOf(s, derived) {
  if (derived) return `/sdlc:land ${s.branch} --docs-only`;
  switch (s.stage) {
    case "setup":
    case "in-progress":
    case "docs-committed":
      return `run the pipeline in ${s.worktree}`;
    case "landed":
      return `/sdlc:land cleanup ${s.branch}`;
    case "cleaned":
    case "abandoned":
      return "none";
    case "failed":
      return s.next_action || `/sdlc:land ${s.branch}`;
    default:
      return `/sdlc:land ${s.branch}`;
  }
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
  return listStates(commonDir)
    .filter((s) => !s.corrupt)
    .filter((s) => (branch ? s.branch === branch : all || !HIDDEN.includes(s.stage)))
    .map((s) => {
      const pr = needsPr(s) ? prStatus(s.branch, { cwd: mainRoot || cwd, exec }) : null;
      const derived = pr?.state === "MERGED" && BEFORE_LANDED.includes(s.stage === "failed" ? s.failed_at : s.stage) ? "pr-merged-externally" : null;
      return {
        ...s, pr, derived,
        lock: lock && lock.branch === s.branch ? lock : null,
        docsAhead: docsAheadOf(cfg, s),
        nextAction: nextActionOf(s, derived),
      };
    });
}

const prCell = (pr) => {
  if (!pr) return "—";
  const c = pr.checks;
  return c && (c.pass || c.fail || c.pending) ? `${pr.state} ${c.pass}✓ ${c.fail}✗${c.pending ? ` ${c.pending}…` : ""}` : pr.state;
};

export function renderStatus(rows) {
  const cells = rows.map((r) => [
    r.branch, `${stageLabel(r)}${r.derived ? ` (${r.derived})` : ""}`, String((r.runs ?? []).length),
    r.docsAhead == null ? "—" : String(r.docsAhead), prCell(r.pr), r.nextAction,
  ]);
  const widths = COLUMNS.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i]))).join(" | ");
  return [line(COLUMNS), ...cells.map(line)].join("\n");
}

function stageLine(row) {
  const at = row.stage === "failed" ? row.failed_at : row.stage;
  return MAIN_LINE.map((s) => (s === at ? `**[${s}]**` : s)).join(" → ");
}

export function renderHandoff(row) {
  const pr = row.pr;
  const stands = [`Branch \`${row.branch}\` is at \`${stageLabel(row)}\`.`, `Worktree: ${row.worktree}`];
  if (row.derived) stands.push(`Derived status: ${row.derived} (the PR is merged but the stage precedes landed).`);
  if (row.lock) stands.push(`Holds the merge lock (pid ${row.lock.pid} on ${row.lock.host}).`);
  const stage = [stageLine(row)];
  if (row.stage === "failed") stage.push(`Failed at \`${row.failed_at}\`: ${row.reason ?? "no reason recorded"}`);
  if (row.stage === "abandoned") stage.push("The branch was abandoned.");
  const prLines = pr
    ? [`State: ${pr.state}`, ...(pr.url ?[`URL: ${pr.url}`] : []), ...(pr.reviewDecision ? [`Review: ${pr.reviewDecision}`] : []),
      ...(pr.checks ? [`Checks: ${pr.checks.pass} passing, ${pr.checks.fail} failing, ${pr.checks.pending} pending`] : [])]
    : ["No pull request queried at this stage."];
  const runs = (row.runs ?? []).length ? row.runs.map((r) => `- ${r}`) : ["No runs recorded."];
  return `${[
    `# Land handoff: ${row.branch}`, "",
    "## Where it stands", ...stands, "",
    "## Runs", ...runs, "",
    "## Pull request", ...prLines, "",
    "## Merge stage", ...stage, "",
    "## Next step", row.nextAction,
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
  return `merge lock: held by ${h.branch ?? "unknown"} (pid ${h.pid} on ${h.host}${isStale(h) ? ", stale" : ""})`;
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
      const msg = `no land state for branch ${branch}`;
      return { code: 1, result: { error: msg }, text: msg };
    }
    if (values.handoff) {
      return { code: 0, result: { row, handoff_path: writeHandoff(commonDir, row) }, text: renderHandoff(row) };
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
