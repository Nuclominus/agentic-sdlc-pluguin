import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landHarness, DOCS } from "./helpers/land-harness.mjs";
import { fakeGh, protectMain } from "./helpers/fake-gh.mjs";
import { run as landRun } from "../../../plugins/sdlc/tools/land/land.mjs";
import { run as retireRun } from "../../../plugins/sdlc/tools/land/retire.mjs";
import { readState } from "../../../plugins/sdlc/tools/land/state.mjs";
import { LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";
import { bumpBranchOf } from "../../../plugins/sdlc/tools/land/land-pr.mjs";

const { fx, common, codeR, docsR, commitFile, prepared, otherClone, path, isAncestor } = landHarness();

let gh;

function prMode(extra = "") {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\nlanding:\n  mode: pr\n${extra}`);
}

beforeEach(() => {
  gh = fakeGh();
  protectMain(fx.codeRemote);
  protectMain(fx.docsRemote);
  prMode();
});

const land = (args) => landRun(args, { cwd: fx.clone, json: false, verb: "land", exec: gh.exec });
const abandon = (args) => retireRun(args, { cwd: fx.clone, json: false, verb: "abandon", exec: gh.exec });
const codePr = (b) => gh.open({ repo: fx.codeRemote, head: b, title: `feat: ${b}` });
const stage = (b) => readState(common(), b).stage;

test("happy path: code PR, then docs PR, then bump PR, each by auto-merge; nothing pushed to either main", async () => {
  const b = "feat/login";
  const p = await prepared(b);
  const code = codePr(b);

  let r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "pr:code-merging");
  assert.equal(r.result.waiting.number, code.number);
  assert.equal(code.auto, true);
  const [docs] = gh.prs.filter((x) => x.repo === fx.docsRemote);
  assert.ok(docs, "docs PR opened up front");
  assert.equal(docs.auto, false, "docs PR waits for the code PR");
  assert.equal(docsR("rev-parse", `refs/heads/${b}`), p.docsTip);
  assert.equal(existsSync(join(common(), LOCK_NAME)), false, "lock released while waiting");

  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "pr:code-merging", "still open: no stage change");

  gh.complete(code.number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "pr:docs-merging");
  assert.equal(docs.auto, true);

  gh.complete(docs.number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "pr:bump-merging");
  const [bumpPr] = gh.byHead(bumpBranchOf(b));
  assert.equal(bumpPr.auto, true);

  gh.complete(bumpPr.number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.ok(isAncestor(fx.docsRemote, p.docsTip, "main"));
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.equal(existsSync(p.wt), false);
  assert.deepEqual(path(b), ["pr:code-merging", "pr:docs-merging", "pr:bump-merging", "landed", "cleaned"]);
  const st = readState(common(), b);
  assert.equal(st.code_pr.number, code.number);
  assert.equal(st.docs_pr.number, docs.number);
  assert.equal(st.bump_pr.number, bumpPr.number);
});

test("auto-merge disallowed: land merges each PR directly and finishes in one call", async () => {
  gh.policy.autoAllowed = false;
  const b = "direct";
  const p = await prepared(b);
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
});

test("no docs change: the code PR lands alone, no docs or bump PR", async () => {
  gh.policy.autoAllowed = false;
  const b = "nodocs";
  await prepared(b, { docs: false });
  codePr(b);
  const gitlink = codeR("rev-parse", `main:${DOCS}`);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(gh.prs.length, 1);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), gitlink);
  assert.deepEqual(path(b), ["pr:code-merging", "landed", "cleaned"]);
});

test("squash-merged code and docs PRs land and clean up", async () => {
  prMode("  merge_method: squash\n");
  gh.policy.autoAllowed = false;
  const b = "squashy";
  const p = await prepared(b);
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned", JSON.stringify(r.result.warnings));
  assert.equal(isAncestor(fx.codeRemote, p.codeTip, "main"), false);
  assert.equal(codeR("show", "main:feature.txt"), b);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a refused merge fails at pr:code-merging and resumes once the PR can merge", async () => {
  gh.policy.autoAllowed = false;
  gh.policy.directAllowed = false;
  const b = "guarded";
  await prepared(b);
  codePr(b);
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.stage, "failed");
  assert.equal(st.failed_at, "pr:code-merging");
  assert.match(st.next_action, /approved with green checks/);
  gh.policy.directAllowed = true;
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
});

test("no pull request for the branch: refused, stage unchanged", async () => {
  const b = "nopr";
  await prepared(b);
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /no pull request for nopr/);
  assert.equal(stage(b), "awaiting-decision");
});

test("a code PR closed without merging fails with a reopen-or-abandon next step", async () => {
  const b = "closed";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  code.state = "CLOSED";
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "pr:code-merging");
  assert.match(st.next_action, /abandon closed/);
});

test("a bump already on the base branch skips the bump PR", async () => {
  const b = "covered";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  await land([b]);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  gh.complete(docs.number);
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  fx.git(dir, "update-index", "--cacheinfo", `160000,${docsR("rev-parse", "main")},${DOCS}`);
  fx.git(dir, "commit", "-m", "chore: someone else's bump");
  const pushed = spawnPush(dir);
  assert.equal(pushed, 0);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(gh.byHead(bumpBranchOf(b)).length, 0);
});

test("a gitlink change on the branch is reset before the code PR merges", async () => {
  gh.policy.autoAllowed = false;
  const b = "gl";
  const p = await prepared(b);
  fx.git(p.wt, "update-index", "--cacheinfo", `160000,${p.docsTip},${DOCS}`);
  fx.git(p.wt, "commit", "-m", "chore: move the pointer");
  const baseLink = codeR("rev-parse", `main:${DOCS}`);
  codePr(b);
  const r = await land([b, "--keep"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "landed");
  assert.equal(fx.git(p.wt, "rev-parse", `HEAD:${DOCS}`), baseLink);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("--docs-only is refused in pr mode", async () => {
  const b = "flag";
  await prepared(b);
  codePr(b);
  const r = await land([b, "--docs-only"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /--docs-only belongs to the local landing mode/);
});

function spawnPush(dir) {
  return spawnSync("git", ["push", "origin", "HEAD:main"], { cwd: dir, env: { ...process.env, FAKE_GH_MERGE: "1" } }).status;
}


function bumpBase(to) {
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  fx.git(dir, "update-index", "--cacheinfo", `160000,${to},${DOCS}`);
  fx.git(dir, "commit", "-m", "chore: another branch's bump");
  assert.equal(spawnPush(dir), 0);
}

test("the protected-main hook really rejects a direct push", () => {
  const dir = otherClone();
  fx.git(dir, "commit", "--allow-empty", "-m", "direct");
  const r = spawnSync("git", ["push", "origin", "HEAD:main"], { cwd: dir, env: process.env, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /main is protected/);
});

test("commits added after the code PR merged stop the land instead of being dropped", async () => {
  prMode("  merge_method: squash\n");
  const b = "late";
  const p = await prepared(b, { docs: false });
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  gh.complete(code.number);
  fx.git(p.wt, "commit", "--allow-empty", "-m", "feat: after the merge");
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "pr:code-merging");
  assert.match(st.reason, /commits after the merge/);
  assert.equal(existsSync(p.wt), true);
});

test("an already merged PR whose head is not the branch tip is refused", async () => {
  const b = "reused";
  await prepared(b);
  const old = codePr(b);
  old.state = "MERGED";
  old.headOid = "0".repeat(40);
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /already merged at 000000000000/);
  assert.equal(stage(b), "awaiting-decision");
});

test("the undone gitlink move keeps the code PR mergeable after another bump on base", async () => {
  const b = "gl2";
  const p = await prepared(b);
  const forkLink = codeR("rev-parse", `main:${DOCS}`);
  fx.git(p.wt, "update-index", "--cacheinfo", `160000,${p.docsTip},${DOCS}`);
  fx.git(p.wt, "commit", "-m", "chore: move the pointer");
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  assert.equal(fx.git(p.wt, "rev-parse", `HEAD:${DOCS}`), forkLink);
  fx.git(p.docs, "push", "origin", `${p.docsTip}:refs/heads/elsewhere`);
  bumpBase(p.docsTip);
  gh.complete(code.number);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), p.docsTip);
});

test("abandon at pr:code-merging turns off auto-merge and closes the docs PR", async () => {
  const b = "drop";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(code.auto, false);
  assert.equal(code.state, "OPEN");
  assert.equal(docs.state, "CLOSED");
  assert.equal(stage(b), "abandoned");
});

test("abandon is refused once the code PR merged", async () => {
  const b = "toolate";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  gh.complete(code.number);
  const r = await abandon([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /already merged/);
  assert.equal(stage(b), "pr:code-merging");
});

test("a PR head updated on GitHub past the local tip still lands", async () => {
  const b = "updated";
  const p = await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  const dir = otherClone();
  fx.git(dir, "fetch", "origin");
  fx.git(dir, "checkout", "-q", "-B", b, `origin/${b}`);
  fx.git(dir, "commit", "--allow-empty", "-m", "Apply suggestion from review");
  fx.git(dir, "push", "origin", `HEAD:refs/heads/${b}`);
  gh.complete(code.number);
  assert.notEqual(code.headOid, p.codeTip);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "pr:docs-merging");
});

test("a refused abandon leaves the PRs as they were", async () => {
  const b = "keepprs";
  const p = await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  writeFileSync(join(p.wt, "dirty.txt"), "wip\n");
  const r = await abandon([b]);
  assert.equal(r.code, 1, r.text);
  assert.equal(code.auto, true);
  assert.equal(docs.state, "OPEN");
  assert.equal(stage(b), "pr:code-merging");
});

test("a squash-only repository lands all three PRs, the bump included", async () => {
  prMode("  merge_method: squash\n");
  gh.policy.methods = ["squash"];
  gh.policy.autoAllowed = false;
  const b = "linear";
  await prepared(b);
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a closed docs PR is replaced by a newer docs PR for the same branch", async () => {
  const b = "redo";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  const old = gh.prs.find((x) => x.repo === fx.docsRemote);
  old.state = "CLOSED";
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(readState(common(), b).next_action, /open a new docs PR/);
  const fresh = gh.open({ repo: fx.docsRemote, head: b });
  gh.policy.autoAllowed = false;
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), b).docs_pr.number, fresh.number);
  assert.equal(r.result.stage, "cleaned");
});

test("a fork PR with the same branch name is never adopted or merged", async () => {
  gh.policy.autoAllowed = false;
  const b = "forked";
  await prepared(b);
  const fork = codePr(b);
  fork.cross = true;
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /no pull request for forked/);
  const own = codePr(b);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), b).code_pr.number, own.number);
  assert.equal(fork.state, "OPEN");
  assert.equal(fork.auto, false);
});

test("a replacement docs PR after a new docs commit is followed", async () => {
  const b = "reworked";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  gh.prs.find((x) => x.repo === fx.docsRemote).state = "CLOSED";
  commitFile(p.docs, "more.md", "more\n", "docs: rework");
  fx.git(p.docs, "push", "origin", `HEAD:refs/heads/${b}`);
  const fresh = gh.open({ repo: fx.docsRemote, head: b });
  gh.policy.autoAllowed = false;
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), b).docs_pr.number, fresh.number);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(docsR("show", "main:more.md"), "more");
});

test("a closed docs PR whose branch already reached docs main still lands", async () => {
  const b = "handmerged";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  gh.prs.find((x) => x.repo === fx.docsRemote).state = "CLOSED";
  const dir = join(fx.root, "docs-hand");
  fx.git(fx.root, "clone", "-q", fx.docsRemote, dir);
  fx.git(dir, "merge", "--no-ff", "-m", "manual docs merge", `origin/${b}`);
  assert.equal(spawnSync("git", ["push", "origin", "HEAD:main"], { cwd: dir, env: { ...process.env, FAKE_GH_MERGE: "1" } }).status, 0);
  gh.policy.autoAllowed = false;
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.ok(isAncestor(fx.docsRemote, p.docsTip, "main"));
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a rewritten docs branch needs --accept-docs-rewrite, then lands", async () => {
  const b = "rewritten";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  gh.prs.find((x) => x.repo === fx.docsRemote).state = "CLOSED";
  fx.git(p.docs, "reset", "--hard", "HEAD^");
  commitFile(p.docs, "other.md", "other\n", "docs: rebased rework");
  fx.git(p.docs, "push", "--force", "origin", `HEAD:refs/heads/${b}`);
  const fresh = gh.open({ repo: fx.docsRemote, head: b });
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(readState(common(), b).next_action, /--accept-docs-rewrite/);
  gh.policy.autoAllowed = false;
  r = await land([b, "--accept-docs-rewrite"]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.result.warnings.join("\n"), /accepted the rewritten docs branch/);
  assert.equal(readState(common(), b).docs_pr.number, fresh.number);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(docsR("show", "main:other.md"), "other");
});

test("--accept-docs-rewrite is refused in local mode", async () => {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
  const b = "localflag";
  await prepared(b);
  const r = await land([b, "--accept-docs-rewrite"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /belongs to the pr landing mode/);
});
