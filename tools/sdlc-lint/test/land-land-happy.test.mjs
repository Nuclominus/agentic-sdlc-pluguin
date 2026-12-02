import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landHarness, DOCS, CLI } from "./helpers/land-harness.mjs";
import { landBranch } from "../../../plugins/sdlc/tools/land/land.mjs";
import { isAncestor as strictAncestor, StepFailed } from "../../../plugins/sdlc/tools/land/landing-steps.mjs";
import { readState, writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";
import { acquireLock, LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";

const {
  fx, common, wtOf, codeR, docsR, commitFile, setup, prepared, otherClone, pushUnrelated,
  land, cleanup, abandon, mark, remoteRefs, path, isAncestor, docsMergeCount,
} = landHarness();

test("happy path: docs merged and pushed first, code merged, gitlink bumped, worktree cleaned", async () => {
  const b = "feat/login";
  const p = await prepared(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.result.pushed, { docs: true, code: true });
  assert.equal(r.result.stage, "cleaned");
  assert.ok(isAncestor(fx.docsRemote, p.docsTip, "main"));
  assert.equal(docsR("log", "-1", "--format=%s", "main"), `Merge docs branch '${b}'`);
  assert.equal(codeR("log", "-1", "--format=%s", "main"), `chore: bump docs submodule for ${b}`);
  assert.equal(codeR("log", "-1", "--format=%s", "main^"), `Merge branch '${b}'`);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.equal(existsSync(p.wt), false);
  const st = readState(common(), b);
  assert.equal(st.stage, "cleaned");
  assert.equal(st.last_error, undefined);
  assert.deepEqual(path(b), [
    "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
    "docs-pushed", "code-pushed", "landed", "cleaned",
  ]);
  assert.ok(r.result.steps.length > 0);
  assert.match(r.text, /cleaned/);
});

test("no docs changes: code lands alone, no bump, docs main untouched", async () => {
  const p = await prepared("nd", { docs: false });
  const docsBefore = docsR("rev-parse", "main");
  const gitlinkBefore = codeR("rev-parse", `main:${DOCS}`);
  const r = await land(["nd"]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.result.pushed, { docs: false, code: true });
  assert.equal(codeR("log", "-1", "--format=%s", "main"), "Merge branch 'nd'");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), gitlinkBefore);
  assert.equal(docsR("rev-parse", "main"), docsBefore);
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.deepEqual(path("nd"), ["landing:code-merged-local", "code-pushed", "landed", "cleaned"]);
});

test("a gitlink change on the branch is neutralised", async () => {
  const p = await prepared("gl");
  const baseGitlink = codeR("rev-parse", `main:${DOCS}`);
  fx.git(p.wt, "update-index", "--cacheinfo", `160000,${p.docsTip},${DOCS}`);
  fx.git(p.wt, "commit", "-m", "chore: move the pointer");
  const r = await land(["gl"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(codeR("rev-parse", `main^:${DOCS}`), baseGitlink);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.notEqual(codeR("rev-parse", `main:${DOCS}`), p.docsTip);
});

test("a moved code remote gets one retry that lands", async () => {
  const p = await prepared("rt");
  let calls = 0;
  let unrelated;
  const st = await landBranch({ cwd: fx.clone, branch: "rt" }, {
    beforeCodePush: () => {
      calls += 1;
      if (calls === 1) unrelated = pushUnrelated("u1", "u1.txt");
    },
  });
  assert.equal(st.stage, "cleaned");
  assert.equal(calls, 2);
  assert.ok(isAncestor(fx.codeRemote, unrelated, "main"));
  assert.ok(isAncestor(fx.codeRemote, p.codeTip, "main"));
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.equal(docsMergeCount("rt"), 1);
});

test("the main checkout is byte-identical before and after", async () => {
  await prepared("mc");
  writeFileSync(join(fx.clone, "app.txt"), "dirty\n");
  writeFileSync(join(fx.clone, "staged.txt"), "staged\n");
  fx.git(fx.clone, "add", "staged.txt");
  writeFileSync(join(fx.clone, "loose.txt"), "loose\n");
  const snap = () => ({
    head: fx.git(fx.clone, "rev-parse", "HEAD"),
    branch: fx.git(fx.clone, "symbolic-ref", "HEAD"),
    status: fx.git(fx.clone, "status", "--porcelain"),
    diff: fx.git(fx.clone, "diff"),
    cached: fx.git(fx.clone, "diff", "--cached"),
    docsHead: fx.git(join(fx.clone, DOCS), "rev-parse", "HEAD"),
  });
  const before = snap();
  const r = await land(["mc"]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(snap(), before);
});

test("cleanup after land preserves a sealed run record, and land publishes it to the run archive", async () => {
  const p = await prepared("pr");
  const run = join(p.wt, "docs", "plans", "r1");
  mkdirSync(join(run, ".checkpoint"), { recursive: true });
  writeFileSync(join(run, ".checkpoint", "_sealed"), "");
  writeFileSync(join(run, ".checkpoint", "_started_at"), `${Math.floor(Date.now() / 1000)}\n`);
  writeFileSync(join(run, "01-analysis.md"), "facts\n");
  const r = await land(["pr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(p.wt), false);
  const target = join(common(), "sdlc", "runs", stateKey("pr"), "r1");
  assert.ok(r.result.warnings.some((w) => w.includes(target)));
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(fx.git(fx.root, "--git-dir", fx.docsRemote, "show", `main:sdlc/runs/${day}-r1/01-analysis.md`), "facts");
  assert.equal(existsSync(target), false);
});

test("--docs-only after an external merge lands docs and a bump, no second code merge", async () => {
  const p = await prepared("do");
  const refused = await land(["do", "--docs-only"]);
  assert.equal(refused.code, 1);
  assert.match(refused.result.error, /not merged/);
  fx.git(fx.clone, "push", "origin", "do:main");
  const r = await land(["do", "--docs-only"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(codeR("log", "-1", "--format=%s", "main"), "chore: bump docs submodule for do");
  assert.equal(codeR("rev-parse", "main^"), p.codeTip);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.deepEqual(path("do"), [
    "landing:docs-merged-local", "landing:gitlink-bumped", "docs-pushed", "code-pushed", "landed", "cleaned",
  ]);
});

test("--keep keeps the worktree at landed", async () => {
  const p = await prepared("kp");
  const r = await land(["kp", "--keep"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "landed");
  assert.equal(existsSync(p.wt), true);
});

test("usage errors and cli --json", async () => {
  assert.equal((await land([])).code, 2);
  assert.equal((await land(["a", "b"])).code, 2);
  assert.equal((await land(["a", "--bogus"])).code, 2);
  assert.equal((await land(["a", "--wait", "x"])).code, 2);
  await prepared("js", { docs: false });
  const r = spawnSync("node", [CLI, "land", "js", "--json"], { cwd: fx.clone, encoding: "utf8", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o).sort(), ["branch", "pushed", "stage", "steps", "warnings"]);
  assert.equal(o.stage, "cleaned");
});

test("a retry fetches docs first and never moves the gitlink backwards past a newer landing", async () => {
  await prepared("bw");
  let calls = 0;
  let newer;
  const st = await landBranch({ cwd: fx.clone, branch: "bw" }, {
    beforeCodePush: () => {
      calls += 1;
      if (calls !== 1) return;
      const docsClone = join(fx.root, "other-docs");
      fx.git(fx.root, "clone", fx.docsRemote, docsClone);
      newer = commitFile(docsClone, "other.md", "other\n", "docs: other landing");
      fx.git(docsClone, "push", "origin", "HEAD:main");
      const code = otherClone();
      fx.git(code, "pull", "--ff-only", "origin", "main");
      fx.git(code, "update-index", "--cacheinfo", `160000,${newer},${DOCS}`);
      fx.git(code, "commit", "-m", "chore: bump docs submodule for other");
      fx.git(code, "push", "origin", "HEAD:main");
    },
  });
  assert.equal(st.stage, "cleaned");
  assert.equal(calls, 2);
  assert.equal(docsR("rev-parse", "main"), newer);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), newer);
});

test("merge-base errors are step failures, not a false answer", () => {
  assert.equal(strictAncestor(fx.clone, "HEAD", "HEAD"), true);
  assert.throws(() => strictAncestor(fx.clone, "1".repeat(40), "HEAD"), StepFailed);
});
