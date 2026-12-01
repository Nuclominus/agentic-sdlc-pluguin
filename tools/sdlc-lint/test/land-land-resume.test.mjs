import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync, rmSync, renameSync } from "node:fs";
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

test("a second rejection fails at docs-pushed and a rerun finishes without re-merging docs", async () => {
  const p = await prepared("sr");
  let calls = 0;
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "sr" }, {
      beforeCodePush: () => {
        calls += 1;
        pushUnrelated(`v${calls}`, `v${calls}.txt`);
      },
    }),
  );
  assert.equal(calls, 2);
  const st = readState(common(), "sr");
  assert.equal(st.stage, "failed");
  assert.equal(st.failed_at, "docs-pushed");
  assert.match(st.next_action, /land sr/);
  assert.equal(docsMergeCount("sr"), 1);
  const r = await land(["sr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(docsMergeCount("sr"), 1);
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.equal(readState(common(), "sr").last_error, undefined);
});

test("resume from code-pushed only finishes", async () => {
  await prepared("cp", { docs: false });
  fx.git(fx.clone, "push", "origin", "cp:main");
  const codeBefore = codeR("rev-parse", "main");
  writeState(common(), "cp", { ...readState(common(), "cp"), stage: "code-pushed" });
  const r = await land(["cp"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.deepEqual(r.result.pushed, { docs: false, code: false });
  assert.equal(codeR("rev-parse", "main"), codeBefore);
});

test("a code-pushed resume with uncommitted work ends at landed and keeps the worktree", async () => {
  for (const [b, dirty] of [["dk", (p) => join(p.wt, "app.txt")], ["dl", (p) => join(p.docs, "loose.md")]]) {
    const p = await prepared(b, { docs: false });
    fx.git(fx.clone, "push", "origin", `${b}:main`);
    writeState(common(), b, { ...readState(common(), b), stage: "code-pushed" });
    writeFileSync(dirty(p), "uncommitted\n");
    const r = await land([b]);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.result.stage, "landed");
    assert.ok(r.result.warnings.some((w) => /^cleanup refused: [\s\S]*; run cleanup after resolving$/.test(w)), r.result.warnings.join("\n"));
    assert.equal(readFileSync(dirty(p), "utf8"), "uncommitted\n");
    assert.equal(readState(common(), b).stage, "landed");
  }
});

test("cleanup after land --keep refuses an unpushed late docs commit, and keeps the remote docs branch once it is pushed", async () => {
  const p = await prepared("lt");
  fx.git(p.docs, "push", "origin", "lt");
  writeState(common(), "lt", { ...readState(common(), "lt"), docs_branch_pushed: true });
  assert.equal((await land(["lt", "--keep"])).code, 0);
  const late = commitFile(p.docs, "late.md", "late\n", "docs: late");
  const r = await cleanup(["lt"]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, new RegExp(late));
  assert.equal(readState(common(), "lt").stage, "landed");
  assert.equal(fx.git(p.docs, "rev-parse", "HEAD"), late);
  assert.equal(docsR("rev-parse", "lt"), p.docsTip);
  fx.git(p.docs, "push", "origin", "lt");
  const r2 = await cleanup(["lt"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(r2.result.remoteDocsBranchDeleted, false);
  assert.equal(docsR("rev-parse", "lt"), late);
  assert.ok(r2.result.warnings.some((w) => /kept/.test(w)), r2.result.warnings.join("\n"));
});

test("a crash after the docs push whose stage was never persisted does not re-merge docs", async () => {
  const p = await prepared("cr");
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "cr" }, { beforeCodePush: () => { throw new Error("crash"); } }),
    /crash/,
  );
  assert.equal(existsSync(join(common(), LOCK_NAME)), false);
  const st = readState(common(), "cr");
  assert.equal(st.stage, "docs-pushed");
  writeState(common(), "cr", { ...st, stage: "landing:gitlink-bumped" });
  const r = await land(["cr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsMergeCount("cr"), 1);
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a crashed local landing restarts from scratch", async () => {
  await prepared("cl");
  writeState(common(), "cl", { ...readState(common(), "cl"), stage: "landing:code-merged-local" });
  const r = await land(["cl"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsMergeCount("cl"), 1);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a vanished worktree lands from the pushed docs branch, and is refused without one", async () => {
  const p = await prepared("vw");
  fx.git(p.docs, "push", "origin", "vw");
  writeState(common(), "vw", { ...readState(common(), "vw"), docs_branch_pushed: true });
  fx.git(fx.clone, "worktree", "remove", "--force", p.wt);
  const r = await land(["vw", "--keep"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(isAncestor(fx.docsRemote, p.docsTip, "main"));

  const q = await prepared("vx");
  fx.git(fx.clone, "worktree", "remove", "--force", q.wt);
  const r2 = await land(["vx"]);
  assert.equal(r2.code, 1);
  assert.match(r2.result.error, /docs branch/);
  assert.equal(readState(common(), "vx").stage, "awaiting-decision");
});

async function docsOnMainButStageLost(b) {
  const p = await prepared(b);
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: b }, { beforeCodePush: () => { throw new Error("crash"); } }),
    /crash/,
  );
  const st = readState(common(), b);
  assert.equal(st.stage, "docs-pushed");
  return { p, st };
}

const FAILED_BUMPED = { stage: "failed", failed_at: "landing:gitlink-bumped", reason: "x", next_action: "y" };

test("abandon refuses once the docs merge reached docs main, from a crashed or a failed gitlink-bumped stage", async () => {
  const { st } = await docsOnMainButStageLost("ab");
  for (const s of [{ stage: "landing:gitlink-bumped" }, FAILED_BUMPED]) {
    writeState(common(), "ab", { ...st, ...s });
    const r = await abandon(["ab"]);
    assert.equal(r.code, 1, r.text);
    assert.match(r.result.error, /docs already on main; only land may continue/);
    assert.equal(readState(common(), "ab").stage, s.stage);
  }
  assert.equal(existsSync(wtOf("ab")), true);
});

test("mark in-progress refuses once the docs merge reached docs main, and when it cannot verify", async () => {
  const { st } = await docsOnMainButStageLost("mk");
  writeState(common(), "mk", { ...st, ...FAILED_BUMPED });
  const r = await mark(["mk", "in-progress"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /docs already on main; only land may continue/);
  assert.equal(readState(common(), "mk").stage, "failed");
  fx.git(join(wtOf("mk"), DOCS), "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r2 = await mark(["mk", "in-progress"]);
  assert.equal(r2.code, 1);
  assert.match(r2.result.error, /cannot verify/);
});

test("mark in-progress is allowed when the recorded docs merge never reached docs main", async () => {
  const p = await prepared("mo");
  writeState(common(), "mo", { ...readState(common(), "mo"), ...FAILED_BUMPED, docs_commit: p.docsTip });
  const r = await mark(["mo", "in-progress"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), "mo").stage, "in-progress");
});

test("docs that reached main before a failure are bumped on a fresh land from awaiting-decision", async () => {
  const { p, st } = await docsOnMainButStageLost("lg");
  writeState(common(), "lg", { ...st, ...FAILED_BUMPED });
  assert.equal((await mark(["lg", "awaiting-decision"])).code, 0);
  const r = await land(["lg"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(docsMergeCount("lg"), 1);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
});

test("docs published before a failure keep blocking abandon after a fresh unpushed docs merge (r44gap)", async () => {
  const { p, st } = await docsOnMainButStageLost("gp");
  const published = st.docs_commit;
  writeState(common(), "gp", { ...st, ...FAILED_BUMPED });
  assert.equal((await mark(["gp", "awaiting-decision"])).code, 0);
  commitFile(p.docs, "more.md", "more\n", "docs: more");
  commitFile(p.wt, "app.txt", "mine\n", "feat: app");
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  commitFile(dir, "app.txt", "theirs\n", "chore: app");
  fx.git(dir, "push", "origin", "HEAD:main");
  assert.equal((await land(["gp"])).code, 1);
  const failed = readState(common(), "gp");
  assert.equal(failed.stage, "failed");
  assert.notEqual(failed.docs_commit, published);
  assert.equal(failed.docs_published, published);
  assert.ok(isAncestor(fx.docsRemote, published, "main"));
  const r = await abandon(["gp"]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /docs already on main; only land may continue/);
  assert.equal(readState(common(), "gp").stage, "failed");
  const m = await mark(["gp", "in-progress"]);
  assert.equal(m.code, 1);
  assert.match(m.result.error, /docs already on main/);
});

test("landing clears docs_published", async () => {
  const { st } = await docsOnMainButStageLost("gc");
  assert.equal(st.docs_published, st.docs_commit);
  const r = await land(["gc"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), "gc").docs_published, undefined);
});

test("a resume at gitlink-bumped that fails before the docs check keeps docs_commit, so the gitlink ends at docs main", async () => {
  await prepared("fk");
  const intruder = JSON.stringify({ pid: 1, host: "elsewhere", branch: "intruder", started_at: "x" });
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "fk" }, { beforeCodePush: () => writeFileSync(join(common(), LOCK_NAME), intruder) }),
    /merge lock lost before push/,
  );
  rmSync(join(common(), LOCK_NAME));
  writeState(common(), "fk", { ...readState(common(), "fk"), failed_at: "landing:gitlink-bumped" });
  assert.equal((await mark(["fk", "awaiting-decision"])).code, 0);
  commitFile(join(wtOf("fk"), DOCS), "more.md", "more\n", "docs: more");
  await assert.rejects(
    landBranch({ cwd: fx.clone, branch: "fk" }, { beforeCodePush: () => { throw new Error("crash"); } }),
    /crash/,
  );
  const second = readState(common(), "fk");
  assert.notEqual(second.docs_commit, second.docs_published);
  assert.equal(docsR("rev-parse", "main"), second.docs_commit);
  writeState(common(), "fk", { ...second, stage: "landing:gitlink-bumped" });
  renameSync(fx.docsRemote, `${fx.docsRemote}.off`);
  const down = await land(["fk"]);
  renameSync(`${fx.docsRemote}.off`, fx.docsRemote);
  assert.equal(down.code, 1, down.text);
  const failed = readState(common(), "fk");
  assert.equal(failed.failed_at, "landing:gitlink-bumped");
  assert.equal(failed.docs_commit, second.docs_commit);
  const r = await land(["fk"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});
