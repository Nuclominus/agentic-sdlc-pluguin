import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { run as setupRun } from "../../../plugins/sdlc/tools/land/setup.mjs";
import { run as retireRun, abandonBranch, cleanupBranch } from "../../../plugins/sdlc/tools/land/retire.mjs";
import { readState, writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";
import { acquireLock } from "../../../plugins/sdlc/tools/land/lock.mjs";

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
const abandon = (args) => retireRun(args, { cwd: fx.clone, json: false, verb: "abandon" });
const cleanup = (args) => retireRun(args, { cwd: fx.clone, json: false, verb: "cleanup" });
const wtOf = (b) => join(fx.clone, ".worktrees", b.replaceAll("/", "-"));
const remoteHas = (b) => spawnSync("git", ["--git-dir", fx.docsRemote, "show-ref", "--verify", "--quiet", `refs/heads/${b}`]).status === 0;
const hasBranch = (b) => spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${b}`], { cwd: fx.clone }).status === 0;

async function withDocsCommit(b) {
  assert.equal((await setup([b])).code, 0);
  const docs = join(wtOf(b), DOCS);
  writeFileSync(join(docs, "note.md"), `${b}\n`);
  fx.git(docs, "add", "note.md");
  fx.git(docs, "commit", "-m", "docs: note");
  return docs;
}

async function landedBranch(b, { pushDocs = false } = {}) {
  assert.equal((await setup([b])).code, 0);
  fx.git(wtOf(b), "commit", "--allow-empty", "-m", "work");
  fx.git(fx.clone, "push", "origin", `${b}:main`);
  let st = { ...readState(common(), b), stage: "landed" };
  if (pushDocs) {
    fx.git(join(wtOf(b), DOCS), "push", "origin", b);
    st = { ...st, docs_branch_pushed: true };
  }
  writeState(common(), b, st);
}

test("abandon pushes an unpushed docs branch then removes the worktree", async () => {
  await withDocsCommit("ab1");
  const r = await abandon(["ab1"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(remoteHas("ab1"), true);
  assert.equal(existsSync(wtOf("ab1")), false);
  const st = readState(common(), "ab1");
  assert.equal(st.stage, "abandoned");
  assert.equal(st.docs_branch_pushed, true);
  assert.equal(hasBranch("ab1"), true);
  assert.deepEqual(Object.keys(r.result).sort(), ["branch", "branchDeleted", "docsBranchPushed", "remoteDocsBranchDeleted", "stage", "warnings", "worktreeRemoved"]);
  assert.equal(r.result.worktreeRemoved, true);
  assert.equal(r.result.branchDeleted, false);
  assert.equal(r.result.docsBranchPushed, true);
});

test("abandon does not push a docs branch that adds nothing", async () => {
  await setup(["ab2"]);
  const r = await abandon(["ab2"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(remoteHas("ab2"), false);
  assert.equal(readState(common(), "ab2").docs_branch_pushed, false);
  assert.equal(existsSync(wtOf("ab2")), false);
});

test("abandon refuses when the push fails and keeps everything", async () => {
  const docs = await withDocsCommit("ab3");
  fx.git(docs, "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r = await abandon(["ab3"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /hint: run \/sdlc:doctor$/);
  assert.equal(existsSync(wtOf("ab3")), true);
  assert.equal(readState(common(), "ab3").stage, "setup");
});

test("--discard-docs removes the worktree anyway and warns", async () => {
  const docs = await withDocsCommit("ab4");
  fx.git(docs, "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r = await abandon(["ab4", "--discard-docs"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.warnings.length > 0);
  assert.match(r.text, /^warning: /m);
  assert.equal(existsSync(wtOf("ab4")), false);
  assert.equal(readState(common(), "ab4").stage, "abandoned");
});

test("abandon is refused from docs-pushed and changes nothing", async () => {
  await setup(["ab5"]);
  writeState(common(), "ab5", { ...readState(common(), "ab5"), stage: "docs-pushed" });
  const r = await abandon(["ab5"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /illegal transition docs-pushed -> abandoned/);
  assert.equal(existsSync(wtOf("ab5")), true);
});

test("abandon works from pr-open, awaiting-decision and a local landing stage", async () => {
  for (const [b, stage] of [["s1", "pr-open"], ["s2", "awaiting-decision"], ["s3", "landing:code-merged-local"]]) {
    await setup([b]);
    writeState(common(), b, { ...readState(common(), b), stage });
    const r = await abandon([b]);
    assert.equal(r.code, 0, `${stage}: ${r.text}`);
    assert.equal(readState(common(), b).stage, "abandoned");
  }
});

test("abandon from a local failure works; unknown branch is refused", async () => {
  await setup(["lf"]);
  writeState(common(), "lf", { ...readState(common(), "lf"), stage: "failed", failed_at: "landing:docs-merged-local", reason: "x", next_action: "y" });
  assert.equal((await abandon(["lf"])).code, 0);
  const r = await abandon(["nope"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /no state for nope/);
});

test("--keep-worktree leaves the worktree", async () => {
  await setup(["kw"]);
  const r = await abandon(["kw", "--keep-worktree"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(wtOf("kw")), true);
  assert.equal(r.result.worktreeRemoved, false);
  assert.equal(readState(common(), "kw").stage, "abandoned");
});

test("an adopted worktree is never removed", async () => {
  const outside = join(fx.root, "adopted-wt");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "ad", "origin/main");
  assert.equal((await setup(["--adopt", outside])).code, 0);
  const r = await abandon(["ad"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(outside), true);
  assert.equal(r.result.worktreeRemoved, false);
  assert.ok(r.result.warnings.some((w) => w === `adopted worktree left in place: ${outside}`));
});

test("a vanished worktree is tolerated by abandon", async () => {
  await setup(["gone"]);
  fx.git(fx.clone, "worktree", "remove", "--force", wtOf("gone"));
  const r = await abandon(["gone"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.warnings.some((w) => /nothing local/.test(w)));
  assert.equal(readState(common(), "gone").stage, "abandoned");
});

test("both verbs exit 3 with the holder when the merge lock is busy", async () => {
  await setup(["lk"]);
  const held = acquireLock(common(), { branch: "other" });
  assert.equal(held.ok, true);
  try {
    for (const run of [abandon, cleanup]) {
      const r = await run(["lk"]);
      assert.equal(r.code, 3);
      assert.equal(r.result.holder.branch, "other");
    }
    assert.equal(readState(common(), "lk").stage, "setup");
  } finally {
    held.release();
  }
  assert.equal((await abandon(["lk"])).code, 0);
  assert.equal(existsSync(join(common(), "sdlc-merge.lock")), false);
});

test("locked:true does not take the lock again", async () => {
  await setup(["lk2"]);
  const held = acquireLock(common(), { branch: "lk2" });
  try {
    const st = await abandonBranch({ cwd: fx.clone, branch: "lk2" }, { locked: true });
    assert.equal(st.stage, "abandoned");
  } finally {
    held.release();
  }
});

test("cleanup is refused before landed", async () => {
  await setup(["c0"]);
  const r = await cleanup(["c0"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /landed/);
  assert.equal(existsSync(wtOf("c0")), true);
});

test("cleanup removes the worktree and the merged code branch", async () => {
  await landedBranch("c1");
  const r = await cleanup(["c1"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(wtOf("c1")), false);
  assert.equal(hasBranch("c1"), false);
  assert.equal(readState(common(), "c1").stage, "cleaned");
  assert.equal(r.result.worktreeRemoved, true);
  assert.equal(r.result.branchDeleted, true);
  assert.equal(r.result.remoteDocsBranchDeleted, false);
});

test("cleanup refuses and removes nothing when the branch is not merged", async () => {
  await setup(["c2"]);
  fx.git(wtOf("c2"), "commit", "--allow-empty", "-m", "unmerged");
  writeState(common(), "c2", { ...readState(common(), "c2"), stage: "landed" });
  const r = await cleanup(["c2"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /not merged/);
  assert.equal(existsSync(wtOf("c2")), true);
  assert.equal(hasBranch("c2"), true);
  assert.equal(readState(common(), "c2").stage, "landed");
});

test("cleanup deletes the remote docs branch only when it was pushed", async () => {
  await landedBranch("c3", { pushDocs: true });
  assert.equal(remoteHas("c3"), true);
  const r = await cleanup(["c3"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(remoteHas("c3"), false);
  assert.equal(r.result.remoteDocsBranchDeleted, true);

  await landedBranch("c4");
  fx.git(join(wtOf("c4"), DOCS), "push", "origin", "c4");
  const r2 = await cleanup(["c4"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(remoteHas("c4"), true);
  assert.equal(r2.result.remoteDocsBranchDeleted, false);
});

test("cleanup deletes the land ref in an existing integration docs repo and tolerates a missing one", async () => {
  const integ = join(fx.clone, ".worktrees", "_integration", DOCS);
  mkdirSync(join(fx.clone, ".worktrees", "_integration"), { recursive: true });
  fx.git(fx.root, "clone", fx.docsRemote, integ);
  await landedBranch("c5", { pushDocs: true });
  const sha = fx.git(integ, "rev-parse", "HEAD");
  fx.git(integ, "update-ref", `refs/sdlc/land/${stateKey("c5")}`, sha);
  const r = await cleanup(["c5"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/sdlc/land/${stateKey("c5")}`], { cwd: integ }).status, 1);
  assert.equal(remoteHas("c5"), false);
  await landedBranch("c6");
  fx.git(fx.clone, "worktree", "list");
  const r2 = await cleanup(["c6"]);
  assert.equal(r2.code, 0, r2.text);
});

test("cleanup leaves an adopted worktree and its branch", async () => {
  const outside = join(fx.root, "adopted-c");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "adc", "origin/main");
  assert.equal((await setup(["--adopt", outside])).code, 0);
  fx.git(fx.clone, "push", "origin", "adc:main");
  writeState(common(), "adc", { ...readState(common(), "adc"), stage: "landed" });
  const r = await cleanup(["adc"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(outside), true);
  assert.equal(hasBranch("adc"), true);
  assert.equal(r.result.branchDeleted, false);
  assert.ok(r.result.warnings.some((w) => w === `adopted worktree left in place: ${outside}`));
  assert.equal(readState(common(), "adc").stage, "cleaned");
});

test("cleanupBranch returns the cleaned state", async () => {
  await landedBranch("c7");
  const st = await cleanupBranch({ cwd: fx.clone, branch: "c7" });
  assert.equal(st.stage, "cleaned");
});

test("usage errors and cli --json", async () => {
  assert.equal((await abandon([])).code, 2);
  assert.equal((await abandon(["a", "--bogus"])).code, 2);
  assert.equal((await cleanup(["a", "--discard-docs"])).code, 2);
  assert.equal((await cleanup(["a", "--discard-changes"])).code, 2);
  await setup(["j"]);
  const r = spawnSync("node", [CLI, "abandon", "j", "--json"], { cwd: fx.clone, encoding: "utf8", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.stage, "abandoned");
});

test("abandon refuses uncommitted docs changes, then discards them with the flag", async () => {
  const docs = await withDocsCommit("dd");
  writeFileSync(join(docs, "note.md"), "changed\n");
  writeFileSync(join(docs, "fresh.md"), "new\n");
  const r = await abandon(["dd"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /note\.md/);
  assert.match(r.result.error, /fresh\.md/);
  assert.match(r.result.error, /--discard-docs/);
  assert.equal(existsSync(wtOf("dd")), true);
  assert.equal(readState(common(), "dd").stage, "setup");
  const r2 = await abandon(["dd", "--discard-docs"]);
  assert.equal(r2.code, 0, r2.text);
  assert.ok(r2.result.warnings.some((w) => /uncommitted/.test(w)));
  assert.equal(existsSync(wtOf("dd")), false);
});

test("abandon refuses a detached-HEAD docs commit, then discards it with the flag", async () => {
  await setup(["dh"]);
  const docs = join(wtOf("dh"), DOCS);
  fx.git(docs, "switch", "--detach");
  fx.git(docs, "commit", "--allow-empty", "-m", "detached work");
  const r = await abandon(["dh"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /detached/);
  assert.match(r.result.error, /--discard-docs/);
  assert.equal(existsSync(wtOf("dh")), true);
  const r2 = await abandon(["dh", "--discard-docs"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(existsSync(wtOf("dh")), false);
});

test("abandon warns when the docs branch ref is missing", async () => {
  await setup(["nb"]);
  const docs = join(wtOf("nb"), DOCS);
  fx.git(docs, "switch", "--detach");
  fx.git(docs, "branch", "-D", "nb");
  const r = await abandon(["nb"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.warnings.some((w) => /docs branch nb does not exist/.test(w)));
});

test("abandon refuses uncommitted code changes unless --discard-changes; --discard-docs does not cover them", async () => {
  await setup(["cd"]);
  writeFileSync(join(wtOf("cd"), "app.txt"), "edited\n");
  const r = await abandon(["cd"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /app\.txt/);
  assert.match(r.result.error, /--discard-changes/);
  assert.equal(existsSync(wtOf("cd")), true);
  assert.equal((await abandon(["cd", "--discard-docs"])).code, 1);
  assert.equal(existsSync(wtOf("cd")), true);
  const r2 = await abandon(["cd", "--discard-changes"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(existsSync(wtOf("cd")), false);
});

test("an abandon refused by a loss guard pushes nothing to the docs remote", async () => {
  await withDocsCommit("rg");
  writeFileSync(join(wtOf("rg"), "app.txt"), "edited\n");
  const r = await abandon(["rg"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /app\.txt/);
  assert.equal(remoteHas("rg"), false);
  assert.equal(readState(common(), "rg").docs_branch_pushed, false);
  const r2 = await abandon(["rg", "--discard-changes"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(remoteHas("rg"), true);
  assert.equal(readState(common(), "rg").docs_branch_pushed, true);
});

test("--keep-worktree skips the loss guards", async () => {
  await setup(["kg"]);
  writeFileSync(join(wtOf("kg"), "app.txt"), "edited\n");
  assert.equal((await abandon(["kg", "--keep-worktree"])).code, 0);
});

test("abandon re-checks unpushed docs commits even when docs_branch_pushed is already true", async () => {
  const docs = await withDocsCommit("rp");
  assert.equal((await abandon(["rp", "--keep-worktree"])).code, 0);
  writeState(common(), "rp", { ...readState(common(), "rp"), stage: "setup" });
  writeFileSync(join(docs, "more.md"), "m\n");
  fx.git(docs, "add", "more.md");
  fx.git(docs, "commit", "-m", "docs: more");
  const tip = fx.git(docs, "rev-parse", "HEAD");
  const r = await abandon(["rp"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(fx.git(fx.root, "--git-dir", fx.docsRemote, "rev-parse", "rp"), tip);
});

function sealedRun(b, slug, body, anchor = Math.floor(Date.now() / 1000)) {
  const dir = join(wtOf(b), "docs", "plans", slug);
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  writeFileSync(join(dir, ".checkpoint", "_sealed"), "");
  writeFileSync(join(dir, ".checkpoint", "_started_at"), `${anchor}\n`);
  writeFileSync(join(dir, "01-analysis.md"), body);
}

const day = () => new Date().toISOString().slice(0, 10);
const onDocsMain = (p) => fx.git(fx.root, "--git-dir", fx.docsRemote, "show", `main:${p}`);

test("abandon preserves run records before removing the worktree, then publishes them", async () => {
  await setup(["rr"]);
  sealedRun("rr", "r1", "facts\n");
  const r = await abandon(["rr"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(wtOf("rr")), false);
  const target = join(common(), "sdlc", "runs", stateKey("rr"), "r1");
  assert.ok(r.result.warnings.some((w) => w.includes(target)));
  assert.equal(onDocsMain(`sdlc/runs/${day()}-r1/01-analysis.md`), "facts");
  assert.equal(existsSync(target), false);
});

test("an already preserved run record is not overwritten, and the newer one is kept beside it", async () => {
  const target = join(common(), "sdlc", "runs", stateKey("ro"), "r2");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "01-analysis.md"), "old\n");
  mkdirSync(`${target}.2`);
  await landedBranch("ro");
  sealedRun("ro", "r2", "new\n");
  const r = await cleanup(["ro"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(wtOf("ro")), false);
  assert.ok(r.result.warnings.some((w) => w.includes(`${target}.3`)));
  assert.equal(readFileSync(join(common(), "sdlc", "runs-kept", stateKey("ro"), "r2", "01-analysis.md"), "utf8"), "old\n");
  assert.equal(onDocsMain(`sdlc/runs/${day()}-r2/01-analysis.md`), "new");
});

test("a run record that cannot be copied refuses before removal", async () => {
  mkdirSync(join(common(), "sdlc"), { recursive: true });
  writeFileSync(join(common(), "sdlc", "runs"), "a file where the runs dir should be\n");
  await setup(["rf"]);
  sealedRun("rf", "r3", "facts\n");
  const r = await abandon(["rf"]);
  assert.equal(r.code, 1);
  assert.equal(existsSync(wtOf("rf")), true);
  assert.equal(readState(common(), "rf").stage, "setup");
});

test("cleanup refuses uncommitted code or docs work and stays landed", async () => {
  await landedBranch("cw");
  writeFileSync(join(wtOf("cw"), "app.txt"), "edited\n");
  const r = await cleanup(["cw"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /app\.txt/);
  assert.doesNotMatch(r.result.error, /--discard-docs/);
  assert.equal(existsSync(wtOf("cw")), true);
  assert.equal(readState(common(), "cw").stage, "landed");

  await landedBranch("cx");
  writeFileSync(join(wtOf("cx"), DOCS, "loose.md"), "docs work\n");
  const r2 = await cleanup(["cx"]);
  assert.equal(r2.code, 1);
  assert.match(r2.result.error, /loose\.md/);
  assert.equal(existsSync(join(wtOf("cx"), DOCS, "loose.md")), true);
  assert.equal(readState(common(), "cx").stage, "landed");
});

test("run records of two branches with the same slug are both preserved", async () => {
  const now = Math.floor(Date.now() / 1000);
  const midnight = now - (now % 86400);
  const date = new Date(midnight * 1000).toISOString().slice(0, 10);
  await setup(["feat/a"]);
  sealedRun("feat/a", "same", "a\n", midnight + 1);
  assert.equal((await abandon(["feat/a"])).code, 0);
  await setup(["feat/b"]);
  sealedRun("feat/b", "same", "b\n", midnight + 2);
  assert.equal((await abandon(["feat/b"])).code, 0);
  assert.equal(onDocsMain(`sdlc/runs/${date}-same/01-analysis.md`), "a");
  assert.equal(onDocsMain(`sdlc/runs/${date}-same.2/01-analysis.md`), "b");
});

test("cleanup refuses a detached code HEAD commit outside the base and the branch", async () => {
  await landedBranch("cd2");
  fx.git(wtOf("cd2"), "switch", "--detach");
  fx.git(wtOf("cd2"), "commit", "--allow-empty", "-m", "detached work");
  const tip = fx.git(wtOf("cd2"), "rev-parse", "HEAD");
  const r = await cleanup(["cd2"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, new RegExp(tip));
  assert.equal(existsSync(wtOf("cd2")), true);
  assert.equal(readState(common(), "cd2").stage, "landed");
});

test("cleanup refuses when the docs remote cannot be fetched to verify the docs branch", async () => {
  await landedBranch("nf");
  fx.git(join(wtOf("nf"), DOCS), "remote", "set-url", "origin", join(fx.root, "gone.git"));
  const r = await cleanup(["nf"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /cannot verify/);
  assert.equal(existsSync(wtOf("nf")), true);
  assert.equal(readState(common(), "nf").stage, "landed");
});

test("abandon refuses a detached code commit unless --discard-changes", async () => {
  await setup(["dc3"]);
  fx.git(wtOf("dc3"), "switch", "--detach");
  fx.git(wtOf("dc3"), "commit", "--allow-empty", "-m", "detached code");
  const tip = fx.git(wtOf("dc3"), "rev-parse", "HEAD");
  const r = await abandon(["dc3"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /detached/);
  assert.match(r.result.error, new RegExp(tip));
  assert.equal(existsSync(wtOf("dc3")), true);
  assert.equal(readState(common(), "dc3").stage, "setup");
  assert.equal((await abandon(["dc3", "--discard-docs"])).code, 1);
  const r2 = await abandon(["dc3", "--discard-changes"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(existsSync(wtOf("dc3")), false);
});

test("cleanup keeps a remote docs branch that holds commits not on docs main", async () => {
  await landedBranch("rk", { pushDocs: true });
  const other = join(fx.root, "docs-other");
  fx.git(fx.root, "clone", fx.docsRemote, other);
  fx.git(other, "checkout", "rk");
  writeFileSync(join(other, "late.md"), "late\n");
  fx.git(other, "add", "late.md");
  fx.git(other, "commit", "-m", "docs: late");
  fx.git(other, "push", "origin", "rk");
  const late = fx.git(other, "rev-parse", "HEAD");
  const r = await cleanup(["rk"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(remoteHas("rk"), true);
  assert.equal(fx.git(fx.root, "--git-dir", fx.docsRemote, "rev-parse", "rk"), late);
  assert.equal(r.result.remoteDocsBranchDeleted, false);
  assert.ok(r.result.warnings.some((w) => /kept/.test(w)), r.result.warnings.join("\n"));
});

test("two abandon and re-setup cycles keep the docs work and docs_branch_pushed", async () => {
  const docs = await withDocsCommit("cy");
  const tip = fx.git(docs, "rev-parse", "HEAD");
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await abandon(["cy"])).code, 0);
    assert.equal(readState(common(), "cy").docs_branch_pushed, true, `cycle ${i} abandon`);
    const r = await setup(["cy"]);
    assert.equal(r.code, 0, r.text);
    assert.equal(fx.git(join(wtOf("cy"), DOCS), "rev-parse", "HEAD"), tip, `cycle ${i} docs`);
    const st = readState(common(), "cy");
    assert.equal(st.docs_branch_pushed, true, `cycle ${i} flag`);
    assert.equal(st.previous_attempts.at(-1).docs_branch_pushed, true, `cycle ${i} previous`);
  }
});

test("abandon refuses another unpushed local docs branch unless --discard-docs", async () => {
  await setup(["or"]);
  const docs = join(wtOf("or"), DOCS);
  fx.git(docs, "switch", "-c", "side");
  fx.git(docs, "commit", "--allow-empty", "-m", "docs: side");
  const side = fx.git(docs, "rev-parse", "HEAD");
  fx.git(docs, "switch", "or");
  const r = await abandon(["or"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, new RegExp(side));
  assert.equal(existsSync(wtOf("or")), true);
  const r2 = await abandon(["or", "--discard-docs"]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(existsSync(wtOf("or")), false);
});

test("cleanup refuses a docs stash and an unpushed local docs tag", async () => {
  await landedBranch("sh");
  const docs = join(wtOf("sh"), DOCS);
  writeFileSync(join(docs, "README.md"), "stashed\n");
  fx.git(docs, "stash");
  const r = await cleanup(["sh"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /stash/);
  assert.equal(readState(common(), "sh").stage, "landed");
  fx.git(docs, "stash", "drop");
  fx.git(docs, "switch", "--detach");
  fx.git(docs, "commit", "--allow-empty", "-m", "tagged");
  const tagged = fx.git(docs, "rev-parse", "HEAD");
  fx.git(docs, "tag", "keep-me");
  fx.git(docs, "switch", "sh");
  const r2 = await cleanup(["sh"]);
  assert.equal(r2.code, 1);
  assert.match(r2.result.error, new RegExp(tagged));
  assert.equal(existsSync(wtOf("sh")), true);
});

test("abandon deletes the land ref in the integration docs repo", async () => {
  const integ = join(fx.clone, ".worktrees", "_integration", DOCS);
  mkdirSync(join(fx.clone, ".worktrees", "_integration"), { recursive: true });
  fx.git(fx.root, "clone", fx.docsRemote, integ);
  await setup(["ar"]);
  const ref = `refs/sdlc/land/${stateKey("ar")}`;
  fx.git(integ, "update-ref", ref, fx.git(integ, "rev-parse", "HEAD"));
  assert.equal((await abandon(["ar"])).code, 0);
  assert.equal(spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd: integ }).status, 1);
});

test("a tag that exists on the docs remote never blocks cleanup", async () => {
  const docsClone = join(fx.root, "docs-tagger");
  fx.git(fx.root, "clone", fx.docsRemote, docsClone);
  fx.git(docsClone, "switch", "--detach");
  fx.git(docsClone, "commit", "--allow-empty", "-m", "docs: release notes");
  fx.git(docsClone, "tag", "v1");
  fx.git(docsClone, "push", "origin", "v1");
  await landedBranch("tg");
  const docs = join(wtOf("tg"), DOCS);
  fx.git(docs, "fetch", "--tags", "origin");
  assert.equal(spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/tags/v1"], { cwd: docs }).status, 0);
  const r = await cleanup(["tg"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), "tg").stage, "cleaned");
});
