import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext } from "./git.mjs";
import { loadDocsRepoConfig, PR_MODES } from "./config.mjs";
import { readState, writeState, listStates, transition, LOCAL_LANDING, PR_LANDING, DOCS_FIRST_LANDING, IllegalTransition } from "./state.mjs";
import { acquireLock, stillHeld } from "./lock.mjs";
import { Refusal, LockBusy, cleanupBranch, docsLosses, codeLosses, markRuns, drainRuns } from "./retire.mjs";
import { stageLabel, docsPushedStage, codeNotPushed, docsShas, unsealedRuns } from "./guards.mjs";
import {
  StepFailed, integrationOf, isAncestor, hasCommit, prepareIntegration, resetIntegration, fetchCode, fetchDocs, resetCode,
  deliverDocs, mergeDocs, mergeCode, bump, pushDocs, pushCode, docsSource, refuseRemoteAhead,
} from "./landing-steps.mjs";
import { landPrPass } from "./land-pr.mjs";

const PR_PATH = [...PR_LANDING, ...DOCS_FIRST_LANDING];
const LANDABLE = ["awaiting-decision", "failed", ...LOCAL_LANDING, "docs-pushed", "code-pushed", ...PR_PATH];
const LOCK_LOST = "merge lock lost before push";

export class LandFailed extends Refusal {
  constructor(message, report) {
    super(message);
    this.report = report;
  }
}

const refuse = (msg) => new Refusal(msg);
const hasRef = (cwd, ref) => runGit(["show-ref", "--verify", "--quiet", ref], { cwd }).code === 0;

function refuseOverlap(ctx, branch, onMain = null) {
  const other = listStates(ctx.commonDir).find((s) => !s.corrupt && s.branch !== branch &&
    (docsPushedStage(s) || (onMain !== null && codeNotPushed(s) && docsShas(s).some(onMain))));
  if (other) {
    throw refuse(`${other.branch} has pushed its docs but not its code (stage ${stageLabel(other)}); finish \`land ${other.branch}\` first; if that branch cannot land, resolve its cause (update it from base or remote, retry the push); as a last resort a human may edit its state file`);
  }
}

const resumeAt = (state) => (state.stage === "failed" ? state.failed_at : state.stage);

function check(ctx, cfg, state, branch) {
  if (!state) throw refuse(`no state for ${branch}; run setup`);
  if (!LANDABLE.includes(state.stage)) throw refuse(`cannot land ${branch} at stage ${state.stage}; land needs awaiting-decision or a landing stage`);
  if (state.stage === "failed" && !LANDABLE.includes(state.failed_at)) throw refuse(`cannot resume ${branch} from failed_at ${state.failed_at}`);
  const at = resumeAt(state);
  if (at === "code-pushed" || PR_PATH.includes(at)) return;
  const wt = state.worktree;
  if (existsSync(wt)) {
    const open = unsealedRuns(wt);
    if (open.length) throw refuse(`unsealed run(s) in ${join(wt, "docs", "plans")}: ${open.join(", ")}; finish or seal them before land`);
    const code = codeLosses(cfg, state, branch);
    if (code.length) {
      throw refuse(`${code.map((l) => `${l.what}:\n${l.detail}`).join("\n")}\nland takes only the committed code branch ${branch}; resolve this in ${wt} first, then land again.`);
    }
    const losses = docsLosses(cfg, state, branch);
    if (losses.length) {
      const docs = join(wt, state.docs_path);
      throw refuse(`${losses.map((l) => `${l.what}:\n${l.detail}`).join("\n")}\nland takes only docs branch ${branch}; commit this work to ${branch} in ${docs} first, then land again.`);
    }
  }
  if (!hasRef(ctx.mainRoot, `refs/heads/${branch}`)) throw refuse(`code branch ${branch} does not exist`);
  if (at === "docs-pushed" && !state.docs_commit) throw refuse(`state of ${branch} is at docs-pushed without docs_commit; cannot resume safely`);
  const docsDone = at === "docs-pushed" || Boolean(state.docs_commit);
  if (!docsDone && !docsSource(cfg, state, branch)) {
    throw refuse(`docs branch ${branch} is not available: no docs checkout at ${join(wt, state.docs_path)} and it was never pushed to ${cfg.remote}`);
  }
}

const prModeOf = (cfg, state) => {
  const at = resumeAt(state);
  if (DOCS_FIRST_LANDING.includes(at)) return "pr-docs-first";
  if (PR_LANDING.includes(at)) return "pr";
  return at === "awaiting-decision" && PR_MODES.includes(cfg.landing.mode) ? cfg.landing.mode : null;
};
const prPath = (cfg, state) => prModeOf(cfg, state) !== null;

export async function landBranch({ cwd, branch, docsOnly = false, keep = false, waitSec = 0, acceptDocsRewrite = false }, seams = {}) {
  const ctx = projectContext(cwd);
  if (!ctx.mainRoot) throw refuse("not inside a git repository");
  const cfg = loadDocsRepoConfig(ctx.mainRoot);
  if (!cfg.enabled) throw refuse(`docs_repo is not configured in .sdlc/sdlc.local.yaml${cfg.warnings.length ? ` (${cfg.warnings.join("; ")})` : ""}`);
  const first = readState(ctx.commonDir, branch);
  check(ctx, cfg, first, branch);
  if (docsOnly && prPath(cfg, first)) throw refuse(`--docs-only belongs to the local landing mode; in ${prModeOf(cfg, first)} mode run land without it`);
  if (acceptDocsRewrite && !prPath(cfg, first)) throw refuse("--accept-docs-rewrite belongs to the pr and pr-docs-first landing modes");
  const lock = acquireLock(ctx.commonDir, { branch, waitSec });
  if (!lock.ok) throw new LockBusy(lock.holder);
  try {
    return await landLocked({ cwd, ctx, cfg, branch, docsOnly, keep, lock, acceptDocsRewrite }, seams);
  } finally {
    lock.release();
  }
}

async function landLocked({ cwd, ctx, cfg, branch, docsOnly, keep, lock, acceptDocsRewrite }, seams) {
  let state = readState(ctx.commonDir, branch);
  check(ctx, cfg, state, branch);
  refuseOverlap(ctx, branch);
  const report = { branch, stage: state.stage, pushed: { docs: false, code: false }, steps: [], warnings: [...cfg.warnings] };
  const step = (s) => report.steps.push(s);
  const persist = (to, extra = {}) => {
    state = writeState(ctx.commonDir, branch, transition(state, to, extra));
    report.stage = state.stage;
  };
  const I = integrationOf(ctx, cfg, branch);
  const again = `land ${branch}`;

  let docsMayBeOnServer = resumeAt(state) === "landing:gitlink-bumped";
  const onMain = (sha) => Boolean(sha) && hasCommit(I.docs, sha) && isAncestor(I.docs, sha, I.docsMain);
  const markPublished = (sha) => {
    if (state.docs_published === sha || onMain(state.docs_published)) return;
    state = writeState(ctx.commonDir, branch, { ...state, docs_published: sha });
  };
  const fail = (failure, nextAction) => {
    if (failure.message !== LOCK_LOST) resetIntegration(I);
    const last_error = { at: new Date().toISOString(), step: failure.step, reason: failure.message, next_action: nextAction };
    if (state.stage === "awaiting-decision" || state.stage === "failed") {
      state = writeState(ctx.commonDir, branch, { ...state, last_error });
    } else {
      const forget = LOCAL_LANDING.includes(state.stage) && !docsMayBeOnServer ? { docs_commit: undefined } : {};
      persist("failed", { reason: failure.message, next_action: nextAction, last_error, ...forget });
    }
    report.stage = state.stage;
    return new LandFailed(`${failure.message}\nstage: ${state.stage}\nnext: ${nextAction}`, report);
  };
  const nextFor = (s) => ({
    "docs-merge": `resolve the conflict on docs branch ${branch} in ${join(state.worktree, state.docs_path)} (rerun the pipeline or fix by hand), then ${again}`,
    "code-merge": `merge ${I.base} into ${branch} in ${state.worktree} and resolve the conflict, then ${again}`,
  })[s] ?? again;
  const fence = (stepName) => {
    if (!stillHeld(ctx.commonDir, lock.raw)) throw new StepFailed(stepName, LOCK_LOST);
  };

  if (prPath(cfg, state)) {
    report.mode = prModeOf(cfg, state);
    try {
      state = landPrPass({ ctx, cfg, branch, state, report, fence, exec: seams.exec, acceptDocsRewrite });
    } catch (e) {
      state = readState(ctx.commonDir, branch);
      if (e instanceof StepFailed) throw fail(e, e.next ?? nextFor(e.step));
      throw e;
    }
    if (state.stage !== "landed") return report;
    state = writeState(ctx.commonDir, branch, { ...state, last_error: undefined });
    return afterLanded({ cwd, ctx, cfg, branch, keep, lock, report, state });
  }

  try {
    let at = resumeAt(state);
    if (at !== "code-pushed") {
      prepareIntegration(I);
      step(`integration worktree ${I.int} at ${I.base}`);
      refuseOverlap(ctx, branch, onMain);
      refuseRemoteAhead(I.int, `refs/remotes/${cfg.remote}/${branch}`, `refs/heads/${branch}`, `${cfg.remote}/${branch} in the code repo`);
      if (docsOnly && !isAncestor(I.int, branch, I.base)) throw refuse(`--docs-only needs ${branch} merged into ${I.base}; it is not merged`);
      const commitLanded = at !== "docs-pushed" && onMain(state.docs_commit);
      const landedSha = at === "docs-pushed" ? null : commitLanded ? state.docs_commit : onMain(state.docs_published) ? state.docs_published : null;
      docsMayBeOnServer = Boolean(landedSha);
      if (landedSha) markPublished(landedSha);
      if (at === "landing:gitlink-bumped" && commitLanded) {
        persist("docs-pushed");
        step(`docs merge ${state.docs_commit.slice(0, 12)} is already on ${I.docsMain}`);
        at = "docs-pushed";
      }
      let docsCommit = null;
      if (at === "docs-pushed") {
        if (state.stage === "failed") persist("docs-pushed");
        docsCommit = state.docs_commit;
        step(`resuming after the docs push (${docsCommit.slice(0, 12)})`);
        if (!docsOnly) mergeCode(I);
        if (bump(I, docsCommit)) step("bumped the docs gitlink");
      } else {
        const source = docsSource(cfg, state, branch);
        if (!source && !landedSha) throw refuse(`docs branch ${branch} is not available locally or on ${cfg.remote}`);
        const ahead = source ? deliverDocs(I, source) : 0;
        if (source && state.docs_branch_pushed) {
          refuseRemoteAhead(I.docs, `refs/remotes/${cfg.remote}/${branch}`, I.ref, `${cfg.remote}/${branch} in the docs repo`);
        }
        if (ahead > 0) {
          docsCommit = mergeDocs(I);
          persist("landing:docs-merged-local", { docs_commit: docsCommit });
          step(`merged docs branch ${branch} into ${cfg.mainBranch} locally (${ahead} commit(s))`);
        } else if (landedSha) {
          docsCommit = landedSha;
          persist("landing:docs-merged-local", { docs_commit: docsCommit });
          step(`docs merge ${docsCommit.slice(0, 12)} is already on ${I.docsMain}; bumping to it`);
        } else {
          step(`docs branch ${branch} adds nothing to ${cfg.mainBranch}; docs merge and bump skipped`);
        }
        if (!docsOnly || !docsCommit) {
          if (!docsOnly) mergeCode(I);
          persist("landing:code-merged-local", docsCommit ? {} : { docs_commit: null });
          step(docsOnly ? `${branch} is already in ${I.base}` : `merged ${branch} into ${cfg.baseBranch} locally`);
        }
        if (docsCommit) {
          bump(I, docsCommit);
          persist("landing:gitlink-bumped");
          step("bumped the docs gitlink");
          seams.beforeDocsPush?.();
          fence("docs-push");
          if (isAncestor(I.docs, docsCommit, I.docsMain)) {
            step(`docs merge is already on ${I.docsMain}`);
          } else {
            docsMayBeOnServer = true;
            markPublished(docsCommit);
            pushDocs(I);
            report.pushed.docs = true;
            step(`pushed docs to ${I.docsMain}`);
          }
          persist("docs-pushed");
        }
      }
      for (let attempt = 1; ; attempt += 1) {
        seams.beforeCodePush?.();
        fence("code-push");
        const r = pushCode(I);
        if (r.code === 0) break;
        if (attempt === 2) throw new StepFailed("code-push", `code push failed twice: ${r.stderr || r.stdout}`);
        step(`code push rejected; retrying on the moved ${I.base}`);
        fetchCode(I);
        resetCode(I);
        if (!docsOnly) mergeCode(I);
        if (docsCommit) {
          fetchDocs(I);
          bump(I, docsCommit);
        }
      }
      persist("code-pushed");
      report.pushed.code = true;
      step(`pushed code to ${I.base}`);
    } else if (state.stage === "failed") {
      persist("code-pushed");
    }
  } catch (e) {
    if (e instanceof StepFailed) throw fail(e, e.next ?? nextFor(e.step));
    throw e;
  }

  persist("landed", { last_error: undefined, docs_published: undefined });
  return afterLanded({ cwd, ctx, cfg, branch, keep, lock, report, state });
}

async function afterLanded({ cwd, ctx, cfg, branch, keep, lock, report, state }) {
  const step = (s) => report.steps.push(s);
  report.stage = state.stage;
  step(`${branch} landed`);
  if (!keep) {
    const out = {};
    try {
      state = await cleanupBranch({ cwd, branch }, { locked: true, report: out });
      report.stage = state.stage;
      report.warnings.push(...out.warnings.filter((w) => !cfg.warnings.includes(w)));
      step("cleaned up the worktree and branches");
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      report.warnings.push(`cleanup refused: ${e.message}; run cleanup after resolving`);
    }
  }
  if (markRuns(ctx, state, "landed", lock, report.warnings)) step(`marked run(s) ${state.runs.join(", ")} landed in the run archive`);
  const drained = drainRuns(ctx, lock, report.warnings);
  if (drained?.drained.length) step(`archived ${drained.drained.length} preserved run(s) into the run archive`);
  return report;
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true, strict: true,
      options: { "docs-only": { type: "boolean" }, keep: { type: "boolean" }, wait: { type: "string" }, "accept-docs-rewrite": { type: "boolean" } },
    });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const usage = "usage: land <branch> [--docs-only] [--keep] [--wait <sec>] [--accept-docs-rewrite]";
  const { positionals, values } = parsed;
  const waitSec = values.wait === undefined ? 0 : Number(values.wait);
  if (positionals.length !== 1 || !Number.isFinite(waitSec) || waitSec < 0) return { code: 2, result: { error: usage }, text: usage };
  const branch = positionals[0];
  try {
    const r = await landBranch({ cwd: ctx.cwd, branch, docsOnly: values["docs-only"] === true, keep: values.keep === true, waitSec, acceptDocsRewrite: values["accept-docs-rewrite"] === true }, ctx.exec ? { exec: ctx.exec } : {});
    const text = [...r.warnings.map((w) => `warning: ${w}`), ...r.steps, `${branch}: ${r.stage}`].join("\n");
    return { code: 0, result: r, text };
  } catch (e) {
    if (e instanceof LockBusy) return { code: 3, result: { error: e.message, holder: e.holder }, text: e.message };
    if (e instanceof LandFailed) {
      const text = [...e.report.steps, e.message].join("\n");
      return { code: 1, result: { error: e.message, ...e.report }, text };
    }
    if (!(e instanceof Refusal) && !(e instanceof IllegalTransition)) throw e;
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
