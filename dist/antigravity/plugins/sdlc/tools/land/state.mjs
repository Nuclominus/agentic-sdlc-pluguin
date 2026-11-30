import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STAGES = Object.freeze([
  "setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision",
  "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
  "docs-pushed", "code-pushed", "landed", "cleaned", "abandoned", "failed",
]);

export const LOCAL_LANDING = Object.freeze([
  "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
]);

const RESUMABLE = [...LOCAL_LANDING, "docs-pushed", "code-pushed"];

export const TRANSITIONS = {
  "setup": ["in-progress"],
  "in-progress": ["in-progress", "docs-committed"],
  "docs-committed": ["in-progress", "pr-open", "awaiting-decision"],
  "pr-open": ["in-progress", "awaiting-decision"],
  "awaiting-decision": [
    "in-progress", "landing:docs-merged-local", "landing:code-merged-local", "abandoned",
  ],
  "landing:docs-merged-local": [
    "landing:code-merged-local", "landing:gitlink-bumped", "landing:docs-merged-local", "failed",
  ],
  "landing:code-merged-local": [
    "landing:gitlink-bumped", "code-pushed", "landing:docs-merged-local", "landing:code-merged-local", "failed",
  ],
  "landing:gitlink-bumped": [
    "docs-pushed", "landing:docs-merged-local", "landing:code-merged-local", "failed",
  ],
  "docs-pushed": ["code-pushed", "failed"],
  "code-pushed": ["landed", "failed"],
  "landed": ["cleaned"],
  "cleaned": [],
  "abandoned": [],
  "failed": ["awaiting-decision", ...RESUMABLE, "abandoned"],
};

const landDir = (commonDir) => join(commonDir, "sdlc", "land");

export const stateKey = (branch) => encodeURIComponent(branch);

const stateFile = (commonDir, branch) => join(landDir(commonDir), `${stateKey(branch)}.json`);

function parse(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read land state ${file}: ${e.message}`);
  }
}

export function readState(commonDir, branch) {
  const file = stateFile(commonDir, branch);
  return existsSync(file) ? parse(file) : null;
}

export function writeState(commonDir, branch, state) {
  const dir = landDir(commonDir);
  mkdirSync(dir, { recursive: true });
  const next = { ...state, updated_at: new Date().toISOString() };
  const file = stateFile(commonDir, branch);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  try {
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return next;
}

export function listStates(commonDir) {
  const dir = landDir(commonDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => parse(join(dir, f)));
}

function canLeaveFailed(state, to) {
  const local = LOCAL_LANDING.includes(state.failed_at);
  if (to === "awaiting-decision") return local;
  if (!RESUMABLE.includes(to)) return true;
  if (local && (to === "landing:docs-merged-local" || to === "landing:code-merged-local")) return true;
  return STAGES.indexOf(to) >= STAGES.indexOf(state.failed_at);
}

export function transition(state, to, extra = {}) {
  const from = state.stage;
  const legal = TRANSITIONS[from] ?? [];
  if (!legal.includes(to) || (from === "failed" && !canLeaveFailed(state, to))) {
    throw new Error(`illegal transition ${from} -> ${to}`);
  }
  const { run, failed_at, reason, next_action, ...rest } = extra;
  if (to === "failed") Object.assign(rest, { failed_at, reason, next_action });
  const next = { ...state, ...rest, stage: to };
  if (from === "failed") {
    delete next.failed_at;
    delete next.reason;
    delete next.next_action;
  }
  if (to === "failed") next.failed_at = rest.failed_at ?? from;
  if (run !== undefined && !(state.runs ?? []).includes(run)) next.runs = [...(state.runs ?? []), run];
  next.history = [...(state.history ?? []), { from, to, at: new Date().toISOString() }];
  return next;
}

export function canStartRun(state) {
  const { stage } = state;
  if (["setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision"].includes(stage)) return { ok: true };
  if (stage === "failed" && LOCAL_LANDING.includes(state.failed_at)) return { ok: true };
  if (stage === "failed") return { ok: false, reason: `landing failed at ${state.failed_at}; only land may continue` };
  if (stage === "landed" || stage === "cleaned") return { ok: false, reason: "branch is landed and closed" };
  if (stage === "abandoned") return { ok: false, reason: "branch is abandoned" };
  return { ok: false, reason: `stage ${stage} is past the point of no return; only land may continue` };
}
