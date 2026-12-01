import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext, isDirIgnored } from "./git.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { readState, writeState } from "./state.mjs";

const HINT = "hint: run /sdlc:doctor";

class Refusal extends Error {}
const refuse = (msg) => new Refusal(msg);
const gitFail = (r) => refuse(`${r.stderr || r.stdout || "git failed"}\n${HINT}`);

function listWorktrees(cwd) {
  const r = runGit(["worktree", "list", "--porcelain"], { cwd });
  if (r.code !== 0) throw gitFail(r);
  return r.stdout.split(/\n\n+/).filter(Boolean).map((block) => {
    const e = { path: "", branch: null };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) e.path = line.slice(9);
      else if (line.startsWith("branch refs/heads/")) e.branch = line.slice(18);
    }
    return e;
  });
}

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

function step(args, cwd) {
  const r = runGit(args, { cwd });
  if (r.code !== 0) throw gitFail(r);
  return r;
}

const takenMessage = (cfg, branch) => `remote docs branch ${cfg.remote}/${branch} already exists; pick another branch name, or delete that remote branch first`;

function remoteDocsBranchExists(ctx, cfg, branch) {
  const main = join(ctx.mainRoot, cfg.path);
  let target = cfg.remote;
  let cwd = main;
  if (!existsSync(join(main, ".git"))) {
    const url = runGit(["config", `submodule.${cfg.submoduleName}.url`], { cwd: ctx.mainRoot });
    if (url.code !== 0 || /^\.\.?\//.test(url.stdout)) return false;
    target = url.stdout;
    cwd = ctx.mainRoot;
  }
  const r = runGit(["ls-remote", "--heads", target, `refs/heads/${branch}`], { cwd });
  if (r.code !== 0) throw refuse(`cannot check the docs remote for ${cfg.remote}/${branch}: ${r.stderr || r.stdout}\n${HINT}`);
  return r.stdout !== "";
}

function wireDocs(wt, cfg, branch, mainRoot, restore) {
  step(["config", "extensions.worktreeConfig", "true"], mainRoot);
  step(["submodule", "update", "--init", "--", cfg.path], wt);
  const docs = join(wt, cfg.path);
  const exists = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: docs }).code === 0;
  let restored = false;
  if (!exists) {
    const remoteRef = `refs/remotes/${cfg.remote}/${branch}`;
    const has = () => runGit(["show-ref", "--verify", "--quiet", remoteRef], { cwd: docs }).code === 0;
    if (runGit(["fetch", cfg.remote], { cwd: docs }).code === 0 && has()) {
      if (!restore) throw refuse(takenMessage(cfg, branch));
      step(["switch", "--no-track", "-c", branch, `${cfg.remote}/${branch}`], docs);
      restored = true;
    }
  }
  if (!restored) step(["switch", ...(exists ? [] : ["-c"]), branch], docs);
  step(["config", "--worktree", `submodule.${cfg.submoduleName}.ignore`, "all"], wt);
  return { docs, restored };
}

export async function setupWorktree({ cwd, branch = null, from = null, adopt = null }) {
  const ctx = projectContext(cwd);
  if (!ctx.mainRoot) throw refuse("not inside a git repository");
  const cfg = loadDocsRepoConfig(ctx.mainRoot);
  if (!cfg.enabled) {
    throw refuse(`docs_repo is not configured in .sdlc/sdlc.local.yaml${cfg.warnings.length ? ` (${cfg.warnings.join("; ")})` : ""}`);
  }

  if (from !== null && from.startsWith("-")) throw refuse(`--from must be a ref, not an option: ${from}`);
  const reserved = (b) => {
    const why = b === cfg.mainBranch ? "the docs main branch" : b === cfg.baseBranch ? "the base branch" : b === "_integration" ? "the integration directory name" : null;
    if (why) throw refuse(`${b} is reserved (${why}); pick another branch name`);
  };
  const warnings = [...cfg.warnings];
  let prior = null;
  const checkState = () => {
    prior = readState(ctx.commonDir, branch);
    if (prior && !["cleaned", "abandoned"].includes(prior.stage)) {
      throw refuse(`${branch} already has state at stage ${prior.stage}`);
    }
  };
  const plansIgnored = () => {
    if (!isDirIgnored(ctx.mainRoot, "docs/plans")) throw refuse("docs/plans must be git-ignored in docs_repo mode (D31): add /docs/plans/ to .gitignore");
  };
  let wt;
  let adopted = false;
  let created = false;
  let createdBranch = false;
  let reuse = false;
  if (adopt) {
    const target = real(resolve(cwd, adopt));
    if (target === real(join(ctx.mainRoot, cfg.worktreesDir, "_integration"))) {
      throw refuse(`cannot adopt ${target}: _integration is reserved for land`);
    }
    const all = listWorktrees(ctx.mainRoot);
    const hit = all.find((w) => real(w.path) === target);
    if (!hit) throw refuse(`${target} is not a worktree of this repository`);
    if (real(all[0].path) === target) throw refuse("cannot adopt the main worktree");
    if (!hit.branch) throw refuse("adopt needs a branch: the worktree has a detached HEAD");
    wt = target;
    branch = hit.branch;
    reserved(branch);
    checkState();
    plansIgnored();
    adopted = true;
  } else {
    if (!branch) throw refuse("usage: setup <branch> | setup --adopt <path>");
    if (runGit(["check-ref-format", "--branch", branch], { cwd: ctx.mainRoot }).code !== 0) {
      throw refuse(`invalid branch name: ${branch}`);
    }
    reserved(branch);
    checkState();
    if (!isDirIgnored(ctx.mainRoot, cfg.worktreesDir)) {
      throw refuse(`${cfg.worktreesDir}/ is not git-ignored; add '${cfg.worktreesDir}/' to .gitignore (or run /sdlc:init)`);
    }
    plansIgnored();
    wt = join(ctx.mainRoot, cfg.worktreesDir, branch.replaceAll("/", "-"));
    if (existsSync(wt)) throw refuse(`${wt} already exists; remove it or pick another branch name`);
    if (prior === null && remoteDocsBranchExists(ctx, cfg, branch)) throw refuse(takenMessage(cfg, branch));
    reuse = prior !== null && runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.mainRoot }).code === 0;
    if (reuse && from !== null) throw refuse(`${branch} already exists and is being reused; --from cannot apply to it`);
  }

  if (!adopted) {
    if (reuse) {
      step(["worktree", "add", wt, branch], ctx.mainRoot);
      warnings.push(`reusing the existing branch ${branch} with its commits`);
    } else {
      if (from === null || from.startsWith(`${cfg.remote}/`)) step(["fetch", cfg.remote], ctx.mainRoot);
      step(["worktree", "add", "--no-track", wt, "-b", branch, from ?? `${cfg.remote}/${cfg.baseBranch}`], ctx.mainRoot);
      createdBranch = true;
    }
    created = true;
  }

  let docs;
  let state;
  try {
    const wired = wireDocs(wt, cfg, branch, ctx.mainRoot, prior !== null);
    docs = wired.docs;
    if (wired.restored) warnings.push(`restored docs branch ${branch} from ${cfg.remote}`);
    if (!isDirIgnored(wt, "docs/plans")) warnings.push(`docs/plans is not git-ignored in ${wt} (its .gitignore predates the ignore line); add /docs/plans/ to .gitignore on ${branch}`);
    const previous = prior
      ? [...(prior.previous_attempts ?? []), { stage: prior.stage, runs: prior.runs, pr: prior.pr, docs_branch_pushed: prior.docs_branch_pushed === true, history: prior.history, created_at: prior.created_at, updated_at: prior.updated_at }]
      : [];
    state = writeState(ctx.commonDir, branch, {
      branch, stage: "setup", worktree: wt, docs_path: cfg.path, adopted, runs: [], history: [], pr: null, docs_branch_pushed: wired.restored, previous_attempts: previous, created_at: new Date().toISOString(),
    });
  } catch (e) {
    if (!created) throw e instanceof Refusal ? e : refuse(`${e.message}\n${HINT}`);
    const notes = [];
    if (runGit(["worktree", "remove", "--force", wt], { cwd: ctx.mainRoot }).code !== 0) notes.push(`manual cleanup needed: ${wt}`);
    if (createdBranch && runGit(["branch", "-D", branch], { cwd: ctx.mainRoot }).code !== 0) notes.push(`manual cleanup needed: branch ${branch}`);
    if (e instanceof Refusal) throw refuse([e.message.replace(`\n${HINT}`, ""), ...notes, HINT].join("\n"));
    throw refuse([e.message, ...notes, HINT].join("\n"));
  }
  if (adopted || reuse) {
    const up = runGit(["rev-parse", "--abbrev-ref", `${branch}@{upstream}`], { cwd: ctx.mainRoot });
    if (up.code === 0 && [cfg.baseBranch, cfg.mainBranch].some((b) => up.stdout === `${cfg.remote}/${b}`)) {
      if (runGit(["branch", "--unset-upstream", branch], { cwd: ctx.mainRoot }).code === 0) {
        warnings.push(`unset upstream ${up.stdout} of ${branch} so a bare git push cannot reach it`);
      } else {
        warnings.push(`could not unset upstream ${up.stdout} of ${branch}; a bare git push may reach it`);
      }
    }
  }
  return { worktree: wt, docsPath: docs, state, warnings };
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { from: { type: "string" }, adopt: { type: "string" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1 || (positionals.length === 1) === Boolean(values.adopt) || (values.adopt && values.from)) {
    const msg = "usage: setup <branch> [--from <ref>] | setup --adopt <path>";
    return { code: 2, result: { error: msg }, text: msg };
  }
  try {
    const r = await setupWorktree({ cwd: ctx.cwd, branch: positionals[0] ?? null, from: values.from ?? null, adopt: values.adopt ?? null });
    const result = {
      worktree: r.worktree, docsPath: r.docsPath, branch: r.state.branch, stage: r.state.stage,
      adopted: r.state.adopted, warnings: r.warnings,
    };
    const text = [...r.warnings.map((w) => `warning: ${w}`), `worktree: ${r.worktree}`, `docs: ${r.docsPath}`, `branch: ${r.state.branch}`, `stage: ${r.state.stage}`].join("\n");
    return { code: 0, result, text };
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
