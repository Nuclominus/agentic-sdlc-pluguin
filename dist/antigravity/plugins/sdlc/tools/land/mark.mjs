import { parseArgs } from "node:util";
import { projectContext } from "./git.mjs";
import { readState, writeState, transition, canStartRun } from "./state.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { docsRepoFor, refuseIfDocsOnMain } from "./guards.mjs";

const MARKABLE = ["in-progress", "docs-committed", "pr-open", "awaiting-decision"];
const PRE_LANDING = ["docs-committed", "pr-open", "awaiting-decision"];

// A re-run documentation phase re-marks stages the branch has already passed.
function alreadyPassed(current, stage) {
  if (stage !== "docs-committed" && stage !== "pr-open") return false;
  const at = PRE_LANDING.indexOf(current);
  return at >= 0 && at >= PRE_LANDING.indexOf(stage);
}

function parsePr(url) {
  const m = /\/pull\/(\d+)\/?$/.exec(url);
  return { url, number: m ? Number(m[1]) : null };
}

export async function markStage({ cwd, branch, stage, run = null, pr = null }) {
  if (!MARKABLE.includes(stage)) throw new Error(`stage must be one of ${MARKABLE.join(", ")}`);
  const ctx = projectContext(cwd);
  if (!ctx.commonDir) throw new Error("not inside a git repository");
  const state = readState(ctx.commonDir, branch);
  if (!state) throw new Error(`no state for ${branch}; run setup`);
  if (stage === "in-progress") {
    const can = canStartRun(state);
    if (!can.ok) throw new Error(can.reason);
    if (state.docs_commit || state.docs_published) {
      const cfg = loadDocsRepoConfig(ctx.mainRoot);
      if (!cfg.enabled) throw new Error(`cannot verify whether docs merge ${state.docs_published ?? state.docs_commit} reached the docs main branch: docs_repo is not configured`);
      refuseIfDocsOnMain(cfg, state, docsRepoFor(ctx, cfg, state));
    }
  }
  const extra = {};
  if (run) extra.run = run;
  if (pr) extra.pr = parsePr(pr);
  if ((state.stage === stage && stage !== "in-progress") || alreadyPassed(state.stage, stage)) {
    if (!pr && !run) return state;
    const runs = run && !(state.runs ?? []).includes(run) ? [...(state.runs ?? []), run] : state.runs;
    return writeState(ctx.commonDir, branch, { ...state, ...(pr ? { pr: extra.pr } : {}), ...(runs ? { runs } : {}) });
  }
  const from = state.stage === "failed" && stage === "in-progress" ? transition(state, "awaiting-decision") : state;
  return writeState(ctx.commonDir, branch, transition(from, stage, extra));
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { run: { type: "string" }, pr: { type: "string" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const [branch, stage] = parsed.positionals;
  if (!branch || !stage || parsed.positionals.length > 2) {
    const msg = "usage: mark <branch> <stage> [--run <slug>] [--pr <url>]";
    return { code: 2, result: { error: msg }, text: msg };
  }
  try {
    const s = await markStage({ cwd: ctx.cwd, branch, stage, run: parsed.values.run ?? null, pr: parsed.values.pr ?? null });
    return { code: 0, result: { branch, stage: s.stage, runs: s.runs ?? [], pr: s.pr ?? null }, text: `${branch}: ${s.stage}` };
  } catch (e) {
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
