import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext } from "./git.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { readState, writeState, transition, stateKey, IllegalTransition, DOCS_FIRST_LANDING } from "./state.mjs";
import { acquireLock } from "./lock.mjs";
import { Refusal, LockBusy, gitFail } from "./errors.mjs";
import { stashRun, setRunStatus, archiveRun, hasInterimRuns } from "./archive.mjs";
import { prView, prFor, prDisableAuto, prClose, defaultExec } from "./pr.mjs";
import { headCarries } from "./landing-steps.mjs";
import {
  isRepo, docsLosses, unpushedDocsBranch, otherDocsRefs, codeLosses, docsRepoFor, refuseIfDocsOnMain, earlyDocsWayOut,
} from "./guards.mjs";

export { Refusal, LockBusy, docsLosses, codeLosses };

const refuse = (msg) => new Refusal(msg);

function load(cwd) {
  const ctx = projectContext(cwd);
  if (!ctx.mainRoot) throw refuse("not inside a git repository");
  const cfg = loadDocsRepoConfig(ctx.mainRoot);
  if (!cfg.enabled) throw refuse(`docs_repo is not configured in .sdlc/sdlc.local.yaml${cfg.warnings.length ? ` (${cfg.warnings.join("; ")})` : ""}`);
  return { ctx, cfg };
}

function loadState(ctx, branch) {
  const state = readState(ctx.commonDir, branch);
  if (!state) throw refuse(`no state for ${branch}; run setup`);
  return state;
}

function withLock(ctx, branch, locked, fn) {
  if (locked) return fn(null);
  const lock = acquireLock(ctx.commonDir, { branch });
  if (!lock.ok) throw new LockBusy(lock.holder);
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}


function preserveRuns(ctx, state, warnings) {
  const plans = join(state.worktree, "docs", "plans");
  if (!existsSync(plans)) return;
  for (const d of readdirSync(plans, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "rollup")) {
    let target;
    try {
      target = stashRun(ctx.commonDir, state.branch, d.name, join(plans, d.name), warnings);
    } catch (e) {
      throw refuse(`could not preserve run record ${d.name} at ${e.message}\nnothing was removed`);
    }
    warnings.push(`preserved run record ${d.name} at ${target}`);
  }
}

export function markRuns(ctx, state, status, lock, warnings) {
  const runs = state.runs ?? [];
  if (!runs.length) return null;
  try {
    return setRunStatus({ cwd: ctx.mainRoot, slugs: runs, status, branch: state.branch, lock: lock ?? null, waitSec: 0 });
  } catch (e) {
    warnings.push(`run archive status not set to ${status} for ${runs.join(", ")}: ${e.message}`);
    return null;
  }
}

// Removing a worktree stashes its runs; publishing them here keeps the interim store empty.
export function drainRuns(ctx, lock, warnings) {
  try {
    if (!hasInterimRuns(ctx.commonDir)) return null;
    const r = archiveRun({ cwd: ctx.mainRoot, lock: lock ?? null, waitSec: 0 });
    for (const w of r.warnings) if (!warnings.includes(w)) warnings.push(w);
    return r.deferred ? null : r;
  } catch (e) {
    warnings.push(`run archive not drained: ${e.message}`);
    return null;
  }
}

function removeWorktree(ctx, state, warnings) {
  if (state.adopted) {
    warnings.push(`adopted worktree left in place: ${state.worktree}`);
    return false;
  }
  if (!existsSync(state.worktree)) return false;
  preserveRuns(ctx, state, warnings);
  const r = runGit(["worktree", "remove", "--force", state.worktree], { cwd: ctx.mainRoot });
  if (r.code !== 0) throw gitFail(r);
  runGit(["worktree", "prune"], { cwd: ctx.mainRoot });
  return true;
}

function pushUnpublishedDocs(cfg, state, branch, discardDocs, warnings) {
  const docs = join(state.worktree, state.docs_path);
  if (!existsSync(state.worktree) || !isRepo(docs)) {
    warnings.push(`no docs checkout at ${docs}; nothing local to push`);
    return false;
  }
  const fail = (r) => {
    if (!discardDocs) throw gitFail(r);
    warnings.push(`docs branch ${branch} not pushed, discarded: ${r.stderr || r.stdout || "git failed"}`);
    return false;
  };
  if (runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: docs }).code !== 0) {
    warnings.push(`docs branch ${branch} does not exist in ${docs}; nothing to push`);
    return false;
  }
  const fetch = runGit(["fetch", cfg.remote], { cwd: docs });
  if (fetch.code !== 0) return fail(fetch);
  const ahead = runGit(["rev-list", branch, "--not", `--remotes=${cfg.remote}`], { cwd: docs });
  if (ahead.code !== 0) return fail(ahead);
  if (!ahead.stdout) return false;
  const push = runGit(["push", "-u", cfg.remote, branch], { cwd: docs });
  if (push.code !== 0) return fail(push);
  return true;
}

function postLandingLosses(cfg, state, branch) {
  return [...docsLosses(cfg, state, branch), ...unpushedDocsBranch(cfg, state, branch), ...otherDocsRefs(cfg, state, branch), ...codeLosses(cfg, state, branch)];
}

function guardLoss(cfg, state, branch, { discardDocs, discardChanges }, warnings) {
  const lost = (flag, allowed) => ({ what, detail }) => {
    if (!allowed) throw refuse(`${what}:\n${detail}\nCommit or push it, or pass ${flag} to throw it away.`);
    warnings.push(`${what} discarded`);
  };
  [...docsLosses(cfg, state, branch), ...otherDocsRefs(cfg, state, branch)].forEach(lost("--discard-docs", discardDocs));
  codeLosses(cfg, state, branch).forEach(lost("--discard-changes", discardChanges));
}

function publishLandRef(ctx, cfg, state, branch, discardDocs, warnings) {
  const integ = join(ctx.mainRoot, cfg.worktreesDir, "_integration", state.docs_path);
  const ref = `refs/sdlc/land/${stateKey(branch)}`;
  if (!isRepo(integ) || runGit(["show-ref", "--verify", "--quiet", ref], { cwd: integ }).code !== 0) return false;
  const fail = (what, r) => {
    if (!discardDocs) {
      throw refuse(`${what}: ${r.stderr || r.stdout || "git failed"}\nthe docs commits in ${ref} (${integ}) exist nowhere else; fix the docs remote, or pass --discard-docs to throw them away`);
    }
    warnings.push(`${what}; the docs commits in ${ref} are discarded`);
    return false;
  };
  const fetch = runGit(["fetch", cfg.remote], { cwd: integ });
  if (fetch.code !== 0) return fail(`cannot verify ${ref}: fetching ${cfg.remote} failed`, fetch);
  const ahead = runGit(["rev-list", ref, "--not", `--remotes=${cfg.remote}`], { cwd: integ });
  if (ahead.code !== 0) throw gitFail(ahead);
  if (!ahead.stdout) return false;
  const push = runGit(["push", cfg.remote, `${ref}:refs/heads/${branch}`], { cwd: integ });
  if (push.code !== 0) return fail(`pushing ${ref} to ${cfg.remote}/${branch} failed`, push);
  warnings.push(`pushed the docs commits held only by ${ref} to ${cfg.remote}/${branch}`);
  return true;
}

function deleteLandRef(ctx, cfg, state, branch, warnings) {
  const integ = join(ctx.mainRoot, cfg.worktreesDir, "_integration", state.docs_path);
  if (!isRepo(integ)) return integ;
  const ref = `refs/sdlc/land/${stateKey(branch)}`;
  if (runGit(["update-ref", "-d", ref], { cwd: integ }).code !== 0) warnings.push(`could not delete ${ref} in ${integ}`);
  return integ;
}

function deleteRemoteDocsBranch(cfg, from, branch, warnings, mergedHead = null) {
  const keep = (why) => {
    warnings.push(`remote docs branch ${cfg.remote}/${branch} kept: ${why}`);
    return false;
  };
  const fetch = runGit(["fetch", cfg.remote], { cwd: from });
  if (fetch.code !== 0) return keep(`fetching ${cfg.remote} failed: ${fetch.stderr || fetch.stdout}`);
  const tip = runGit(["rev-parse", "--verify", "-q", `refs/remotes/${cfg.remote}/${branch}`], { cwd: from });
  if (tip.code !== 0) return false;
  const extra = runGit(["rev-list", tip.stdout, "--not", `${cfg.remote}/${cfg.mainBranch}`], { cwd: from });
  if (extra.code !== 0) return keep(extra.stderr || "rev-list failed");
  if (extra.stdout && tip.stdout !== mergedHead) return keep(`it holds commits not on ${cfg.remote}/${cfg.mainBranch}:\n${extra.stdout}`);
  const r = runGit(["push", `--force-with-lease=refs/heads/${branch}:${tip.stdout}`, cfg.remote, `:refs/heads/${branch}`], { cwd: from });
  if (r.code === 0) return true;
  return keep(`delete failed: ${r.stderr || r.stdout}`);
}

function report(state, extra) {
  return { branch: state.branch, stage: state.stage, worktreeRemoved: false, branchDeleted: false, docsBranchPushed: state.docs_branch_pushed === true, remoteDocsBranchDeleted: false, warnings: [], ...extra };
}

function refuseEarlyDocs(ctx, cfg, state, exec) {
  const d = state.docs_pr?.number;
  if (!d) return;
  const docs = docsRepoFor(ctx, cfg, state);
  let v;
  try {
    v = docs ? prView(d, { cwd: docs, exec }) : null;
  } catch (e) {
    throw refuse(`cannot check docs PR #${d} before abandoning: ${e.message}; check gh access to the docs repository, then abandon again`);
  }
  if (!v) throw refuse(`cannot check docs PR #${d} before abandoning: no docs checkout to run gh from; run git submodule update --init ${state.docs_path ?? cfg.path} in the main checkout, then abandon again`);
  if (v.state === "MERGED") throw refuse(`docs PR #${d} is already merged into ${cfg.mainBranch}; abandoning would leave those docs without their code. Land the code PR; ${earlyDocsWayOut(ctx.commonDir, state.branch)}`);
}

function refuseMergedReplacement(ctx, cfg, state, n, exec) {
  let r;
  try {
    r = prFor(state.branch, cfg.baseBranch, { cwd: ctx.mainRoot, exec });
  } catch (e) {
    throw refuse(`cannot check the pull requests for ${state.branch} before abandoning: ${e.message}`);
  }
  const local = runGit(["rev-parse", "--verify", "-q", `refs/heads/${state.branch}`], { cwd: ctx.mainRoot });
  const carries = local.code !== 0 || headCarries(ctx.mainRoot, cfg.remote, r.headOid, local.stdout);
  if (r.state === "MERGED" && r.number > n && carries && !r.crossRepo && r.head === state.branch && r.base === cfg.baseBranch) {
    throw refuse(`code PR #${r.number} is already merged into ${cfg.baseBranch}; abandon is closed, run land ${state.branch}`);
  }
}

function retractPrs(ctx, cfg, state, exec, warnings, { checkOnly = false } = {}) {
  const n = state.code_pr?.number;
  if (!n) return;
  const look = () => {
    try {
      return prView(n, { cwd: ctx.mainRoot, exec });
    } catch (e) {
      throw refuse(`cannot check code PR #${n} before abandoning: ${e.message}`);
    }
  };
  const merged = () => refuse(`code PR #${n} is already merged into ${cfg.baseBranch}; abandon is closed, run land ${state.branch}`);
  let v = look();
  if (v.state === "MERGED" && v.base === cfg.baseBranch) throw merged();
  if (v.state !== "OPEN" || v.base !== cfg.baseBranch) refuseMergedReplacement(ctx, cfg, state, n, exec);
  refuseEarlyDocs(ctx, cfg, state, exec);
  if (checkOnly) return;
  if (v.state === "OPEN" && v.autoMerge) {
    const r = prDisableAuto(n, { cwd: ctx.mainRoot, exec });
    v = look();
    if (v.state === "MERGED" && v.base === cfg.baseBranch) throw merged();
    if (!r.ok || v.autoMerge) throw refuse(`could not turn off auto-merge on code PR #${n}: ${r.reason || "still on"}; turn it off on GitHub, then abandon again`);
    warnings.push(`turned off auto-merge on code PR #${n}`);
  }
  if (v.state === "OPEN") warnings.push(`code PR #${n} stays open (${v.url ?? "no url"}); close it on GitHub unless you will land ${state.branch} again — merging it lands the code without the docs`);
  const d = state.docs_pr?.number;
  if (!d) return;
  const docs = docsRepoFor(ctx, cfg, state);
  if (!docs) {
    warnings.push(`docs PR #${d} left open: no docs checkout to run gh from; close it on GitHub`);
    return;
  }
  try {
    if (prView(d, { cwd: docs, exec }).state === "OPEN") {
      const r = prClose(d, { cwd: docs, exec, comment: `Closed: ${state.branch} was abandoned.` });
      warnings.push(r.ok ? `closed docs PR #${d}` : `could not close docs PR #${d}: ${r.reason}`);
    }
  } catch (e) {
    warnings.push(`could not close docs PR #${d}: ${e.message}`);
  }
}

function retractDocsFirst(ctx, cfg, state, exec, warnings, { checkOnly = false } = {}) {
  const n = state.code_pr?.number;
  if (!n) return;
  const look = () => {
    try {
      return prView(n, { cwd: ctx.mainRoot, exec });
    } catch (e) {
      throw refuse(`cannot check code PR #${n} before abandoning: ${e.message}`);
    }
  };
  const merged = () => refuse(`code PR #${n} is already merged into ${cfg.baseBranch}; abandon is closed, run land ${state.branch}`);
  let v = look();
  if (v.state === "MERGED" && v.base === cfg.baseBranch) throw merged();
  if (v.state !== "OPEN" || v.base !== cfg.baseBranch) refuseMergedReplacement(ctx, cfg, state, n, exec);
  const d = state.docs_pr?.number;
  const docs = d ? docsRepoFor(ctx, cfg, state) : null;
  if (d && !docs) throw refuse(`cannot check docs PR #${d} before abandoning: no docs checkout to run gh from; run git submodule update --init ${state.docs_path ?? cfg.path} in the main checkout, then abandon again`);
  let dv = null;
  if (d) {
    try {
      dv = prView(d, { cwd: docs, exec });
    } catch (e) {
      throw refuse(`cannot check docs PR #${d} before abandoning: ${e.message}; check gh access to the docs repository, then abandon again`);
    }
  }
  if (checkOnly) return;
  if (v.state === "OPEN" && v.autoMerge) {
    const r = prDisableAuto(n, { cwd: ctx.mainRoot, exec });
    v = look();
    if (v.state === "MERGED" && v.base === cfg.baseBranch) throw merged();
    if (!r.ok || v.autoMerge) throw refuse(`could not turn off auto-merge on code PR #${n}: ${r.reason || "still on"}; turn it off on GitHub, then abandon again`);
    warnings.push(`turned off auto-merge on code PR #${n}`);
  }
  if (v.state === "OPEN") warnings.push(`code PR #${n} stays open (${v.url ?? "no url"}); close it on GitHub unless you will land ${state.branch} again`);
  if (dv?.state === "OPEN") {
    const r = prClose(d, { cwd: docs, exec, comment: `Closed: ${state.branch} was abandoned.` });
    if (!r.ok) throw refuse(`could not close docs PR #${d}: ${r.reason}; close it on GitHub, then abandon again`);
    warnings.push(`closed docs PR #${d}`);
  }
  if (dv?.state === "MERGED") {
    const sha = state.docs_merge_commit ?? dv.mergeCommit;
    warnings.push(`docs PR #${d} is already merged into ${cfg.mainBranch} (pr-docs-first lands docs before code) and abandon cannot un-merge it: revert it on ${cfg.mainBranch} if the code will not land (GitHub's Revert button on docs PR #${d}${sha ? `, or a pull request reverting ${sha.slice(0, 12)}` : ""})`);
  }
}

export async function abandonBranch({ cwd, branch, keepWorktree = false, discardDocs = false, discardChanges = false }, { locked = false, report: out = {}, exec = defaultExec } = {}) {
  const { ctx, cfg } = load(cwd);
  return withLock(ctx, branch, locked, (lock) => {
    let state = loadState(ctx, branch);
    const warnings = [...cfg.warnings];
    transition(state, "abandoned");
    const at = state.stage === "failed" ? state.failed_at : state.stage;
    const prLanding = at === "pr:code-merging";
    const docsFirst = DOCS_FIRST_LANDING.includes(at);
    if (prLanding) retractPrs(ctx, cfg, state, exec, warnings, { checkOnly: true });
    if (docsFirst) retractDocsFirst(ctx, cfg, state, exec, warnings, { checkOnly: true });
    refuseIfDocsOnMain(cfg, state, docsRepoFor(ctx, cfg, state));
    if (!keepWorktree && !state.adopted && existsSync(state.worktree)) guardLoss(cfg, state, branch, { discardDocs, discardChanges }, warnings);
    if (prLanding) retractPrs(ctx, cfg, state, exec, warnings);
    if (docsFirst) retractDocsFirst(ctx, cfg, state, exec, warnings);
    if (pushUnpublishedDocs(cfg, state, branch, discardDocs, warnings) && !state.docs_branch_pushed) {
      state = writeState(ctx.commonDir, branch, { ...state, docs_branch_pushed: true });
    }
    if (publishLandRef(ctx, cfg, state, branch, discardDocs, warnings) && !state.docs_branch_pushed) {
      state = writeState(ctx.commonDir, branch, { ...state, docs_branch_pushed: true });
    }
    let worktreeRemoved = false;
    if (!keepWorktree) worktreeRemoved = removeWorktree(ctx, state, warnings);
    deleteLandRef(ctx, cfg, state, branch, warnings);
    state = writeState(ctx.commonDir, branch, transition(state, "abandoned"));
    markRuns(ctx, state, "abandoned", lock, warnings);
    drainRuns(ctx, lock, warnings);
    Object.assign(out, report(state, { worktreeRemoved, warnings }));
    return state;
  });
}

export async function cleanupBranch({ cwd, branch }, { locked = false, report: out = {} } = {}) {
  const { ctx, cfg } = load(cwd);
  return withLock(ctx, branch, locked, (lock) => {
    let state = loadState(ctx, branch);
    const warnings = [...cfg.warnings];
    if (state.stage !== "landed") throw refuse(`cleanup requires stage landed; ${branch} is at ${state.stage}`);
    const hasBranch = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.mainRoot }).code === 0;
    if (hasBranch) {
      const fetch = runGit(["fetch", cfg.remote], { cwd: ctx.mainRoot });
      if (fetch.code !== 0) throw gitFail(fetch);
      const base = `${cfg.remote}/${cfg.baseBranch}`;
      const anc = runGit(["merge-base", "--is-ancestor", branch, base], { cwd: ctx.mainRoot });
      const tip = runGit(["rev-parse", `refs/heads/${branch}`], { cwd: ctx.mainRoot }).stdout;
      const prMerged = headCarries(ctx.mainRoot, cfg.remote, state.code_merged_head, tip);
      if (anc.code === 1 && !prMerged) throw refuse(`${branch} is not merged into ${base}; nothing was removed`);
      if (anc.code !== 0 && anc.code !== 1) throw gitFail(anc);
    }
    if (!state.adopted && existsSync(state.worktree)) {
      const losses = postLandingLosses(cfg, state, branch);
      if (losses.length) {
        throw refuse(`${losses.map((l) => `${l.what}:\n${l.detail}`).join("\n")}\nnothing was removed; commit or discard this work by hand, then run cleanup ${branch} again`);
      }
    }
    const worktreeRemoved = removeWorktree(ctx, state, warnings);
    if (!locked) drainRuns(ctx, lock, warnings);
    let branchDeleted = false;
    if (hasBranch) {
      const wl = runGit(["worktree", "list", "--porcelain"], { cwd: ctx.mainRoot });
      const checkedOut = wl.stdout.split("\n").some((l) => l === `branch refs/heads/${branch}`);
      if (checkedOut) warnings.push(`code branch ${branch} is still checked out in ${state.worktree}; not deleted`);
      else if (runGit(["branch", "-D", branch], { cwd: ctx.mainRoot }).code === 0) branchDeleted = true;
      else warnings.push(`could not delete code branch ${branch}`);
    }
    const integ = deleteLandRef(ctx, cfg, state, branch, warnings);
    let remoteDocsBranchDeleted = false;
    if (state.docs_branch_pushed) {
      const main = join(ctx.mainRoot, state.docs_path);
      const from = isRepo(integ) ? integ : isRepo(main) ? main : null;
      if (!from) warnings.push(`no docs repo found to delete ${cfg.remote}/${branch}`);
      else remoteDocsBranchDeleted = deleteRemoteDocsBranch(cfg, from, branch, warnings, state.docs_merged_head ?? null);
    }
    state = writeState(ctx.commonDir, branch, transition(state, "cleaned"));
    Object.assign(out, report(state, { worktreeRemoved, branchDeleted, remoteDocsBranchDeleted, warnings }));
    return state;
  });
}

export async function run(args, ctx) {
  const abandonVerb = ctx.verb === "abandon";
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true, strict: true,
      options: abandonVerb ? { "keep-worktree": { type: "boolean" }, "discard-docs": { type: "boolean" }, "discard-changes": { type: "boolean" } } : {},
    });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const [branch] = parsed.positionals;
  if (!branch || parsed.positionals.length > 1) {
    const msg = abandonVerb ? "usage: abandon <branch> [--keep-worktree] [--discard-docs] [--discard-changes]  (--discard-docs discards unpushable, uncommitted, detached or other unpushed docs work and docs stashes; --discard-changes discards uncommitted, detached or off-branch code work)" : "usage: cleanup <branch>";
    return { code: 2, result: { error: msg }, text: msg };
  }
  const out = {};
  try {
    if (abandonVerb) {
      await abandonBranch({ cwd: ctx.cwd, branch, keepWorktree: parsed.values["keep-worktree"] === true, discardDocs: parsed.values["discard-docs"] === true, discardChanges: parsed.values["discard-changes"] === true }, { report: out, ...(ctx.exec ? { exec: ctx.exec } : {}) });
    } else {
      await cleanupBranch({ cwd: ctx.cwd, branch }, { report: out });
    }
    const text = [...out.warnings.map((w) => `warning: ${w}`), `${branch}: ${out.stage}`].join("\n");
    return { code: 0, result: out, text };
  } catch (e) {
    if (e instanceof LockBusy) return { code: 3, result: { error: e.message, holder: e.holder }, text: e.message };
    if (!(e instanceof Refusal) && !(e instanceof IllegalTransition)) throw e;
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
