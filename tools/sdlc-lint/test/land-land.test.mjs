import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { run as setupRun } from "../../../plugins/sdlc/tools/land/setup.mjs";
import { run as landRun, landBranch } from "../../../plugins/sdlc/tools/land/land.mjs";
import { readState, writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";
import { run as retireRun } from "../../../plugins/sdlc/tools/land/retire.mjs";
import { acquireLock, LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";

const CLI = fileURLToPath(new URL("../../../plugins/sdlc/tools/land/cli.mjs", import.meta.url));
const DOCS = "docs-site";
let fx;
const saved = {};

function isolate(root) {
  const env = {
    HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
}

beforeEach(() => {
  fx = makeFixture({ docsPath: DOCS });
  isolate(fx.root);
  mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fx.cleanup();
});

const common = () => join(fx.clone, ".git");
const setup = (args) => setupRun(args, { cwd: fx.clone, json: false, verb: "setup" });
const land = (args) => landRun(args, { cwd: fx.clone, json: false, verb: "land" });
const wtOf = (b) => join(fx.clone, ".worktrees", b.replaceAll("/", "-"));
const codeR = (...a) => fx.git(fx.root, "--git-dir", fx.codeRemote, ...a);
const docsR = (...a) => fx.git(fx.root, "--git-dir", fx.docsRemote, ...a);
const remoteRefs = () => ({ code: codeR("for-each-ref"), docs: docsR("for-each-ref") });
const path = (b) => readState(common(), b).history.map((h) => h.to);

function commitFile(dir, file, body, msg) {
  writeFileSync(join(dir, file), body);
  fx.git(dir, "add", file);
  fx.git(dir, "commit", "-m", msg);
  return fx.git(dir, "rev-parse", "HEAD");
}

async function prepared(b, { code = true, docs = true } = {}) {
  assert.equal((await setup([b])).code, 0);
  const wt = wtOf(b);
  const out = { wt, docs: join(wt, DOCS) };
  if (code) out.codeTip = commitFile(wt, "feature.txt", `${b}\n`, "feat: code");
  if (docs) out.docsTip = commitFile(out.docs, "feature.md", `${b}\n`, "docs: feature");
  writeState(common(), b, { ...readState(common(), b), stage: "awaiting-decision" });
  return out;
}

function otherClone(name = "other") {
  const dir = join(fx.root, name);
  if (!existsSync(dir)) fx.git(fx.root, "clone", fx.codeRemote, dir);
  return dir;
}

function pushUnrelated(name, file) {
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  commitFile(dir, file, `${name}\n`, `chore: ${name}`);
  fx.git(dir, "push", "origin", "HEAD:main");
  return fx.git(dir, "rev-parse", "HEAD");
}

const isAncestor = (gitDir, a, b) => spawnSync("git", ["--git-dir", gitDir, "merge-base", "--is-ancestor", a, b]).status === 0;
const docsMergeCount = (b) => docsR("rev-list", "--merges", "--grep", `Merge docs branch '${b}'`, "main").split("\n").filter(Boolean).length;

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
  appendFileSync(join(common(), "info", "exclude"), "docs/plans/\n");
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

test("cleanup after land preserves a sealed run record under the common dir", async () => {
  const p = await prepared("pr");
  appendFileSync(join(common(), "info", "exclude"), "docs/plans/\n");
  const run = join(p.wt, "docs", "plans", "r1");
  mkdirSync(join(run, ".checkpoint"), { recursive: true });
  writeFileSync(join(run, ".checkpoint", "_sealed"), "");
  writeFileSync(join(run, "01-analysis.md"), "facts\n");
  const r = await land(["pr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(p.wt), false);
  const target = join(common(), "sdlc", "runs", stateKey("pr"), "r1");
  assert.equal(readFileSync(join(target, "01-analysis.md"), "utf8"), "facts\n");
  assert.equal(existsSync(join(target, ".checkpoint", "_sealed")), true);
  assert.ok(r.result.warnings.some((w) => w.includes(target)));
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

test("cleanup after land --keep refuses a docs commit made after landing, even once pushed to the docs branch", async () => {
  const p = await prepared("lt");
  fx.git(p.docs, "push", "origin", "lt");
  writeState(common(), "lt", { ...readState(common(), "lt"), docs_branch_pushed: true });
  assert.equal((await land(["lt", "--keep"])).code, 0);
  const late = commitFile(p.docs, "late.md", "late\n", "docs: late");
  const cleanup = () => retireRun(["lt"], { cwd: fx.clone, json: false, verb: "cleanup" });
  const r = await cleanup();
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, new RegExp(late));
  assert.equal(readState(common(), "lt").stage, "landed");
  assert.equal(fx.git(p.docs, "rev-parse", "HEAD"), late);
  assert.equal(docsR("rev-parse", "lt"), p.docsTip);
  fx.git(p.docs, "push", "origin", "lt");
  const r2 = await cleanup();
  assert.equal(r2.code, 1, r2.text);
  assert.equal(docsR("rev-parse", "lt"), late);
  assert.equal(existsSync(p.wt), true);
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

test("stages that cannot land are refused", async () => {
  assert.equal((await setup(["st"])).code, 0);
  const r = await land(["st"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /stage setup/);
  const none = await land(["nope"]);
  assert.equal(none.code, 1);
  assert.match(none.result.error, /no state for nope/);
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
