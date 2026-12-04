import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STAGES = Object.freeze([
  "setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision",
  "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
  "docs-pushed", "code-pushed", "pr:code-merging", "pr:docs-merging", "pr:bump-merging",
  "docs-first:docs-merging", "docs-first:pin-pushed", "docs-first:code-merging",
  "landed", "cleaned", "abandoned", "failed",
]);

export const LOCAL_LANDING = Object.freeze([
  "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
]);

export const PR_LANDING = Object.freeze(["pr:code-merging", "pr:docs-merging", "pr:bump-merging"]);

export const DOCS_FIRST_LANDING = Object.freeze(["docs-first:docs-merging", "docs-first:pin-pushed", "docs-first:code-merging"]);

const RESUMABLE = [...LOCAL_LANDING, "docs-pushed", "code-pushed", ...PR_LANDING, ...DOCS_FIRST_LANDING];

export const TRANSITIONS = {
  "setup": ["in-progress", "abandoned"],
  "in-progress": ["in-progress", "docs-committed", "awaiting-decision", "pr-open", "abandoned"],
  "docs-committed": ["in-progress", "pr-open", "awaiting-decision", "abandoned"],
  "pr-open": ["in-progress", "awaiting-decision", "abandoned"],
  "awaiting-decision": [
    "in-progress", "landing:docs-merged-local", "landing:code-merged-local", "pr:code-merging", ...DOCS_FIRST_LANDING, "abandoned",
  ],
  "landing:docs-merged-local": [
    "landing:code-merged-local", "landing:gitlink-bumped", "landing:docs-merged-local", "failed", "abandoned",
  ],
  "landing:code-merged-local": [
    "landing:gitlink-bumped", "code-pushed", "landing:docs-merged-local", "landing:code-merged-local", "failed", "abandoned",
  ],
  "landing:gitlink-bumped": [
    "docs-pushed", "landing:docs-merged-local", "landing:code-merged-local", "failed", "abandoned",
  ],
  "docs-pushed": ["code-pushed", "failed"],
  "code-pushed": ["landed", "failed"],
  "pr:code-merging": ["pr:docs-merging", "pr:bump-merging", "landed", "failed", "abandoned"],
  "pr:docs-merging": ["pr:bump-merging", "landed", "failed"],
  "pr:bump-merging": ["landed", "failed"],
  "docs-first:docs-merging": ["docs-first:pin-pushed", "docs-first:code-merging", "failed", "abandoned"],
  "docs-first:pin-pushed": ["docs-first:code-merging", "failed", "abandoned"],
  "docs-first:code-merging": ["landed", "failed", "abandoned"],
  "landed": ["cleaned"],
  "cleaned": [],
  "abandoned": [],
  "failed": ["awaiting-decision", ...RESUMABLE, "abandoned"],
};

export class IllegalTransition extends Error {}

const landDir = (commonDir) => join(commonDir, "sdlc", "land");
export const stateFileOf = (commonDir, branch) => join(landDir(commonDir), `${stateKey(branch)}.json`);

export const stateKey = (branch) => encodeURIComponent(branch);

const stateFile = (commonDir, branch) => join(landDir(commonDir), `${stateKey(branch)}.json`);

function parse(file) {
  let s;
  try {
    s = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read land state ${file}: ${e.message}`);
  }
  const why = shapeError(s);
  if (why) throw new Error(`${file} is not a land state: ${why}`);
  return s;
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
    .map((f) => {
      try {
        return parse(join(dir, f));
      } catch (e) {
        return { file: join(dir, f), corrupt: true, error: e.message };
      }
    });
}

function shapeError(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return "not a JSON object";
  if (typeof s.branch !== "string" || !s.branch) return "branch is missing";
  if (!STAGES.includes(s.stage)) return `unknown stage ${JSON.stringify(s.stage)}`;
  for (const k of ["runs", "history"]) if (s[k] != null && !Array.isArray(s[k])) return `${k} is not a list`;
  return null;
}

function canLeaveFailed(state, to) {
  const at = state.failed_at;
  if (!STAGES.includes(at) || !TRANSITIONS[at].includes("failed")) return false;
  const local = LOCAL_LANDING.includes(at);
  if (to === "abandoned" && (at === "pr:code-merging" || DOCS_FIRST_LANDING.includes(at))) return true;
  if (to === "awaiting-decision" || to === "abandoned") return local;
  if (!RESUMABLE.includes(to)) return true;
  if (to === at || TRANSITIONS[at].includes(to)) return true;
  return local && (to === "landing:docs-merged-local" || to === "landing:code-merged-local");
}

export function transition(state, to, extra = {}) {
  const from = state.stage;
  const legal = TRANSITIONS[from] ?? [];
  if (!legal.includes(to) || (from === "failed" && !canLeaveFailed(state, to))) {
    throw new IllegalTransition(`illegal transition ${from} -> ${to}`);
  }
  const { run, failed_at, reason, next_action, ...rest } = extra;
  if (to === "failed") {
    const at = failed_at ?? from;
    if (at !== from) throw new Error(`invalid failed_at ${at}: must equal the stage being left (${from})`);
    Object.assign(rest, { failed_at: at, reason, next_action });
  }
  const next = { ...state, ...rest, stage: to };
  if (from === "failed") {
    delete next.failed_at;
    delete next.reason;
    delete next.next_action;
  }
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
  if (LOCAL_LANDING.includes(stage)) {
    return { ok: false, reason: `a land is in progress or crashed at ${stage}; nothing is pushed, continue with land or abandon` };
  }
  return { ok: false, reason: `stage ${stage} is past the point of no return; only land may continue` };
}
