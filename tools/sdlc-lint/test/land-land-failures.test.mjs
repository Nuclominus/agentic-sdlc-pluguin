import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landHarness, DOCS, CLI } from "./helpers/land-harness.mjs";
import { landBranch } from "../../../plugins/sdlc/tools/land/land.mjs";
import { readState, writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";
import { acquireLock, LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";

const {
  fx, common, wtOf, codeR, docsR, commitFile, setup, prepared, otherClone, pushUnrelated,
  land, cleanup, abandon, mark, remoteRefs, path, isAncestor, docsMergeCount,
} = landHarness();

test("a docs conflict before any landing stage keeps the stage and both remotes", async () => {
  const p = await prepared("dc");
  commitFile(p.docs, "README.md", "branch side\n", "docs: branch readme");
  const seed = join(fx.root, "seed-docs");
  commitFile(seed, "README.md", "main side\n", "docs: main readme");
  fx.git(seed, "push", "origin", "main");
  const before = remoteRefs();
  const r = await land(["dc"]);
  assert.equal(r.code, 1);
  const st = readState(common(), "dc");
  assert.equal(st.stage, "awaiting-decision");
  assert.equal(st.last_error.step, "docs-merge");
  assert.match(st.last_error.next_action, /land dc/);
  assert.deepEqual(remoteRefs(), before);
  assert.equal(existsSync(join(common(), LOCK_NAME)), false);
});

test("a code conflict after the docs merge fails at landing:docs-merged-local, remotes untouched", async () => {
  const p = await prepared("cc");
  commitFile(p.wt, "app.txt", "branch side\n", "feat: app");
  const dir = otherClone();
  commitFile(dir, "app.txt", "remote side\n", "chore: app");
  fx.git(dir, "push", "origin", "HEAD:main");
  const before = remoteRefs();
  const r = await land(["cc"]);
  assert.equal(r.code, 1);
  const st = readState(common(), "cc");
  assert.equal(st.stage, "failed");
  assert.equal(st.failed_at, "landing:docs-merged-local");
  assert.equal(st.last_error.step, "code-merge");
  assert.deepEqual(remoteRefs(), before);
});

test("lock busy exits 3 with the holder and changes nothing", async () => {
  await prepared("lb");
  const held = acquireLock(common(), { branch: "other" });
  try {
    const r = await land(["lb"]);
    assert.equal(r.code, 3);
    assert.equal(r.result.holder.branch, "other");
    assert.equal(readState(common(), "lb").stage, "awaiting-decision");
  } finally {
    held.release();
  }
});

test("an unsealed run refuses, a sealed one does not", async () => {
  const p = await prepared("us");
  mkdirSync(join(p.wt, "docs", "plans", "r1", ".checkpoint"), { recursive: true });
  const r = await land(["us"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /r1/);
  assert.equal(readState(common(), "us").stage, "awaiting-decision");
  writeFileSync(join(p.wt, "docs", "plans", "r1", ".checkpoint", "_sealed"), "");
  const r2 = await land(["us"]);
  assert.equal(r2.code, 0, r2.text);
});

test("uncommitted code changes in the task worktree refuse", async () => {
  const p = await prepared("uc");
  writeFileSync(join(p.wt, "app.txt"), "edited\n");
  const before = remoteRefs();
  const r = await land(["uc"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /app\.txt/);
  assert.equal(readState(common(), "uc").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("uncommitted docs work refuses the land and leaves everything in place", async () => {
  const p = await prepared("dw");
  writeFileSync(join(p.docs, "feature.md"), "edited, uncommitted\n");
  writeFileSync(join(p.docs, "loose.md"), "untracked docs work\n");
  const before = remoteRefs();
  const r = await land(["dw"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /feature\.md/);
  assert.match(r.result.error, /loose\.md/);
  assert.match(r.result.error, /commit/i);
  assert.doesNotMatch(r.result.error, /--discard-docs/);
  assert.equal(existsSync(join(p.docs, "loose.md")), true);
  assert.equal(readState(common(), "dw").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("a detached docs HEAD commit refuses the land and leaves everything in place", async () => {
  const p = await prepared("dd");
  fx.git(p.docs, "switch", "--detach");
  const lost = commitFile(p.docs, "detached.md", "x\n", "docs: detached");
  const before = remoteRefs();
  const r = await land(["dd"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /detached/);
  assert.match(r.result.error, new RegExp(lost.slice(0, 7)));
  assert.doesNotMatch(r.result.error, /--discard-docs/);
  assert.equal(existsSync(p.wt), true);
  assert.equal(fx.git(p.docs, "rev-parse", "HEAD"), lost);
  assert.equal(readState(common(), "dd").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("the lock lost before the docs push stops before pushing anything", async () => {
  await prepared("fn");
  const before = remoteRefs();
  const intruder = JSON.stringify({ pid: 1, host: "elsewhere", branch: "intruder", started_at: "x" });
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "fn" }, {
      beforeDocsPush: () => writeFileSync(join(common(), LOCK_NAME), intruder),
    }),
    /merge lock lost before push/,
  );
  assert.deepEqual(remoteRefs(), before);
  const st = readState(common(), "fn");
  assert.equal(st.stage, "failed");
  assert.equal(st.failed_at, "landing:gitlink-bumped");
  assert.equal(st.reason, "merge lock lost before push");
  assert.equal(st.next_action, "land fn");
  assert.equal(fx.git(join(fx.clone, ".worktrees", "_integration", DOCS), "log", "-1", "--format=%s"), "Merge docs branch 'fn'");
  assert.equal(st.docs_commit, undefined);
  assert.equal(readFileSync(join(common(), LOCK_NAME), "utf8"), intruder);
  rmSync(join(common(), LOCK_NAME));
  const r = await land(["fn"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsMergeCount("fn"), 1);
});

test("the lock lost before the code push stops the code push", async () => {
  await prepared("fc");
  const intruder = JSON.stringify({ pid: 1, host: "elsewhere", branch: "intruder", started_at: "x" });
  const codeBefore = codeR("rev-parse", "main");
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "fc" }, {
      beforeCodePush: () => writeFileSync(join(common(), LOCK_NAME), intruder),
    }),
    /merge lock lost before push/,
  );
  assert.equal(codeR("rev-parse", "main"), codeBefore);
  assert.equal(readState(common(), "fc").failed_at, "docs-pushed");
});

test("stages that cannot land are refused", async () => {
  assert.equal((await setup(["st"])).code, 0);
  const r = await land(["st"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /stage setup/);
  const none = await land(["nope"]);
  assert.equal(none.code, 1);
  assert.match(none.result.error, /no state for nope/);
});

test("a detached code commit in the task worktree refuses the land", async () => {
  const p = await prepared("dx");
  fx.git(p.wt, "switch", "--detach");
  const lost = commitFile(p.wt, "detached.txt", "x\n", "feat: detached");
  const before = remoteRefs();
  const r = await land(["dx"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /detached/);
  assert.match(r.result.error, new RegExp(lost));
  assert.equal(readState(common(), "dx").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("untracked run records in a worktree that does not ignore docs/plans point at D31, not at committing", async () => {
  const p = await prepared("pi");
  writeFileSync(join(p.wt, ".gitignore"), ".worktrees/\n");
  mkdirSync(join(p.wt, "docs", "plans", "r1"), { recursive: true });
  writeFileSync(join(p.wt, "docs", "plans", "r1", "01-analysis.md"), "facts\n");
  const r = await land(["pi"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /ignore docs\/plans \(D31\)/);
});

async function codeConflict(b) {
  const p = await prepared(b);
  commitFile(p.wt, "app.txt", "branch side\n", "feat: app");
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  commitFile(dir, "app.txt", `remote side ${b}\n`, "chore: app");
  fx.git(dir, "push", "origin", "HEAD:main");
  assert.equal((await land([b])).code, 1);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "landing:docs-merged-local");
  return { p, st };
}

const integDocs = () => join(fx.clone, ".worktrees", "_integration", DOCS);
const hasLandRef = (b) => spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/sdlc/land/${stateKey(b)}`], { cwd: integDocs() }).status === 0;

test("abandon after a local land failure with the worktree gone pushes the docs held only by the land ref", async () => {
  const { p } = await codeConflict("lr");
  fx.git(fx.clone, "worktree", "remove", "--force", p.wt);
  assert.equal(hasLandRef("lr"), true);
  const r = await abandon(["lr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("rev-parse", "lr"), p.docsTip);
  const st = readState(common(), "lr");
  assert.equal(st.stage, "abandoned");
  assert.equal(st.docs_branch_pushed, true);
  assert.equal(hasLandRef("lr"), false);
});

test("abandon refuses when the land ref cannot be pushed, unless --discard-docs", async () => {
  const { p } = await codeConflict("lf");
  fx.git(fx.clone, "worktree", "remove", "--force", p.wt);
  fx.git(integDocs(), "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r = await abandon(["lf"]);
  assert.equal(r.code, 1, r.text);
  assert.equal(readState(common(), "lf").stage, "failed");
  assert.equal(hasLandRef("lf"), true);
  const r2 = await abandon(["lf", "--discard-docs"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(readState(common(), "lf").stage, "abandoned");
});

test("a local land failure before any docs push clears docs_commit, so mark in-progress needs no docs remote", async () => {
  const { p, st } = await codeConflict("lc");
  assert.equal(st.docs_commit, undefined);
  fx.git(p.docs, "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r = await mark(["lc", "in-progress"]);
  assert.equal(r.code, 0, r.text);
});

test("a remote code branch with commits the local branch lacks refuses the land", async () => {
  const p = await prepared("rc");
  fx.git(p.wt, "push", "origin", "rc");
  const dir = otherClone();
  fx.git(dir, "fetch", "origin");
  fx.git(dir, "switch", "-c", "rc", "origin/rc");
  commitFile(dir, "suggestion.txt", "s\n", "fix: review suggestion");
  fx.git(dir, "push", "origin", "rc");
  const before = remoteRefs();
  const r = await land(["rc"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /the remote branch has commits your local branch lacks; update it first/);
  assert.equal(readState(common(), "rc").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("a pushed docs branch with remote-only commits refuses the land", async () => {
  const p = await prepared("rd");
  fx.git(p.docs, "push", "origin", "rd");
  writeState(common(), "rd", { ...readState(common(), "rd"), docs_branch_pushed: true });
  const docsClone = join(fx.root, "docs-sugg");
  fx.git(fx.root, "clone", fx.docsRemote, docsClone);
  fx.git(docsClone, "switch", "-c", "rd", "origin/rd");
  commitFile(docsClone, "suggestion.md", "s\n", "docs: review suggestion");
  fx.git(docsClone, "push", "origin", "rd");
  const before = remoteRefs();
  const r = await land(["rd"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /the remote branch has commits your local branch lacks; update it first/);
  assert.equal(readState(common(), "rd").stage, "awaiting-decision");
  assert.deepEqual(remoteRefs(), before);
});

test("another branch waiting at docs-pushed blocks the land", async () => {
  await prepared("aa");
  await prepared("bb");
  for (const s of [{ stage: "docs-pushed" }, { stage: "failed", failed_at: "docs-pushed", reason: "x", next_action: "y" }]) {
    writeState(common(), "aa", { ...readState(common(), "aa"), ...s, docs_commit: "0".repeat(40) });
    const r = await land(["bb"]);
    assert.equal(r.code, 1);
    assert.match(r.result.error, /finish `land aa` first/);
    assert.match(r.result.error, /if that branch cannot land, resolve its cause \(update it from base or remote, retry the push\); as a last resort a human may edit its state file/);
    assert.equal(readState(common(), "bb").stage, "awaiting-decision");
  }
});

test("another branch whose docs reached main before its stage did blocks the land", async () => {
  await prepared("aa");
  const intruder = JSON.stringify({ pid: 1, host: "elsewhere", branch: "intruder", started_at: "x" });
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "aa" }, { beforeCodePush: () => writeFileSync(join(common(), LOCK_NAME), intruder) }),
    /merge lock lost before push/,
  );
  rmSync(join(common(), LOCK_NAME));
  const pushed = readState(common(), "aa");
  assert.equal(pushed.failed_at, "docs-pushed");
  assert.equal((await setup(["bb"])).code, 0);
  commitFile(wtOf("bb"), "bb.txt", "bb\n", "feat: bb");
  commitFile(join(wtOf("bb"), DOCS), "bb.md", "bb\n", "docs: bb");
  writeState(common(), "bb", { ...readState(common(), "bb"), stage: "awaiting-decision" });
  const crashed = { ...pushed, stage: "landing:gitlink-bumped", failed_at: undefined, reason: undefined, next_action: undefined };
  const parked = { ...pushed, stage: "failed", failed_at: "landing:gitlink-bumped" };
  for (const prepare of [() => writeState(common(), "aa", crashed), async () => {
    writeState(common(), "aa", parked);
    assert.equal((await mark(["aa", "awaiting-decision"])).code, 0);
  }]) {
    await prepare();
    const before = remoteRefs();
    const r = await land(["bb"]);
    assert.equal(r.code, 1, r.text);
    assert.match(r.result.error, /finish `land aa` first/);
    assert.deepEqual(remoteRefs(), before);
    assert.equal(readState(common(), "bb").stage, "awaiting-decision");
  }
  assert.equal((await land(["aa"])).code, 0);
  assert.equal((await land(["bb"])).code, 0);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("an _integration directory that is not this repository's detached worktree is refused and left untouched", async () => {
  await prepared("ig");
  const int = join(fx.clone, ".worktrees", "_integration");
  fx.git(fx.root, "clone", fx.codeRemote, int);
  writeFileSync(join(int, "precious.txt"), "keep\n");
  const r = await land(["ig"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /_integration/);
  assert.equal(existsSync(join(int, "precious.txt")), true);
  assert.equal(readState(common(), "ig").stage, "awaiting-decision");
});
