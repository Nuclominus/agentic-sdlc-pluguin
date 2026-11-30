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
  assert.equal(fx.git(join(fx.clone, ".worktrees", "_integration", DOCS), "rev-parse", "HEAD"), st.docs_commit);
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
