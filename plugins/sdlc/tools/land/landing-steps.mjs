import { existsSync, realpathSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { runGit, NON_INTERACTIVE } from "./git.mjs";
import { stateKey } from "./state.mjs";
import { Refusal } from "./errors.mjs";

export class StepFailed extends Error {
  constructor(step, message, next = null) {
    super(message);
    this.step = step;
    this.next = next;
  }
}

const hasRef = (cwd, ref) => runGit(["show-ref", "--verify", "--quiet", ref], { cwd }).code === 0;

export function docsSource(cfg, state, branch) {
  const local = join(state.worktree, state.docs_path);
  if (existsSync(join(local, ".git")) && hasRef(local, `refs/heads/${branch}`)) return local;
  return state.docs_branch_pushed ? cfg.remote : null;
}

export function refuseRemoteAhead(cwd, remoteRef, localRef, where) {
  if (runGit(["rev-parse", "--verify", "-q", remoteRef], { cwd }).code !== 0) return;
  const ahead = runGit(["rev-list", remoteRef, "--not", localRef], { cwd });
  if (ahead.code !== 0) throw new Refusal(ahead.stderr || `rev-list ${remoteRef} failed`);
  if (ahead.stdout) {
    throw new Refusal(`the remote branch has commits your local branch lacks; update it first (${where}):\n${ahead.stdout.split("\n").map((l) => `  ${l}`).join("\n")}`);
  }
}

const isRepo = (dir) => existsSync(join(dir, ".git"));

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export function isOurDetachedWorktree(I) {
  const wl = runGit(["worktree", "list", "--porcelain"], { cwd: I.ctx.mainRoot });
  if (wl.code !== 0) return false;
  const target = real(I.int);
  return wl.stdout.split(/\n\n+/).some((block) => {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "));
    return path !== undefined && real(path.slice("worktree ".length)) === target && lines.includes("detached");
  });
}
const ok = (args, cwd) => runGit(args, { cwd }).code === 0;

function git(step, args, cwd, opts = {}) {
  const r = runGit(args, { cwd, ...opts });
  if (r.code !== 0) throw new StepFailed(step, r.stderr || r.stdout || `git ${args[0]} failed`);
  return r.stdout;
}

export function integrationOf(ctx, cfg, branch) {
  const int = join(ctx.mainRoot, cfg.worktreesDir, "_integration");
  return {
    ctx, cfg, branch, int,
    docs: join(int, cfg.path),
    ref: `refs/sdlc/land/${stateKey(branch)}`,
    base: `${cfg.remote}/${cfg.baseBranch}`,
    docsMain: `${cfg.remote}/${cfg.mainBranch}`,
  };
}

export function isAncestor(cwd, a, b) {
  const r = runGit(["merge-base", "--is-ancestor", a, b], { cwd });
  if (r.code === 0 || r.code === 1) return r.code === 0;
  throw new StepFailed("merge-base", r.stderr || `merge-base --is-ancestor ${a} ${b} failed`);
}

export const hasCommit = (cwd, sha) => ok(["cat-file", "-e", `${sha}^{commit}`], cwd);

// A merged PR head may run ahead of the local tip (GitHub's "Update branch", a committed suggestion).
export function headCarries(cwd, remote, head, tip) {
  if (!head || !tip) return false;
  if (head === tip) return true;
  if (!hasCommit(cwd, head)) runGit(["fetch", "--no-recurse-submodules", remote, head], { cwd });
  return hasCommit(cwd, head) && hasCommit(cwd, tip) && runGit(["merge-base", "--is-ancestor", tip, head], { cwd }).code === 0;
}

export function fetchCode(I, opts) {
  git("fetch", ["fetch", "--no-recurse-submodules", I.cfg.remote], I.ctx.mainRoot, opts);
}

export function resetCode(I) {
  runGit(["merge", "--abort"], { cwd: I.int });
  git("integration", ["checkout", "--no-recurse-submodules", "--detach", "--force", I.base], I.int);
  git("integration", ["clean", "-fdx"], I.int);
}

export function fetchDocs(I, opts) {
  git("fetch", ["fetch", "--no-recurse-submodules", I.cfg.remote], I.docs, opts);
}

export function resetDocs(I) {
  runGit(["merge", "--abort"], { cwd: I.docs });
  git("integration", ["checkout", "--no-recurse-submodules", "--detach", "--force", I.docsMain], I.docs);
  git("integration", ["clean", "-fdx"], I.docs);
}

function addIntegration(I) {
  git("integration", ["-c", "submodule.recurse=false", "worktree", "add", "--force", "--detach", I.int, I.base], I.ctx.mainRoot);
}

function refuseForeign(I) {
  if (!isOurDetachedWorktree(I)) {
    throw new Refusal(`${I.int} exists but is not a detached worktree of this repository; move it away (land never resets or cleans it)`);
  }
}

function initDocs(I, opts) {
  try {
    git("integration", ["submodule", "update", "--init", "--", I.cfg.path], I.int, opts);
  } catch (e) {
    if (isOurDetachedWorktree(I) && real(I.docs).startsWith(real(I.int) + sep)) rmSync(I.docs, { recursive: true, force: true });
    throw e;
  }
}

// A user's core.autocrlf=true would check run.md out with CRLF; the integration checkout is ours.
function plainLineEndings(I) {
  if (runGit(["config", "--local", "--get", "core.autocrlf"], { cwd: I.docs }).stdout === "false") return;
  runGit(["config", "--local", "core.autocrlf", "false"], { cwd: I.docs });
  runGit(["read-tree", "--empty"], { cwd: I.docs });
}

export function prepareIntegration(I, opts) {
  fetchCode(I, opts);
  if (!existsSync(I.int)) addIntegration(I);
  else refuseForeign(I);
  if (isRepo(I.docs)) runGit(["merge", "--abort"], { cwd: I.docs });
  resetCode(I);
  if (!isRepo(I.docs)) initDocs(I, opts);
  plainLineEndings(I);
  fetchDocs(I, opts);
  resetDocs(I);
}

export const integrationReady = (I) => existsSync(I.int) && isRepo(I.docs);

// The run archive touches only the docs checkout; the code side stays land's business.
export function prepareDocsIntegration(I, opts, { create = true } = {}) {
  if (!create && !integrationReady(I)) {
    throw new StepFailed("integration", `${I.int} is not set up yet (land or an attended archive creates it)`);
  }
  if (!existsSync(I.int)) {
    if (!ok(["rev-parse", "--verify", "-q", `${I.base}^{commit}`], I.ctx.mainRoot)) fetchCode(I, opts);
    addIntegration(I);
  } else refuseForeign(I);
  if (isRepo(I.docs)) runGit(["merge", "--abort"], { cwd: I.docs });
  else initDocs(I, opts);
  plainLineEndings(I);
  fetchDocs(I, opts?.unattended ? NON_INTERACTIVE : opts);
  resetDocs(I);
}

export function resetIntegration(I) {
  if (!isRepo(I.int) || !isOurDetachedWorktree(I)) return;
  runGit(["merge", "--abort"], { cwd: I.int });
  if (isRepo(I.docs)) {
    runGit(["merge", "--abort"], { cwd: I.docs });
    runGit(["checkout", "--no-recurse-submodules", "--detach", "--force", I.docsMain], { cwd: I.docs });
  }
  runGit(["checkout", "--no-recurse-submodules", "--detach", "--force", I.base], { cwd: I.int });
}

export function deliverDocs(I, source) {
  const spec = `+refs/heads/${I.branch}:${I.ref}`;
  git("docs-fetch", ["fetch", "--no-recurse-submodules", source, spec], I.docs);
  return Number(git("docs-fetch", ["rev-list", "--count", `${I.docsMain}..${I.ref}`], I.docs));
}

export function mergeDocs(I) {
  const r = runGit(["merge", "--no-ff", "-m", `Merge docs branch '${I.branch}'`, I.ref], { cwd: I.docs });
  if (r.code !== 0) {
    runGit(["merge", "--abort"], { cwd: I.docs });
    throw new StepFailed("docs-merge", `docs merge conflict for ${I.branch}: ${r.stdout || r.stderr}`);
  }
  return git("docs-merge", ["rev-parse", "HEAD"], I.docs);
}

const unmerged = (cwd) => runGit(["diff", "--name-only", "--diff-filter=U"], { cwd }).stdout.split("\n").filter(Boolean);

function codeConflict(I, r) {
  runGit(["merge", "--abort"], { cwd: I.int });
  return new StepFailed("code-merge", `code merge conflict for ${I.branch}: ${r.stdout || r.stderr}`);
}

export function mergeCode(I) {
  const { int, branch } = I;
  const path = I.cfg.path;
  const message = `Merge branch '${branch}'`;
  const touchesLink = runGit(["diff", "--quiet", "--ignore-submodules=none", `HEAD...${branch}`, "--", path], { cwd: int }).code === 1;
  if (!touchesLink) {
    const r = runGit(["merge", "--no-ff", "-m", message, branch], { cwd: int });
    if (r.code !== 0) throw codeConflict(I, r);
    return;
  }
  const baseLink = git("code-merge", ["rev-parse", `HEAD:${path}`], int);
  const r = runGit(["merge", "--no-ff", "--no-commit", branch], { cwd: int });
  if (r.code !== 0 && unmerged(int).some((p) => p !== path)) throw codeConflict(I, r);
  git("code-merge", ["update-index", "--cacheinfo", `160000,${baseLink},${path}`], int);
  if (unmerged(int).length > 0) throw codeConflict(I, r);
  git("code-merge", ["commit", "--no-edit", "-m", message], int);
}

export function bump(I, docsCommit) {
  const path = I.cfg.path;
  const current = git("bump", ["rev-parse", `HEAD:${path}`], I.int);
  if (current === docsCommit || isAncestor(I.docs, docsCommit, current)) return false;
  git("bump", ["update-index", "--cacheinfo", `160000,${docsCommit},${path}`], I.int);
  git("bump", ["commit", "-m", `chore: bump docs submodule for ${I.branch}`], I.int);
  return true;
}

export function pushDocs(I) {
  git("docs-push", ["push", "--no-recurse-submodules", I.cfg.remote, `HEAD:refs/heads/${I.cfg.mainBranch}`], I.docs);
}

export const pushCode = (I) => runGit(["push", "--no-recurse-submodules", I.cfg.remote, `HEAD:refs/heads/${I.cfg.baseBranch}`], { cwd: I.int });
