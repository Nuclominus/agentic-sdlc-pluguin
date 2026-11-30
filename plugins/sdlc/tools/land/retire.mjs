import { cpSync, existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext } from "./git.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { readState, writeState, transition, stateKey, IllegalTransition } from "./state.mjs";
import { acquireLock } from "./lock.mjs";

const HINT = "hint: run /sdlc:doctor";

export class Refusal extends Error {}
export class LockBusy extends Error {
  constructor(holder) {
    super(`merge lock is held${holder?.branch ? ` by ${holder.branch}` : ""}${holder?.pid ? ` (pid ${holder.pid} on ${holder.host})` : ""}`);
    this.holder = holder ?? null;
  }
}

const refuse = (msg) => new Refusal(msg);
const gitFail = (r) => refuse(`${r.stderr || r.stdout || "git failed"}\n${HINT}`);

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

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
  if (locked) return fn();
  const lock = acquireLock(ctx.commonDir, { branch });
  if (!lock.ok) throw new LockBusy(lock.holder);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

const isRepo = (dir) => existsSync(join(dir, ".git"));

function preserveRuns(ctx, state, warnings) {
  const plans = join(state.worktree, "docs", "plans");
  if (!existsSync(plans)) return;
  for (const d of readdirSync(plans, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const target = join(ctx.commonDir, "sdlc", "runs", stateKey(state.branch), d.name);
    if (existsSync(target)) {
      warnings.push(`run record ${d.name} already preserved at ${target}; not overwritten`);
      continue;
    }
    try {
      cpSync(join(plans, d.name), target, { recursive: true });
    } catch (e) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {}
      throw refuse(`could not preserve run record ${d.name} at ${target}: ${e.message}\nnothing was removed`);
    }
    warnings.push(`preserved run record ${d.name} at ${target}`);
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

const list = (out) => out.split("\n").map((l) => `  ${l}`).join("\n");

export function docsLosses(cfg, state, branch) {
  const docs = join(state.worktree, state.docs_path);
  if (!isRepo(docs)) return [];
  const losses = [];
  const st = runGit(["status", "--porcelain"], { cwd: docs });
  if (st.code !== 0) throw gitFail(st);
  if (st.stdout) losses.push({ what: `uncommitted changes in the docs checkout ${docs}`, detail: list(st.stdout) });
  const head = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: docs });
  if (head.stdout !== branch) {
    const hasLocal = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: docs }).code === 0;
    const extra = hasLocal ? [`refs/heads/${branch}`] : [];
    const ahead = runGit(["rev-list", "HEAD", "--not", `--remotes=${cfg.remote}`, ...extra], { cwd: docs });
    if (ahead.code !== 0) throw gitFail(ahead);
    if (ahead.stdout) losses.push({ what: `docs HEAD is ${head.stdout ? `on ${head.stdout}` : "detached"} with commits not on ${branch} or ${cfg.remote}`, detail: list(ahead.stdout) });
  }
  return losses;
}

function unpushedDocsBranch(cfg, state, branch) {
  const docs = join(state.worktree, state.docs_path);
  if (!isRepo(docs) || runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: docs }).code !== 0) return [];
  const fetch = runGit(["fetch", cfg.remote], { cwd: docs });
  if (fetch.code !== 0) {
    return [{ what: `cannot verify docs branch ${branch} in ${docs}: fetching ${cfg.remote} failed`, detail: list(fetch.stderr || fetch.stdout || "git fetch failed") }];
  }
  // The remote docs branch does not count as safe: cleanup deletes it.
  const ahead = runGit(["rev-list", `refs/heads/${branch}`, "--not", `--exclude=${cfg.remote}/${branch}`, `--remotes=${cfg.remote}`], { cwd: docs });
  if (ahead.code !== 0) throw gitFail(ahead);
  return ahead.stdout ? [{ what: `docs branch ${branch} has commits that are not on ${cfg.remote}/${cfg.mainBranch} or another kept ${cfg.remote} ref`, detail: list(ahead.stdout) }] : [];
}

function codeLosses(cfg, state, branch, hasBranch) {
  const wt = state.worktree;
  const losses = [];
  const st = runGit(["status", "--porcelain"], { cwd: wt });
  if (st.code !== 0) throw gitFail(st);
  if (st.stdout) losses.push({ what: `uncommitted changes in the code worktree ${wt}`, detail: list(st.stdout) });
  const head = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: wt });
  if (head.stdout !== branch) {
    const keep = [`${cfg.remote}/${cfg.baseBranch}`, ...(hasBranch ? [`refs/heads/${branch}`] : [])];
    const ahead = runGit(["rev-list", "HEAD", "--not", ...keep], { cwd: wt });
    if (ahead.code !== 0) throw gitFail(ahead);
    if (ahead.stdout) losses.push({ what: `code HEAD is ${head.stdout ? `on ${head.stdout}` : "detached"} with commits not on ${keep.join(" or ")}`, detail: list(ahead.stdout) });
  }
  return losses;
}

function postLandingLosses(cfg, state, branch, hasBranch) {
  return [...docsLosses(cfg, state, branch), ...unpushedDocsBranch(cfg, state, branch), ...codeLosses(cfg, state, branch, hasBranch)];
}

function guardLoss(cfg, state, branch, discardDocs, warnings) {
  const lost = (what, detail) => {
    if (!discardDocs) throw refuse(`${what}:\n${detail}\nCommit or push it, or pass --discard-docs to throw it away.`);
    warnings.push(`${what} discarded`);
  };
  for (const { what, detail } of docsLosses(cfg, state, branch)) lost(what, detail);
  const code = runGit(["status", "--porcelain"], { cwd: state.worktree });
  if (code.code !== 0) throw gitFail(code);
  if (code.stdout) lost(`uncommitted changes in the code worktree ${state.worktree}`, list(code.stdout));
}

function report(state, extra) {
  return { branch: state.branch, stage: state.stage, worktreeRemoved: false, branchDeleted: false, docsBranchPushed: state.docs_branch_pushed === true, remoteDocsBranchDeleted: false, warnings: [], ...extra };
}

export async function abandonBranch({ cwd, branch, keepWorktree = false, discardDocs = false }, { locked = false, report: out = {} } = {}) {
  const { ctx, cfg } = load(cwd);
  return withLock(ctx, branch, locked, () => {
    let state = loadState(ctx, branch);
    const warnings = [...cfg.warnings];
    transition(state, "abandoned");
    if (pushUnpublishedDocs(cfg, state, branch, discardDocs, warnings) && !state.docs_branch_pushed) {
      state = writeState(ctx.commonDir, branch, { ...state, docs_branch_pushed: true });
    }
    let worktreeRemoved = false;
    if (!keepWorktree) {
      if (!state.adopted && existsSync(state.worktree)) guardLoss(cfg, state, branch, discardDocs, warnings);
      worktreeRemoved = removeWorktree(ctx, state, warnings);
    }
    state = writeState(ctx.commonDir, branch, transition(state, "abandoned"));
    Object.assign(out, report(state, { worktreeRemoved, warnings }));
    return state;
  });
}

export async function cleanupBranch({ cwd, branch }, { locked = false, report: out = {} } = {}) {
  const { ctx, cfg } = load(cwd);
  return withLock(ctx, branch, locked, () => {
    let state = loadState(ctx, branch);
    const warnings = [...cfg.warnings];
    if (state.stage !== "landed") throw refuse(`cleanup requires stage landed; ${branch} is at ${state.stage}`);
    const hasBranch = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.mainRoot }).code === 0;
    if (hasBranch) {
      const fetch = runGit(["fetch", cfg.remote], { cwd: ctx.mainRoot });
      if (fetch.code !== 0) throw gitFail(fetch);
      const base = `${cfg.remote}/${cfg.baseBranch}`;
      const anc = runGit(["merge-base", "--is-ancestor", branch, base], { cwd: ctx.mainRoot });
      if (anc.code === 1) throw refuse(`${branch} is not merged into ${base}; nothing was removed`);
      if (anc.code !== 0) throw gitFail(anc);
    }
    if (!state.adopted && existsSync(state.worktree)) {
      const losses = postLandingLosses(cfg, state, branch, hasBranch);
      if (losses.length) {
        throw refuse(`${losses.map((l) => `${l.what}:\n${l.detail}`).join("\n")}\nnothing was removed; commit or discard this work by hand, then run cleanup ${branch} again`);
      }
    }
    const worktreeRemoved = removeWorktree(ctx, state, warnings);
    let branchDeleted = false;
    if (hasBranch) {
      const wl = runGit(["worktree", "list", "--porcelain"], { cwd: ctx.mainRoot });
      const checkedOut = wl.stdout.split("\n").some((l) => l === `branch refs/heads/${branch}`);
      if (checkedOut) warnings.push(`code branch ${branch} is still checked out in ${state.worktree}; not deleted`);
      else if (runGit(["branch", "-D", branch], { cwd: ctx.mainRoot }).code === 0) branchDeleted = true;
      else warnings.push(`could not delete code branch ${branch}`);
    }
    const integ = join(ctx.mainRoot, cfg.worktreesDir, "_integration", state.docs_path);
    if (isRepo(integ)) {
      const ref = `refs/sdlc/land/${stateKey(branch)}`;
      if (runGit(["update-ref", "-d", ref], { cwd: integ }).code !== 0) warnings.push(`could not delete ${ref} in ${integ}`);
    }
    let remoteDocsBranchDeleted = false;
    if (state.docs_branch_pushed) {
      const main = join(ctx.mainRoot, state.docs_path);
      const from = isRepo(integ) ? integ : isRepo(main) ? main : null;
      if (!from) warnings.push(`no docs repo found to delete ${cfg.remote}/${branch}`);
      else {
        const r = runGit(["push", cfg.remote, "--delete", branch], { cwd: from });
        if (r.code === 0) remoteDocsBranchDeleted = true;
        else warnings.push(`could not delete remote docs branch ${branch}: ${r.stderr || r.stdout}`);
      }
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
      options: abandonVerb ? { "keep-worktree": { type: "boolean" }, "discard-docs": { type: "boolean" } } : {},
    });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const [branch] = parsed.positionals;
  if (!branch || parsed.positionals.length > 1) {
    const msg = abandonVerb ? "usage: abandon <branch> [--keep-worktree] [--discard-docs]  (--discard-docs also discards uncommitted or detached docs work and uncommitted code changes)" : "usage: cleanup <branch>";
    return { code: 2, result: { error: msg }, text: msg };
  }
  const out = {};
  try {
    if (abandonVerb) {
      await abandonBranch({ cwd: ctx.cwd, branch, keepWorktree: parsed.values["keep-worktree"] === true, discardDocs: parsed.values["discard-docs"] === true }, { report: out });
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
