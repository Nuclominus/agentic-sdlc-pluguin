import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landHarness, DOCS } from "./helpers/land-harness.mjs";
import { fakeGh, protectMain } from "./helpers/fake-gh.mjs";
import { run as landRun } from "../../../plugins/sdlc/tools/land/land.mjs";
import { run as retireRun } from "../../../plugins/sdlc/tools/land/retire.mjs";
import { readState, writeState } from "../../../plugins/sdlc/tools/land/state.mjs";
import { LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";
import { bumpBranchOf } from "../../../plugins/sdlc/tools/land/land-pr.mjs";
import { run as statusRun, prNextAction } from "../../../plugins/sdlc/tools/land/status.mjs";
import { run as doctorRun } from "../../../plugins/sdlc/tools/land/doctor.mjs";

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
  assert.match(r.result.error, /belongs to the pr and pr-docs-first landing modes/);
});

const handoff = async (b) => (await statusRun([b, "--handoff"], { cwd: fx.clone, exec: gh.exec })).result.row;
const authed = (cmd, args, opts) => (cmd === "gh" && args[0] === "auth" ? { status: 0, stdout: "", stderr: "Logged in" } : gh.exec(cmd, args, opts));
const doctor = async (exec = authed) => (await doctorRun([], { cwd: fx.clone, exec })).result.findings;

test("status names the PR each pr stage waits on, and /sdlc:land once it merged", async () => {
  const b = "watched";
  await prepared(b);
  const code = codePr(b);
  let row = await handoff(b);
  assert.equal(row.pr_mode, true);
  assert.equal(row.derived, null);
  await land([b]);
  row = await handoff(b);
  assert.equal(row.waiting.kind, "code");
  assert.equal(row.waiting.state, "OPEN");
  assert.equal(row.nextAction, `wait for code PR #${code.number} to merge (auto-merge is on), then /sdlc:land ${b}`);
  const text = (await statusRun([b, "--handoff"], { cwd: fx.clone, exec: gh.exec })).text;
  assert.match(text, /Landing mode: pr/);
  assert.match(text, new RegExp(`Code PR: #${code.number}`));
  assert.match(text, new RegExp(`Waiting on: code PR #${code.number} — OPEN`));

  gh.complete(code.number);
  row = await handoff(b);
  assert.equal(row.nextAction, `/sdlc:land ${b}`);

  await land([b]);
  row = await handoff(b);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  assert.equal(row.stage, "pr:docs-merging");
  assert.equal(row.waiting.kind, "docs");
  assert.equal(row.waiting.number, docs.number);
  assert.match(row.nextAction, new RegExp(`^wait for docs PR #${docs.number} to merge`));
});

test("status in pr mode: a closed code PR points at reopen or abandon, a conflicting one at the conflicts", async () => {
  const b = "closedstatus";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  code.mergeable = "CONFLICTING";
  assert.equal((await handoff(b)).nextAction, `resolve the conflicts in code PR #${code.number}, then /sdlc:land ${b}`);
  code.state = "CLOSED";
  assert.equal((await handoff(b)).nextAction, `reopen code PR #${code.number}, then /sdlc:land ${b}; or /sdlc:land abandon ${b}`);
});

test("status in pr mode never derives pr-merged-externally from a merged code PR", async () => {
  const b = "external";
  await prepared(b);
  const code = codePr(b);
  fx.git(fx.clone, "push", "-q", "origin", `refs/heads/${b}:refs/heads/${b}`);
  gh.exec("gh", ["pr", "merge", String(code.number), "--merge"], { cwd: fx.clone });
  assert.equal(code.state, "MERGED");
  fx.git(fx.clone, "fetch", "-q", "origin");
  const row = await handoff(b);
  assert.equal(row.derived, null);
  assert.equal(row.nextAction, `/sdlc:land ${b}`);
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
  assert.equal((await handoff(b)).derived, "pr-merged-externally", "local mode derives it");
});

test("doctor in pr mode checks gh and reports a closed landing PR", async () => {
  const b = "doctored";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  let f = await doctor();
  assert.equal(f.find((x) => x.id === "gh-auth").level, "ok");
  assert.equal(f.some((x) => x.id === "landing-pr-closed"), false);
  code.state = "CLOSED";
  f = await doctor();
  const closed = f.find((x) => x.id === "landing-pr-closed");
  assert.match(closed.message, new RegExp(`code PR #${code.number} was closed`));
  assert.match(closed.fix, /abandon/);

  f = await doctor(gh.exec);
  assert.equal(f.find((x) => x.id === "gh-auth").level, "error");
  assert.match(f.find((x) => x.id === "gh-auth").message, /not installed/);
  const unauth = (cmd, args, opts) => (args[0] === "auth" ? { status: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." } : gh.exec(cmd, args, opts));
  f = await doctor(unauth);
  assert.match(f.find((x) => x.id === "gh-auth").message, /not authenticated: You are not logged/);
});

test("doctor does not report docs-without-code while the bump PR waits", async () => {
  const b = "bumpwait";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  await land([b]);
  gh.complete(gh.prs.find((x) => x.repo === fx.docsRemote).number);
  await land([b]);
  assert.equal(stage(b), "pr:bump-merging");
  writeState(common(), b, { ...readState(common(), b), docs_commit: docsR("rev-parse", "main") });
  const f = await doctor();
  assert.equal(f.some((x) => x.id === "docs-without-code"), false, JSON.stringify(f));
  assert.equal((await handoff(b)).waiting.kind, "bump");
});

test("doctor in local mode does not call gh", async () => {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
  const f = await doctor(() => assert.fail("gh called"));
  assert.equal(f.some((x) => x.id === "gh-auth"), false);
});

test("status: a conflicting bump PR points at land, which rebuilds it", async () => {
  const b = "bumpconflict";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(code.number);
  await land([b]);
  gh.complete(gh.prs.find((x) => x.repo === fx.docsRemote).number);
  await land([b]);
  const [bumpPr] = gh.byHead(bumpBranchOf(b));
  bumpPr.mergeable = "CONFLICTING";
  assert.equal((await handoff(b)).nextAction, `/sdlc:land ${b}`);
});

test("status finds the docs PR through the integration checkout after the task worktree is gone", async () => {
  const b = "nowt";
  const p = await prepared(b);
  const code = codePr(b);
  const other = gh.open({ repo: fx.codeRemote, head: "decoy", title: "decoy" });
  other.state = "CLOSED";
  await land([b]);
  gh.complete(code.number);
  await land([b]);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  assert.equal(docs.number, other.number + 1);
  rmSync(p.wt, { recursive: true, force: true });
  fx.git(fx.clone, "submodule", "deinit", "-q", "-f", DOCS);
  try {
    assert.equal(existsSync(join(fx.clone, DOCS, ".git")), false, "main submodule not initialised");
    const row = await handoff(b);
    assert.equal(row.waiting.kind, "docs");
    assert.equal(row.waiting.number, docs.number);
    assert.equal(row.waiting.state, "OPEN");
    assert.match(row.nextAction, new RegExp(`^wait for docs PR #${docs.number}`));
    docs.state = "CLOSED";
    assert.equal((await handoff(b)).nextAction, `reopen docs PR #${docs.number} or open a new docs PR for ${b}, then /sdlc:land ${b}`);
    const closed = (await doctor()).find((x) => x.id === "landing-pr-closed");
    assert.match(closed.message, new RegExp(`docs PR #${docs.number}`));
  } finally {
    fx.git(fx.clone, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", DOCS);
  }
});

test("a docs PR merged by hand before the code PR: doctor errors, status notes it, abandon refuses", async () => {
  const b = "earlydocs";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  const docs = gh.prs.find((x) => x.repo === fx.docsRemote);
  gh.exec("gh", ["pr", "merge", String(docs.number), "--merge"], { cwd: join(fx.clone, DOCS) });
  assert.equal(docs.state, "MERGED");
  const f = (await doctor()).find((x) => x.id === "docs-without-code");
  assert.ok(f, "reported");
  assert.match(f.message, new RegExp(`docs PR #${docs.number} was merged before code PR #${code.number}`));
  const row = await handoff(b);
  assert.match(row.note, /merged before the code PR/);
  code.state = "CLOSED";
  code.auto = false;
  assert.match((await handoff(b)).nextAction, /abandon is closed/);
  const r = await abandon([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /already merged into main/);
  assert.match(r.result.error, /a revert on the docs main branch does not/);
  assert.match(r.result.error, /set "stage" to "abandoned" in .*earlydocs\.json/);
  assert.equal(stage(b), "pr:code-merging");
  writeState(common(), b, { ...readState(common(), b), docs_commit: p.docsTip });
  fx.git(join(fx.clone, ".worktrees", "_integration", DOCS), "fetch", "-q", "origin");
  assert.equal((await doctor()).filter((x) => x.id === "docs-without-code").length, 1, "reported once");
});

test("status: gh unavailable points at gh; a failed row follows a PR that merged since", async () => {
  const b = "ghdown";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  const down = (cmd, args, opts) => (cmd === "gh" ? { status: null, error: Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }) } : gh.exec(cmd, args, opts));
  const row = (await statusRun([b, "--handoff"], { cwd: fx.clone, exec: down })).result.row;
  assert.equal(row.waiting.state, "UNKNOWN");
  assert.equal(row.nextAction, `check gh (installed, gh auth status, network), then /sdlc:land ${b}`);

  code.state = "CLOSED";
  assert.equal((await land([b])).code, 1);
  assert.equal(stage(b), "failed");
  assert.match((await handoff(b)).nextAction, /^reopen code PR/);
  code.state = "OPEN";
  code.auto = true;
  gh.complete(code.number);
  assert.equal((await handoff(b)).nextAction, `/sdlc:land ${b}`);
});

test("prNextAction: failing checks, requested changes and review text", () => {
  const s = { branch: "x" };
  const w = { kind: "code", number: 7, state: "OPEN", autoMerge: true, mergeable: "MERGEABLE", checks: { pass: 2, fail: 1, pending: 0 } };
  assert.match(prNextAction(s, w), /^checks are failing on code PR #7; fix the required ones/);
  assert.match(prNextAction(s, { ...w, checks: { pass: 0, fail: 0, pending: 0 }, reviewDecision: "CHANGES_REQUESTED" }), /^address the requested changes on code PR #7/);
  assert.equal(prNextAction(s, { ...w, checks: { pass: 1, fail: 0, pending: 2 }, reviewDecision: "REVIEW_REQUIRED" }), "wait for code PR #7 to merge (auto-merge is on, review required, checks 1✓ 0✗ 2…), then /sdlc:land x");
  assert.equal(prNextAction(s, { ...w, autoMerge: false, checks: null }), "/sdlc:land x");
  const bump = { ...w, kind: "bump", checks: null };
  assert.match(prNextAction(s, bump), /^wait for bump PR #7 to merge/);
  assert.equal(prNextAction(s, { ...bump, mergeable: "CONFLICTING" }), "/sdlc:land x");
  assert.equal(prNextAction(s, { ...bump, mergeable: "UNKNOWN" }), "/sdlc:land x");
  assert.equal(prNextAction(s, { kind: "docs", number: 3, state: "UNKNOWN", reason: "no docs checkout to query gh from" }), "/sdlc:land x");
});

test("local mode: rows carry no pr-mode lines", async () => {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
  const b = "plainlocal";
  await prepared(b);
  const r = await statusRun([b, "--handoff"], { cwd: fx.clone, exec: gh.exec });
  assert.equal(r.result.row.pr_mode, false);
  assert.equal(r.result.row.waiting, null);
  assert.match(r.text, /Landing mode: local \(merge and push here/);
  assert.doesNotMatch(r.text, /Landing mode: pr|Landing pull requests|pr:code-merging|Config warning/);
});

test("landing nested under docs_repo: local mode with a config warning in the handoff", async () => {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n  landing:\n    mode: pr\n`);
  const b = "nestedlanding";
  await prepared(b);
  const r = await statusRun([b, "--handoff"], { cwd: fx.clone, exec: gh.exec });
  assert.equal(r.result.row.pr_mode, false);
  assert.match(r.text, /Landing mode: local/);
  assert.match(r.text, /Config warning: docs_repo\.landing is ignored: landing is a top-level key/);
  assert.match(r.text, /landing mode in effect: local/);
});

test("status keeps a failed row's own next step when the failure came after the merge", async () => {
  gh.policy.autoAllowed = false;
  const b = "aftermerge";
  await prepared(b);
  const code = codePr(b);
  fx.git(fx.clone, "push", "-q", "origin", `refs/heads/${b}:refs/heads/${b}`);
  gh.exec("gh", ["pr", "merge", String(code.number), "--merge"], { cwd: fx.clone });
  await land([b]);
  const st = readState(common(), b);
  writeState(common(), b, { ...st, stage: "failed", failed_at: "pr:code-merging", reason: "code PR merged x, but b is at y", next_action: "move those commits to a new branch", last_error: { step: "code-pr", reason: "code PR merged x, but b is at y", next_action: "move those commits to a new branch", at: new Date().toISOString() }, history: st.history });
  assert.equal((await handoff(b)).nextAction, "move those commits to a new branch");
});

test("review: a code PR merged into another base does not land the branch", async () => {
  const b = "prelsewhere";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "pr:code-merging");
  assert.match(st.reason, new RegExp(`code PR #${code.number} was merged into dev, not main`));
  assert.match(st.next_action, /open a new pull request/);
  const next = codePr(b);
  const again = await land([b]);
  assert.equal(again.code, 0, again.text);
  assert.equal(readState(common(), b).code_pr.number, next.number);
  assert.equal(next.auto, true);
});

test("review: abandon is not refused by a pr-mode code PR merged into another base", async () => {
  const b = "prelsewherequit";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  assert.equal((await land([b])).code, 1);
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "abandoned");
});
