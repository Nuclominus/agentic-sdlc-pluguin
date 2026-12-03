import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runGit } from "./git.mjs";
import { Refusal, gitFail } from "./errors.mjs";
import { headCarries } from "./landing-steps.mjs";
import { stateFileOf } from "./state.mjs";

export const isRepo = (dir) => existsSync(join(dir, ".git"));
export const list = (out) => out.split("\n").map((l) => `  ${l}`).join("\n");
const hasRef = (cwd, ref) => runGit(["show-ref", "--verify", "--quiet", ref], { cwd }).code === 0;
const docsOf = (state) => join(state.worktree, state.docs_path);

export const earlyDocsWayOut = (commonDir, branch) =>
  `if the code will never land, set "stage" to "abandoned" in ${stateFileOf(commonDir, branch)} by hand, then remove the worktree and the code and docs branches and close the code PR yourself; a revert on the docs main branch does not clear it (GitHub keeps the PR merged)`;

export const DOCS_ON_MAIN = "docs already on main; only land may continue";

const resumeStage = (s) => (s.stage === "failed" ? s.failed_at : s.stage);
export const stageLabel = (s) => `${s.stage}${s.stage === "failed" ? `@${s.failed_at}` : ""}`;
export const docsPushedStage = (s) => resumeStage(s) === "docs-pushed";
export const codeNotPushed = (s) => !["code-pushed", "landed", "cleaned", "abandoned"].includes(resumeStage(s));
export const docsShas = (s) => [...new Set([s.docs_published, s.docs_commit].filter(Boolean))];
export function unsealedRuns(wt) {
  const plans = join(wt, "docs", "plans");
  if (!existsSync(plans)) return [];
  return readdirSync(plans, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(plans, d.name, ".checkpoint")) && !existsSync(join(plans, d.name, ".checkpoint", "_sealed")))
    .map((d) => d.name)
    .sort();
}

export const PLANS_HINT = "ignore docs/plans (D31): add /docs/plans/ to .gitignore; run records are never committed";

const statusPath = (line) => line.slice(3).replace(/^"(.*)"$/, "$1");
const underPlans = (p) => p === "docs/" || p === "docs/plans/" || p.startsWith("docs/plans/");

export function docsLosses(cfg, state, branch) {
  const docs = docsOf(state);
  if (!isRepo(docs)) return [];
  const losses = [];
  const st = runGit(["status", "--porcelain"], { cwd: docs });
  if (st.code !== 0) throw gitFail(st);
  if (st.stdout) losses.push({ what: `uncommitted changes in the docs checkout ${docs}`, detail: list(st.stdout) });
  const head = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: docs });
  if (head.stdout !== branch) {
    const extra = hasRef(docs, `refs/heads/${branch}`) ? [`refs/heads/${branch}`] : [];
    const ahead = runGit(["rev-list", "HEAD", "--not", `--remotes=${cfg.remote}`, ...extra], { cwd: docs });
    if (ahead.code !== 0) throw gitFail(ahead);
    if (ahead.stdout) losses.push({ what: `docs HEAD is ${head.stdout ? `on ${head.stdout}` : "detached"} with commits not on ${branch} or ${cfg.remote}`, detail: list(ahead.stdout) });
  }
  return losses;
}

export function unpushedDocsBranch(cfg, state, branch) {
  const docs = docsOf(state);
  if (!isRepo(docs) || !hasRef(docs, `refs/heads/${branch}`)) return [];
  if (headCarries(docs, cfg.remote, state.docs_merged_head, runGit(["rev-parse", `refs/heads/${branch}`], { cwd: docs }).stdout)) return [];
  const fetch = runGit(["fetch", cfg.remote], { cwd: docs });
  if (fetch.code !== 0) {
    return [{ what: `cannot verify docs branch ${branch} in ${docs}: fetching ${cfg.remote} failed`, detail: list(fetch.stderr || fetch.stdout || "git fetch failed") }];
  }
  const ahead = runGit(["rev-list", `refs/heads/${branch}`, "--not", `--remotes=${cfg.remote}`], { cwd: docs });
  if (ahead.code !== 0) throw gitFail(ahead);
  return ahead.stdout ? [{ what: `docs branch ${branch} has commits on no ${cfg.remote} ref`, detail: list(ahead.stdout) }] : [];
}

function localOnlyTags(cfg, docs, losses) {
  const local = runGit(["for-each-ref", "--format=%(refname)", "refs/tags"], { cwd: docs });
  if (local.code !== 0) throw gitFail(local);
  if (!local.stdout) return [];
  const remote = runGit(["ls-remote", "--tags", cfg.remote], { cwd: docs });
  if (remote.code !== 0) {
    losses.push({ what: `cannot verify local docs tags in ${docs}: ls-remote ${cfg.remote} failed`, detail: list(remote.stderr || remote.stdout || "git ls-remote failed") });
    return [];
  }
  const known = new Set(remote.stdout.split("\n").map((l) => l.split("\t")[1]).filter(Boolean).map((r) => r.replace(/\^\{\}$/, "")));
  return local.stdout.split("\n").filter((t) => !known.has(t));
}

export function otherDocsRefs(cfg, state, branch) {
  const docs = docsOf(state);
  if (!isRepo(docs)) return [];
  const losses = [];
  const own = hasRef(docs, `refs/heads/${branch}`) ? [`refs/heads/${branch}`] : [];
  const tags = localOnlyTags(cfg, docs, losses);
  const refs = runGit(["rev-list", `--exclude=${branch}`, "--branches", ...tags, "--not", `--remotes=${cfg.remote}`, ...own], { cwd: docs });
  if (refs.code !== 0) throw gitFail(refs);
  if (refs.stdout) losses.push({ what: `other local docs branches or tags in ${docs} hold commits on no ${cfg.remote} ref`, detail: list(refs.stdout) });
  const stash = runGit(["stash", "list"], { cwd: docs });
  if (stash.code !== 0) throw gitFail(stash);
  if (stash.stdout) losses.push({ what: `stashed docs work in ${docs}`, detail: list(stash.stdout) });
  return losses;
}

export function codeLosses(cfg, state, branch) {
  const wt = state.worktree;
  const losses = [];
  const st = runGit(["status", "--porcelain"], { cwd: wt });
  if (st.code !== 0) throw gitFail(st);
  const lines = st.stdout ? st.stdout.split("\n") : [];
  const plans = lines.filter((l) => l.startsWith("?? ") && underPlans(statusPath(l)));
  const other = lines.filter((l) => !plans.includes(l));
  if (plans.length) losses.push({ what: `untracked run records in the code worktree ${wt}; ${PLANS_HINT}`, detail: list(plans.join("\n")) });
  if (other.length) losses.push({ what: `uncommitted changes in the code worktree ${wt}`, detail: list(other.join("\n")) });
  const head = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: wt });
  if (head.stdout !== branch) {
    const keep = [`${cfg.remote}/${cfg.baseBranch}`, ...(hasRef(wt, `refs/heads/${branch}`) ? [`refs/heads/${branch}`] : [])];
    const ahead = runGit(["rev-list", "HEAD", "--not", ...keep], { cwd: wt });
    if (ahead.code !== 0) throw gitFail(ahead);
    if (ahead.stdout) losses.push({ what: `code HEAD is ${head.stdout ? `on ${head.stdout}` : "detached"} with commits not on ${keep.join(" or ")}`, detail: list(ahead.stdout) });
  }
  return losses;
}

export function docsRepoFor(ctx, cfg, state) {
  return [docsOf(state), join(ctx.mainRoot, cfg.worktreesDir, "_integration", state.docs_path), join(ctx.mainRoot, state.docs_path)]
    .find((d) => existsSync(d) && isRepo(d)) ?? null;
}

export function refuseIfDocsOnMain(cfg, state, repo) {
  const shas = docsShas(state);
  if (!shas.length) return;
  const target = `${cfg.remote}/${cfg.mainBranch}`;
  const cannot = (why) => new Refusal(`cannot verify whether docs merge ${shas.join(" or ")} reached ${target}: ${why}`);
  if (!repo) throw cannot("no docs checkout found");
  const fetch = runGit(["fetch", cfg.remote], { cwd: repo });
  if (fetch.code !== 0) throw cannot(`fetching ${cfg.remote} in ${repo} failed\n${fetch.stderr || fetch.stdout}`);
  for (const sha of shas) {
    if (runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: repo }).code !== 0) continue;
    const anc = runGit(["merge-base", "--is-ancestor", sha, target], { cwd: repo });
    if (anc.code === 1) continue;
    if (anc.code !== 0) throw gitFail(anc);
    throw new Refusal(`${DOCS_ON_MAIN} (docs merge ${sha} is on ${target})`);
  }
}
