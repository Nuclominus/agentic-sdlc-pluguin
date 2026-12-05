import { existsSync } from "node:fs";
import { runGit } from "./git.mjs";
import { writeState, transition, DOCS_FIRST_LANDING } from "./state.mjs";
import { Refusal } from "./errors.mjs";
import { prView, prFor, prCreate, prMerge, prClose, prDisableAuto, GhFailed, defaultExec } from "./pr.mjs";
import {
  StepFailed, integrationOf, isAncestor, hasCommit, prepareIntegration, fetchCode, fetchDocs, resetCode,
  deliverDocs, bump, docsSource, refuseRemoteAhead, headCarries,
} from "./landing-steps.mjs";

export const bumpBranchOf = (branch) => `sdlc/bump-docs/${branch}`;
export const pinMessageOf = (sha) => `chore: pin docs submodule at ${sha.slice(0, 12)}`;

const MAX_PASSES = 12;
const short = (sha) => (sha ? sha.slice(0, 12) : "unknown");
const prOf = (pr) => ({ number: pr.number, url: pr.url ?? null });

function git(step, args, cwd) {
  const r = runGit(args, { cwd });
  if (r.code !== 0) throw new StepFailed(step, r.stderr || r.stdout || `git ${args[0]} failed`);
  return r.stdout;
}

// Only a same-repository PR from our own head into the expected base may be adopted and merged.
const ours = (v, head, base) => ["OPEN", "MERGED", "CLOSED"].includes(v.state) && !v.crossRepo && v.head === head && v.base === base;

function checksText(v) {
  const c = v.checks;
  const parts = [];
  if (v.reviewDecision) parts.push(`review ${v.reviewDecision}`);
  if (v.mergeable === "CONFLICTING") parts.push("CONFLICTING: resolve the merge conflict on GitHub or in the branch");
  if (c && (c.pass || c.fail || c.pending)) parts.push(`checks ${c.pass} passing, ${c.fail} failing, ${c.pending} pending`);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

export function landPrPass({ ctx, cfg, branch, state: initial, report, fence, exec = defaultExec, acceptDocsRewrite = false }) {
  let state = initial;
  const I = integrationOf(ctx, cfg, branch);
  const again = `land ${branch}`;
  const step = (s) => report.steps.push(s);
  const save = (extra) => {
    state = writeState(ctx.commonDir, branch, { ...state, ...extra });
  };
  const persist = (to, extra = {}) => {
    state = writeState(ctx.commonDir, branch, transition(state, to, extra));
    report.stage = state.stage;
  };
  const resumeAt = () => (state.stage === "failed" ? state.failed_at : state.stage);
  const view = (ref, cwd) => prView(ref, { cwd, exec });
  const find = (head, base, cwd) => prFor(head, base, { cwd, exec });
  const codeCwd = ctx.mainRoot;
  const docsFirst = state.landing_mode === "pr-docs-first" || DOCS_FIRST_LANDING.includes(resumeAt()) ||
    (resumeAt() === "awaiting-decision" && cfg.landing.mode === "pr-docs-first");

  function covered(docsSha) {
    if (!docsSha) return false;
    fetchCode(I);
    const current = git("bump", ["rev-parse", `${I.base}:${cfg.path}`], I.int);
    if (current === docsSha) return true;
    return hasCommit(I.docs, docsSha) && hasCommit(I.docs, current) && isAncestor(I.docs, docsSha, current);
  }

  function requestMerge(v, cwd, { kind, label, method = cfg.landing.mergeMethod, deleteBranch = false, matchHead = null }) {
    if (v.autoMerge) {
      step(`waiting for ${label} to merge (auto-merge is on${checksText(v)})`);
      report.waiting = { kind, ...prOf(v) };
      return false;
    }
    fence(`${kind}-pr-merge`);
    const auto = prMerge(v.number, { cwd, method, auto: true, deleteBranch, matchHead, exec });
    let after = view(v.number, cwd);
    if (after.state === "MERGED") {
      step(`merged ${label}`);
      return true;
    }
    if (auto.ok) {
      step(`enabled auto-merge (${method}) on ${label}; it merges once review and checks pass${checksText(after)}`);
      report.waiting = { kind, ...prOf(v) };
      return false;
    }
    const direct = prMerge(v.number, { cwd, method, auto: false, deleteBranch, matchHead, exec });
    after = view(v.number, cwd);
    if (after.state === "MERGED") {
      step(`merged ${label} (auto-merge unavailable: ${auto.reason})`);
      return true;
    }
    if (matchHead && after.headOid !== matchHead) {
      step(`${label} moved to ${short(after.headOid)} while land merged ${short(matchHead)}; nothing merged`);
      report.waiting = { kind, ...prOf(v) };
      return false;
    }
    throw new StepFailed(
      `${kind}-pr-merge`,
      `${label} cannot be merged yet; auto-merge: ${auto.reason || "refused"}; merge: ${direct.reason || "refused"}`,
      `get ${label} approved with green checks (or merge it on GitHub), then ${again}`,
    );
  }

  function neutraliseGitlink() {
    const path = cfg.path;
    const tip = git("integration", ["rev-parse", `refs/heads/${branch}`], codeCwd);
    const fork = git("code-merge", ["merge-base", I.base, tip], I.int);
    const link = (rev) => runGit(["rev-parse", `${rev}:${path}`], { cwd: I.int }).stdout;
    const own = link(tip);
    const forkLink = link(fork);
    if (own === forkLink) return;
    git("integration", ["checkout", "--no-recurse-submodules", "--detach", "--force", tip], I.int);
    git("code-merge", ["update-index", "--cacheinfo", `160000,${forkLink},${path}`], I.int);
    git("code-merge", ["commit", "-m", `chore: undo the docs submodule move on ${branch}`], I.int);
    const sha = git("code-merge", ["rev-parse", "HEAD"], I.int);
    const onBranch = existsSync(state.worktree) && runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: state.worktree }).stdout === branch;
    if (onBranch) git("code-merge", ["merge", "--ff-only", sha], state.worktree);
    else git("code-merge", ["update-ref", `refs/heads/${branch}`, sha, tip], codeCwd);
    resetCode(I);
    step(`undid the docs gitlink move on ${branch} (the bump PR moves it after the docs merge)`);
  }

  function pushCodeBranch() {
    refuseRemoteAhead(I.int, `refs/remotes/${cfg.remote}/${branch}`, `refs/heads/${branch}`, `${cfg.remote}/${branch} in the code repo`);
    fence("code-branch-push");
    git("code-branch-push", ["push", "--no-recurse-submodules", cfg.remote, `refs/heads/${branch}:refs/heads/${branch}`], codeCwd);
  }

  function openDocs(code) {
    const source = docsSource(cfg, state, branch);
    if (!source) {
      step(`no docs branch ${branch}; no docs PR`);
      return null;
    }
    const ahead = deliverDocs(I, source);
    if (ahead === 0) {
      step(`docs branch ${branch} adds nothing to ${cfg.mainBranch}; no docs PR`);
      return null;
    }
    if (state.docs_branch_pushed) {
      refuseRemoteAhead(I.docs, `refs/remotes/${cfg.remote}/${branch}`, I.ref, `${cfg.remote}/${branch} in the docs repo`);
    }
    fence("docs-branch-push");
    git("docs-branch-push", ["push", "--no-recurse-submodules", cfg.remote, `${I.ref}:refs/heads/${branch}`], I.docs);
    if (!state.docs_branch_pushed) save({ docs_branch_pushed: true });
    const pushed = git("docs-branch-push", ["rev-parse", I.ref], I.docs);
    const existing = find(branch, cfg.mainBranch, I.docs);
    const mine = ours(existing, branch, cfg.mainBranch);
    if (mine && (existing.state === "OPEN" || (existing.state === "MERGED" && headCarries(I.docs, cfg.remote, existing.headOid, pushed)))) {
      step(`docs PR #${existing.number} carries docs branch ${branch} (${ahead} commit(s))`);
      return prOf(existing);
    }
    const created = prCreate({
      cwd: I.docs, base: cfg.mainBranch, head: branch, title: `docs: ${branch}`, exec,
      body: docsFirst
        ? `Living docs for ${code.url ?? `code PR #${code.number}`}.\n\n/sdlc:land merges this pull request first, then pins the docs submodule at its merge in the code pull request.`
        : `Living docs for ${code.url ?? `code PR #${code.number}`}.\n\n/sdlc:land merges this pull request after the code pull request is merged.`,
    });
    step(`opened docs PR #${created.number} for docs branch ${branch} (${ahead} commit(s)); it merges ${docsFirst ? "before" : "after"} the code PR`);
    return created;
  }

  function findCodePr() {
    const code = find(branch, cfg.baseBranch, codeCwd);
    if (code.state === "NONE") {
      throw new Refusal(`no pull request for ${branch}; open one (gh pr create --head ${branch} --base ${cfg.baseBranch}) or rerun the pipeline's docs phase, then ${again}`);
    }
    if (code.state === "CLOSED") throw new Refusal(`pull request #${code.number} for ${branch} is closed; reopen it or open a new one, then ${again}`);
    if (code.state !== "OPEN" && code.state !== "MERGED") throw new Refusal(`cannot read the state of the pull request for ${branch}`);
    if (code.base !== cfg.baseBranch) {
      throw new Refusal(`pull request #${code.number} for ${branch} targets ${code.base}, not ${cfg.baseBranch}; retarget it, then ${again}`);
    }
    if (!ours(code, branch, cfg.baseBranch)) {
      throw new Refusal(`pull request #${code.number} for ${branch} does not come from ${branch} in this repository (a fork or another head); open one from ${branch}, then ${again}`);
    }
    if (code.state === "MERGED") {
      const tip = git("integration", ["rev-parse", `refs/heads/${branch}`], codeCwd);
      if (!headCarries(codeCwd, cfg.remote, code.headOid, tip)) {
        throw new Refusal(`pull request #${code.number} for ${branch} is already merged at ${short(code.headOid)}, but ${branch} is at ${short(tip)} with commits that PR does not carry; open a new pull request for ${branch}, then ${again}`);
      }
    }
    return code;
  }

  function openCode() {
    const code = findCodePr();
    if (code.state !== "MERGED") {
      neutraliseGitlink();
      pushCodeBranch();
    }
    const docsPr = openDocs(code);
    persist("pr:code-merging", { landing_mode: "pr", code_pr: prOf(code), docs_pr: docsPr });
    step(`code PR #${code.number} lands ${branch} into ${cfg.baseBranch}`);
  }

  function openBump() {
    resetCode(I);
    fetchDocs(I);
    const tip = git("bump", ["rev-parse", I.docsMain], I.docs);
    if (!bump(I, tip)) throw new StepFailed("bump", `${I.base} already points ${cfg.path} at or past ${short(tip)}`);
    const head = bumpBranchOf(branch);
    fence("bump-push");
    git("bump-push", ["push", "--no-recurse-submodules", "--force", cfg.remote, `HEAD:refs/heads/${head}`], I.int);
    resetCode(I);
    const existing = find(head, cfg.baseBranch, codeCwd);
    if (existing.state === "OPEN" && ours(existing, head, cfg.baseBranch)) {
      step(`pushed the gitlink bump to ${short(tip)} onto bump PR #${existing.number}`);
      return { ...prOf(existing), head };
    }
    const created = prCreate({
      cwd: codeCwd, base: cfg.baseBranch, head, title: `chore: bump docs submodule for ${branch}`, exec,
      body: `Points ${cfg.path} at ${cfg.remote}/${cfg.mainBranch} ${short(tip)}, which carries ${state.docs_pr?.url ?? `docs PR #${state.docs_pr?.number}`}.\n\nOpened by /sdlc:land after ${state.code_pr?.url ?? `code PR #${state.code_pr?.number}`} merged.`,
    });
    step(`opened bump PR #${created.number} pointing ${cfg.path} at ${short(tip)}`);
    return { ...created, head };
  }

  function followNewCode(n, problem) {
    const next = find(branch, cfg.baseBranch, codeCwd);
    if (!(next.number > n) || !["OPEN", "MERGED"].includes(next.state) || !ours(next, branch, cfg.baseBranch)) return null;
    const local = runGit(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: codeCwd });
    if (next.state === "MERGED" && local.code === 0 && !headCarries(codeCwd, cfg.remote, next.headOid, local.stdout)) return null;
    save({ code_pr: prOf(next) });
    step(`code PR #${n} ${problem}; following code PR #${next.number} for ${branch} instead`);
    return next;
  }

  const newCodeAction = () => `open a new pull request from ${branch} into ${cfg.baseBranch} (land follows it), then ${again}; or /sdlc:land abandon ${branch}`;

  function advanceCode() {
    const n = state.code_pr.number;
    const label = `code PR #${n}`;
    const v = view(n, codeCwd);
    if (v.state === "OPEN") return requestMerge(v, codeCwd, { kind: "code", label });
    if (v.state === "CLOSED") {
      if (followNewCode(n, "was closed without merging")) return true;
      throw new StepFailed("code-pr", `${label} was closed without merging`, `reopen ${label}, then ${again}; or /sdlc:land abandon ${branch}`);
    }
    if (v.state !== "MERGED") throw new StepFailed("code-pr", `cannot read the state of ${label}`);
    if (v.base !== cfg.baseBranch) {
      if (followNewCode(n, `was merged into ${v.base}, not ${cfg.baseBranch}`)) return true;
      throw new StepFailed("code-pr", `${label} was merged into ${v.base}, not ${cfg.baseBranch}`, newCodeAction());
    }
    const local = runGit(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: codeCwd });
    const tip = local.code === 0 ? local.stdout : null;
    if (tip && v.headOid && !headCarries(codeCwd, cfg.remote, v.headOid, tip)) {
      throw new StepFailed("code-pr", `${label} merged ${short(v.headOid)}, but ${branch} is at ${short(tip)}: commits after the merge are not on ${cfg.baseBranch}`, `move those commits to a new branch and pull request, or reset ${branch} to ${short(v.headOid)}, then ${again}`);
    }
    fetchCode(I);
    save({ code_merge_commit: v.mergeCommit, code_merged_head: v.headOid });
    step(`${label} is merged into ${cfg.baseBranch} (${short(v.mergeCommit)})`);
    persist(state.docs_pr ? "pr:docs-merging" : "landed");
    return true;
  }

  function advanceDocs() {
    const n = state.docs_pr.number;
    const label = `docs PR #${n}`;
    const v = view(n, I.docs);
    if (v.state === "OPEN") return requestMerge(v, I.docs, { kind: "docs", label });
    if (v.state === "CLOSED") return replaceClosedDocs(label);
    if (v.state !== "MERGED") throw new StepFailed("docs-pr", `cannot read the state of ${label}`);
    fetchDocs(I);
    const docsMerge = v.mergeCommit ?? git("docs-pr", ["rev-parse", I.docsMain], I.docs);
    save({ docs_merge_commit: docsMerge, docs_merged_head: v.headOid });
    step(`${label} is merged into ${cfg.mainBranch} (${short(docsMerge)})`);
    return docsLanded(docsMerge);
  }

  // The remote docs branch is followed only when it builds on what land pushed, or with --accept-docs-rewrite.
  let rewritten = false;
  function docsTip() {
    const at = (ref) => {
      const r = runGit(["rev-parse", "--verify", "-q", ref], { cwd: I.docs });
      return r.code === 0 ? r.stdout : null;
    };
    const pushed = at(I.ref);
    const remote = at(`refs/remotes/${cfg.remote}/${branch}`);
    if (!pushed) return remote;
    if (!remote || remote === pushed || isAncestor(I.docs, pushed, remote)) return remote ?? pushed;
    rewritten = true;
    if (!acceptDocsRewrite) return pushed;
    const dropped = runGit(["rev-list", "--oneline", pushed, "--not", remote, I.docsMain], { cwd: I.docs }).stdout;
    git("docs-pr", ["update-ref", I.ref, remote, pushed], I.docs);
    report.warnings.push(`accepted the rewritten docs branch ${branch} (${short(remote)}); dropped from what land pushed:\n${dropped}`);
    rewritten = false;
    return remote;
  }

  function replaceClosedDocs(label) {
    fetchDocs(I);
    const tip = docsTip();
    const newer = find(branch, cfg.mainBranch, I.docs);
    if (newer.number !== state.docs_pr.number && ours(newer, branch, cfg.mainBranch) &&
        ((newer.state === "OPEN" && newer.headOid === tip) || (newer.state === "MERGED" && headCarries(I.docs, cfg.remote, newer.headOid, tip)))) {
      save({ docs_pr: prOf(newer) });
      step(`${label} was closed; following docs PR #${newer.number} for ${branch} instead`);
      return true;
    }
    if (tip && isAncestor(I.docs, tip, I.docsMain)) {
      save({ docs_merge_commit: tip, docs_merged_head: tip });
      step(`${label} was closed, but docs branch ${branch} (${short(tip)}) is already on ${cfg.mainBranch}`);
      return docsLanded(tip);
    }
    if (rewritten) {
      throw new StepFailed(
        "docs-pr", `${label} was closed and docs branch ${branch} was rewritten on ${cfg.remote}; land follows only a branch that builds on what it pushed`,
        `check the rewritten docs branch, open a docs PR for it if there is none, then ${again} --accept-docs-rewrite`,
      );
    }
    throw new StepFailed(
      "docs-pr", `${label} was closed without merging${docsFirst ? "" : `; the code is already on ${cfg.baseBranch}`}`,
      `reopen ${label}, or open a new docs PR for ${branch} into ${cfg.mainBranch} in the docs repo, then ${again}`,
    );
  }

  function docsLanded(docsMerge) {
    if (docsFirst) return pinStage(docsMerge);
    if (covered(docsMerge)) {
      step(`${I.base} already points ${cfg.path} at or past ${short(docsMerge)}; no bump needed`);
      persist("landed");
      return true;
    }
    persist("pr:bump-merging", { bump_pr: openBump() });
    return true;
  }

  function advanceBump() {
    const n = state.bump_pr.number;
    const label = `bump PR #${n}`;
    if (covered(state.docs_merge_commit)) {
      const v = view(n, codeCwd);
      if (v.state === "OPEN") {
        prClose(n, { cwd: codeCwd, exec, comment: `Superseded: ${cfg.baseBranch} already points ${cfg.path} at or past this docs merge.` });
        step(`closed ${label}: ${I.base} already carries the docs merge`);
      } else step(`${label} is merged`);
      const head = bumpBranchOf(branch);
      if (runGit(["ls-remote", "--exit-code", "--heads", cfg.remote, head], { cwd: codeCwd }).code === 0) {
        const del = runGit(["push", "--no-recurse-submodules", cfg.remote, `:refs/heads/${head}`], { cwd: codeCwd });
        if (del.code !== 0) report.warnings.push(`could not delete ${cfg.remote}/${head}: ${del.stderr || del.stdout}`);
      }
      persist("landed");
      return true;
    }
    const v = view(n, codeCwd);
    if (v.state === "CLOSED" || v.state === "MERGED") {
      save({ bump_pr: openBump() });
      return true;
    }
    if (v.state !== "OPEN") throw new StepFailed("bump-pr", `cannot read the state of ${label}`);
    if (v.mergeable === "CONFLICTING") {
      openBump();
      step(`rebuilt ${label} on the moved ${cfg.baseBranch}`);
      return requestMerge(view(n, codeCwd), codeCwd, { kind: "bump", label, deleteBranch: true });
    }
    return requestMerge(v, codeCwd, { kind: "bump", label, deleteBranch: true });
  }

  const codeProblem = (v) => (v.state === "CLOSED" ? "was closed without merging"
    : v.state === "OPEN" && v.base !== cfg.baseBranch ? `targets ${v.base}, not ${cfg.baseBranch}`
    : v.state === "MERGED" && v.base !== cfg.baseBranch ? `was merged into ${v.base}, not ${cfg.baseBranch}`
    : v.state === "OPEN" || v.state === "MERGED" ? null : "cannot be read");

  function codeView() {
    const n = state.code_pr.number;
    const v = view(n, codeCwd);
    const problem = codeProblem(v);
    if (!problem) return v;
    const next = followNewCode(n, problem);
    if (next) return next;
    const docsMerged = Boolean(state.docs_merge_commit && state.docs_pr);
    throw new StepFailed(
      "code-pr", `code PR #${n} ${problem}${docsMerged ? `; docs PR #${state.docs_pr.number} is already merged into ${cfg.mainBranch}` : ""}`,
      v.state === "MERGED"
        ? newCodeAction()
        : `reopen code PR #${n} (or retarget it to ${cfg.baseBranch}), then ${again}; or /sdlc:land abandon ${branch}`,
    );
  }

  function rewindLocalBranch(to, from) {
    const onBranch = existsSync(state.worktree ?? "") && runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: state.worktree }).stdout === branch;
    const r = onBranch ? runGit(["reset", "--keep", to], { cwd: state.worktree }) : runGit(["update-ref", `refs/heads/${branch}`, to, from], { cwd: codeCwd });
    if (r.code !== 0) {
      throw new StepFailed("code-pr", `could not move ${branch} back from the unmerged docs pin ${short(from)} to ${short(to)}: ${r.stderr || r.stdout}`, `run git reset --keep ${short(to)} on ${branch}${onBranch ? ` in ${state.worktree}` : ""}, then ${again}`);
    }
  }

  function moveLocalBranch(sha, tip) {
    const onBranch = existsSync(state.worktree ?? "") && runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: state.worktree }).stdout === branch;
    if (!onBranch) {
      git("pin", ["update-ref", `refs/heads/${branch}`, sha, tip], codeCwd);
      return;
    }
    const r = runGit(["merge", "--ff-only", sha], { cwd: state.worktree });
    if (r.code !== 0) {
      throw new StepFailed("pin", `pushed the pin to ${cfg.remote}/${branch}, but ${branch} in ${state.worktree} could not move to it: ${r.stderr || r.stdout}`, `run git merge --ff-only ${cfg.remote}/${branch} in ${state.worktree}, then ${again}`);
    }
  }

  function pinValue(target, lt) {
    if (lt === target) return lt;
    const known = hasCommit(I.docs, lt);
    if (known && isAncestor(I.docs, target, lt)) return lt;
    if (known && isAncestor(I.docs, lt, target)) return target;
    throw new StepFailed(
      "pin", `${I.base} points ${cfg.path} at ${short(lt)}, which has diverged from docs ${short(target)} on ${cfg.remote}/${cfg.mainBranch}; neither contains the other`,
      `point ${cfg.path} on ${cfg.baseBranch} at a commit of ${cfg.mainBranch} (a pull request in the code repo), then ${again}`,
    );
  }

  function refuseUnpinnableDocs(v) {
    fetchCode(I);
    fetchDocs(I);
    const lt = git("pin", ["rev-parse", `${I.base}:${cfg.path}`], I.int);
    const main = git("pin", ["rev-parse", I.docsMain], I.docs);
    if (hasCommit(I.docs, lt) && isAncestor(I.docs, lt, main)) return;
    const keptHead = cfg.landing.mergeMethod === "merge" && v.headOid && hasCommit(I.docs, v.headOid);
    if (keptHead && hasCommit(I.docs, lt) && isAncestor(I.docs, lt, v.headOid)) return;
    throw new StepFailed(
      "pin", `${I.base} points ${cfg.path} at ${short(lt)}, which has diverged from ${cfg.remote}/${cfg.mainBranch} of the docs repo; merging docs PR #${v.number} would leave nothing code PR #${state.code_pr.number} could pin`,
      `point ${cfg.path} on ${cfg.baseBranch} at a commit of ${cfg.mainBranch} (a pull request in the code repo), then ${again}`,
    );
  }

  function holdCode(codeNumber, message) {
    const v = view(codeNumber, codeCwd);
    if (v.state === "OPEN" && v.autoMerge) {
      const off = prDisableAuto(codeNumber, { cwd: codeCwd, exec });
      message += off.ok ? `\nturned off auto-merge on code PR #${codeNumber}` : `\ncould not turn off auto-merge on code PR #${codeNumber} (${off.reason}): turn it off on GitHub`;
    }
    throw new Refusal(message);
  }

  function refuseForeignHead(codeNumber, tip) {
    const remoteRef = `refs/remotes/${cfg.remote}/${branch}`;
    const remote = runGit(["rev-parse", "--verify", "-q", remoteRef], { cwd: codeCwd });
    const head = remote.code === 0 ? remote.stdout : view(codeNumber, codeCwd).headOid;
    if (!head || head === tip) return;
    if (remote.code !== 0) holdCode(codeNumber, `code PR #${codeNumber} is at ${short(head)}, but ${branch} is at ${short(tip)}; make them the same, then ${again}`);
    const lacks = runGit(["rev-list", "--oneline", remoteRef, "--not", tip], { cwd: codeCwd }).stdout;
    const indent = (out) => out.split("\n").map((l) => `  ${l}`).join("\n");
    if (lacks) holdCode(codeNumber, `the remote branch has commits your local branch lacks; update it first (${cfg.remote}/${branch} in the code repo), then ${again}:\n${indent(lacks)}`);
    const extra = runGit(["rev-list", "--oneline", tip, "--not", remoteRef], { cwd: codeCwd }).stdout;
    holdCode(codeNumber, `${branch} has commits code PR #${codeNumber} does not carry; push them so they are reviewed there, or drop them, then ${again}:\n${indent(extra)}`);
  }

  function ensurePin(target, codeNumber = state.code_pr?.number) {
    fetchCode(I);
    fetchDocs(I);
    const link = (rev) => git("pin", ["rev-parse", `${rev}:${cfg.path}`], I.int);
    const lt = link(I.base);
    const want = pinValue(target, lt);
    const tip = git("pin", ["rev-parse", `refs/heads/${branch}`], codeCwd);
    refuseForeignHead(codeNumber, tip);
    const lf = link(git("pin", ["merge-base", I.base, tip], I.int));
    const lb = link(tip);
    const merged = lb === lf ? lt : lt === lf || lb === lt ? lb : null;
    if (merged === want) return { sha: tip, pushed: false };
    git("pin", ["checkout", "--no-recurse-submodules", "--detach", "--force", tip], I.int);
    if (lt !== lf && want !== lt) {
      const r = runGit(["merge", "--no-ff", "--no-commit", I.base], { cwd: I.int });
      const midMerge = runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: I.int }).code === 0;
      if (r.code !== 0 && (!midMerge || runGit(["diff", "--name-only", "--diff-filter=U"], { cwd: I.int }).stdout.split("\n").some((f) => f && f !== cfg.path))) {
        runGit(["merge", "--abort"], { cwd: I.int });
        throw new StepFailed("pin", `merging ${I.base} into ${branch} for the docs pin conflicts: ${r.stdout || r.stderr}`, `merge ${I.base} into ${branch} in ${state.worktree} and resolve the conflict, then ${again}`);
      }
      git("pin", ["update-index", "--cacheinfo", `160000,${lt},${cfg.path}`], I.int);
      git("pin", ["commit", "--no-edit", "-m", `Merge ${I.base} into ${branch}`], I.int);
      step(`merged ${I.base} into ${branch}: the base moved ${cfg.path} since ${branch} forked`);
    }
    git("pin", ["update-index", "--cacheinfo", `160000,${want},${cfg.path}`], I.int);
    git("pin", ["commit", "-m", pinMessageOf(want)], I.int);
    const sha = git("pin", ["rev-parse", "HEAD"], I.int);
    const now = view(codeNumber, codeCwd);
    if (now.state !== "OPEN" || now.headOid !== tip) {
      resetCode(I);
      step(`code PR #${codeNumber} changed while the pin was built (${now.state}, head ${short(now.headOid)}); nothing pushed, ${again} to retry`);
      report.waiting = { kind: "code", ...prOf(now) };
      return null;
    }
    save({ pin_pushed: { sha, from: tip } });
    fence("pin-push");
    git("pin-push", ["push", "--no-recurse-submodules", cfg.remote, `${sha}:refs/heads/${branch}`], codeCwd);
    moveLocalBranch(sha, tip);
    resetCode(I);
    step(`pushed ${pinMessageOf(want)} onto ${branch} (code PR #${codeNumber})`);
    return { sha, pushed: true };
  }

  function pinStage(target) {
    save({ pin_target: target });
    const v = codeView();
    if (v.state === "MERGED") {
      persist("docs-first:code-merging");
      return true;
    }
    const pin = ensurePin(target);
    if (pin === null) return false;
    persist(pin.pushed ? "docs-first:pin-pushed" : "docs-first:code-merging");
    return true;
  }

  function openDocsFirst() {
    const code = findCodePr();
    if (code.state !== "MERGED") {
      pushCodeBranch();
      if (code.autoMerge) report.warnings.push(`code PR #${code.number} already has auto-merge on; it may merge before the docs pin`);
    }
    const docsPr = openDocs(code);
    const extra = { landing_mode: "pr-docs-first", code_pr: prOf(code), docs_pr: docsPr };
    if (docsPr) {
      persist("docs-first:docs-merging", extra);
      step(`docs PR #${docsPr.number} merges first; then code PR #${code.number} carries the docs pin`);
      return;
    }
    fetchDocs(I);
    const target = git("pin", ["rev-parse", I.docsMain], I.docs);
    const pin = code.state === "MERGED" ? null : ensurePin(target, code.number);
    persist(pin?.pushed ? "docs-first:pin-pushed" : "docs-first:code-merging", { ...extra, pin_target: target });
  }

  function advanceDocsFirst() {
    const n = state.docs_pr.number;
    const label = `docs PR #${n}`;
    const v = view(n, I.docs);
    if (v.state === "OPEN") {
      try {
        if (codeView().state === "OPEN") refuseUnpinnableDocs(v);
      } catch (e) {
        if (e instanceof StepFailed && v.autoMerge) {
          const off = prDisableAuto(n, { cwd: I.docs, exec });
          if (off.ok) e.message += `; turned off auto-merge on ${label}`;
          else e.message += `; could not turn off auto-merge on ${label} (${off.reason}): turn it off on GitHub`;
        }
        throw e;
      }
      return requestMerge(v, I.docs, { kind: "docs", label });
    }
    if (v.state === "CLOSED") return replaceClosedDocs(label);
    if (v.state !== "MERGED") throw new StepFailed("docs-pr", `cannot read the state of ${label}`);
    fetchDocs(I);
    const docsMerge = v.mergeCommit ?? git("docs-pr", ["rev-parse", I.docsMain], I.docs);
    save({ docs_merge_commit: docsMerge, docs_merged_head: v.headOid });
    step(`${label} is merged into ${cfg.mainBranch} (${short(docsMerge)})`);
    return docsLanded(docsMerge);
  }

  function advanceCodeDocsFirst() {
    let v = codeView();
    const label = `code PR #${state.code_pr.number}`;
    if (v.state === "OPEN") {
      const pin = ensurePin(state.pin_target);
      if (pin === null) return false;
      if (pin.pushed) {
        v = codeView();
        if (v.state !== "OPEN") return true;
      }
      if (v.headOid !== pin.sha) {
        step(`waiting for GitHub to show ${short(pin.sha)} as the head of ${label} (it shows ${short(v.headOid)})`);
        report.waiting = { kind: "code", ...prOf(v) };
        return false;
      }
      return requestMerge(v, codeCwd, { kind: "code", label, matchHead: pin.sha });
    }
    const local = runGit(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: codeCwd });
    const tip = local.code === 0 ? local.stdout : null;
    if (tip && v.headOid && !headCarries(codeCwd, cfg.remote, v.headOid, tip)) {
      const pin = state.pin_pushed;
      if (pin?.sha !== tip || !headCarries(codeCwd, cfg.remote, v.headOid, pin.from)) {
        throw new StepFailed("code-pr", `${label} merged ${short(v.headOid)}, but ${branch} is at ${short(tip)}: commits after the merge are not on ${cfg.baseBranch}`, `move those commits to a new branch and pull request, or reset ${branch} to ${short(v.headOid)}, then ${again}`);
      }
      rewindLocalBranch(pin.from, tip);
      report.warnings.push(`${label} merged ${short(v.headOid)} while land pushed the docs pin ${short(tip)}; the pin is not on ${cfg.baseBranch}, and ${branch} is back at ${short(pin.from)}`);
    }
    fetchCode(I);
    save({ code_merge_commit: v.mergeCommit, code_merged_head: v.headOid });
    step(`${label} is merged into ${cfg.baseBranch} (${short(v.mergeCommit)})`);
    if (state.docs_pr && state.pin_target && !covered(state.pin_target)) {
      const at = git("pin", ["rev-parse", `${I.base}:${cfg.path}`], I.int);
      report.warnings.push(hasCommit(I.docs, at) && isAncestor(I.docs, at, I.docsMain)
        ? `${label} merged before the docs pin: ${I.base} points ${cfg.path} at ${short(at)}, which does not include docs ${short(state.pin_target)}; the next pr-docs-first land pins a later docs commit, or bump it by hand`
        : `${label} merged before the docs pin and left ${I.base} pointing ${cfg.path} at ${short(at)}, which is not on ${I.docsMain} of the docs repo; point it at a ${cfg.mainBranch} commit by hand (a pull request in the code repo): later pr-docs-first lands refuse until then`);
    }
    persist("landed");
    return true;
  }

  try {
    prepareIntegration(I);
    step(`integration worktree ${I.int} at ${I.base}`);
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const at = resumeAt();
      delete report.waiting;
      if (at === "landed") return state;
      if (at === "awaiting-decision") {
        if (docsFirst) openDocsFirst();
        else openCode();
        continue;
      }
      if (state.stage === "failed") persist(at);
      const advanced = at === "pr:code-merging" ? advanceCode()
        : at === "pr:docs-merging" ? advanceDocs()
        : at === "pr:bump-merging" ? advanceBump()
        : at === "docs-first:docs-merging" ? advanceDocsFirst()
        : at === "docs-first:pin-pushed" ? (persist("docs-first:code-merging"), true)
        : at === "docs-first:code-merging" ? advanceCodeDocsFirst()
        : (() => { throw new Refusal(`cannot land ${branch} in pr mode from stage ${at}`); })();
      if (!advanced) return state;
    }
    throw new StepFailed("pr-landing", `no progress after ${MAX_PASSES} passes`);
  } catch (e) {
    if (e instanceof GhFailed) throw new StepFailed(`gh-${e.op}`, e.message, `check gh (installed, gh auth status, network), then ${again}`);
    throw e;
  } finally {
    report.stage = state.stage;
  }
}
