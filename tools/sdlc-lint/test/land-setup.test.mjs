import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { run as setupRun } from "../../../plugins/sdlc/tools/land/setup.mjs";
import { run as markRun } from "../../../plugins/sdlc/tools/land/mark.mjs";
import { readState, writeState } from "../../../plugins/sdlc/tools/land/state.mjs";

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

function writeConfig(clone, body = `docs_repo:\n  path: ${DOCS}\n`) {
  mkdirSync(join(clone, ".sdlc"), { recursive: true });
  writeFileSync(join(clone, ".sdlc", "sdlc.local.yaml"), body);
}

beforeEach(() => {
  fx = makeFixture({ docsPath: DOCS });
  isolate(fx.root);
  writeConfig(fx.clone);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fx.cleanup();
});

const setup = (args) => setupRun(args, { cwd: fx.clone, json: false, verb: "setup" });
const mark = (args) => markRun(args, { cwd: fx.clone, json: false, verb: "mark" });
const common = () => join(fx.clone, ".git");

test("creates worktree with own docs branch", async () => {
  const before = fx.git(join(fx.clone, DOCS), "rev-parse", "HEAD");
  const r = await setup(["feat-x"]);
  assert.equal(r.code, 0, r.text);
  const wt = join(fx.clone, ".worktrees", "feat-x");
  assert.equal(r.result.worktree, wt);
  assert.equal(r.result.docsPath, join(wt, DOCS));
  assert.equal(fx.git(join(wt, DOCS), "rev-parse", "--abbrev-ref", "HEAD"), "feat-x");
  assert.equal(fx.git(join(fx.clone, DOCS), "rev-parse", "HEAD"), before);
  assert.equal(readState(common(), "feat-x").stage, "setup");
  assert.equal(fx.git(wt, "config", "--worktree", `submodule.${DOCS}.ignore`), "all");
  assert.equal(fx.git(wt, "status", "--porcelain"), "");
});

test("slash branch", async () => {
  const r = await setup(["feat/login"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(existsSync(join(fx.clone, ".worktrees", "feat-login", DOCS, "README.md")));
  const st = readState(common(), "feat/login");
  assert.equal(st.stage, "setup");
  assert.equal(st.branch, "feat/login");
});

test("refuses when worktrees dir not ignored", async () => {
  writeFileSync(join(fx.clone, ".git", "info", "exclude"), "");
  fx.git(fx.clone, "rm", "-q", "--cached", ".gitignore");
  writeFileSync(join(fx.clone, ".gitignore"), "");
  const r = await setup(["a"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /\.gitignore/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "a")), false);
});

test("refuses on disabled config", async () => {
  writeConfig(fx.clone, "worktrees_dir: .worktrees\n");
  const r = await setup(["a"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /docs_repo/);
});

test("warnings are returned and printed", async () => {
  writeConfig(fx.clone, `docs_repo:\n  path: ${DOCS}\n`);
  fx.git(fx.clone, "remote", "set-head", "origin", "-d");
  const r = await setup(["w1"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.warnings.length > 0);
  assert.match(r.text, /^warning: /m);
});

test("refuses a branch with a live state, allows after cleaned", async () => {
  assert.equal((await setup(["a"])).code, 0);
  const r = await setup(["a"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /setup/);
  const st = readState(common(), "a");
  writeState(common(), "a", { ...st, stage: "cleaned", runs: ["old"] });
  fx.git(fx.clone, "worktree", "remove", "--force", join(fx.clone, ".worktrees", "a"));
  fx.git(fx.clone, "branch", "-D", "a");
  const r2 = await setup(["a"]);
  assert.equal(r2.code, 0, r2.text);
  const fresh = readState(common(), "a");
  assert.equal(fresh.stage, "setup");
  assert.deepEqual(fresh.runs, []);
});

test("refuses when target dir exists", async () => {
  mkdirSync(join(fx.clone, ".worktrees", "a"), { recursive: true });
  const r = await setup(["a"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /exists/);
});

test("uses --from as the base", async () => {
  const r = await setup(["b1", "--from", "main"]);
  assert.equal(r.code, 0, r.text);
});

test("works from inside the task worktree (resolves main root)", async () => {
  assert.equal((await setup(["a"])).code, 0);
  const wt = join(fx.clone, ".worktrees", "a");
  const r = await setupRun(["b"], { cwd: wt, json: false, verb: "setup" });
  assert.equal(r.code, 0, r.text);
  assert.ok(existsSync(join(fx.clone, ".worktrees", "b")));
});

test("adopt an existing worktree", async () => {
  const outside = join(fx.root, "outside-wt");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "x", "origin/main");
  const r = await setup(["--adopt", outside]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.adopted, true);
  assert.equal(r.result.branch, "x");
  assert.equal(fx.git(join(outside, DOCS), "rev-parse", "--abbrev-ref", "HEAD"), "x");
  const st = readState(common(), "x");
  assert.equal(st.adopted, true);
  assert.equal(st.stage, "setup");
});

test("adopt refuses the main worktree, unknown paths and detached HEAD", async () => {
  const a = await setup(["--adopt", fx.clone]);
  assert.equal(a.code, 1);
  assert.match(a.result.error, /main worktree/);
  const b = await setup(["--adopt", join(fx.root, "nowhere")]);
  assert.equal(b.code, 1);
  const det = join(fx.root, "det-wt");
  fx.git(fx.clone, "worktree", "add", "--detach", det, "origin/main");
  const c = await setup(["--adopt", det]);
  assert.equal(c.code, 1);
  assert.match(c.result.error, /needs a branch/);
});

test("git failure cleans up", async () => {
  fx.git(fx.clone, "config", `submodule.${DOCS}.url`, join(fx.root, "does-not-exist.git"));
  const r = await setup(["bad"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /does-not-exist/);
  assert.match(r.result.error, /hint: run \/sdlc:doctor$/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "bad")), false);
  assert.equal(fx.git(fx.clone, "branch", "--list", "bad"), "");
  assert.equal(readState(common(), "bad"), null);
});

test("usage errors", async () => {
  assert.equal((await setup([])).code, 2);
  assert.equal((await setup(["a", "--adopt", "/x"])).code, 2);
  assert.equal((await setup(["--bogus"])).code, 2);
});

test("cli --json prints one object", async () => {
  const r = spawnSync("node", [CLI, "setup", "j1", "--json"], { cwd: fx.clone, encoding: "utf8", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.branch, "j1");
  assert.equal(o.stage, "setup");
  assert.equal(o.adopted, false);
  assert.deepEqual(Object.keys(o).sort(), ["adopted", "branch", "docsPath", "stage", "warnings", "worktree"]);
  assert.equal(realpathSync(o.worktree), realpathSync(join(fx.clone, ".worktrees", "j1")));
});

test("mark walks the stages and records run and pr", async () => {
  await setup(["feat/m"]);
  let r = await mark(["feat/m", "in-progress", "--run", "r1"]);
  assert.equal(r.code, 0, r.text);
  r = await mark(["feat/m", "in-progress", "--run", "r1"]);
  assert.equal(r.code, 0);
  r = await mark(["feat/m", "pr-open", "--pr", "https://github.com/o/r/pull/42"]);
  assert.equal(r.code, 0, r.text);
  const st = readState(common(), "feat/m");
  assert.equal(st.stage, "pr-open");
  assert.deepEqual(st.runs, ["r1"]);
  assert.deepEqual(st.pr, { url: "https://github.com/o/r/pull/42", number: 42 });
  r = await mark(["feat/m", "awaiting-decision", "--pr", "https://example.com/x"]);
  assert.deepEqual(readState(common(), "feat/m").pr, { url: "https://example.com/x", number: null });
});

test("mark refuses missing state, bad stage and illegal edge", async () => {
  let r = await mark(["nope", "in-progress"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /no state for nope; run setup/);
  await setup(["a"]);
  r = await mark(["a", "landed"]);
  assert.equal(r.code, 1);
  r = await mark(["a", "pr-open"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /illegal transition/);
  assert.equal((await mark(["a"])).code, 2);
});

test("mark in-progress refused after docs-pushed", async () => {
  await setup(["a"]);
  writeState(common(), "a", { ...readState(common(), "a"), stage: "docs-pushed" });
  const r = await mark(["a", "in-progress"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /point of no return/);
  assert.equal(readState(common(), "a").stage, "docs-pushed");
});

test("state write failure removes the created worktree and branch", async () => {
  mkdirSync(join(common(), "sdlc"), { recursive: true });
  writeFileSync(join(common(), "sdlc", "land"), "not a directory");
  const r = await setup(["sw"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /hint: run \/sdlc:doctor$/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "sw")), false);
  assert.equal(fx.git(fx.clone, "branch", "--list", "sw"), "");
  assert.equal(readState(common(), "sw"), null);
});

test("relative --adopt resolves against the cwd of the call", async () => {
  const outside = join(fx.root, "rel-wt");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "rel", "origin/main");
  const r = await setupRun(["--adopt", "../rel-wt"], { cwd: fx.clone, json: false, verb: "setup" });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.branch, "rel");
});

test("adopt failure leaves the user's worktree in place", async () => {
  const outside = join(fx.root, "keep-wt");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "keep", "origin/main");
  fx.git(fx.clone, "config", `submodule.${DOCS}.url`, join(fx.root, "does-not-exist.git"));
  const r = await setup(["--adopt", outside]);
  assert.equal(r.code, 1);
  assert.equal(existsSync(outside), true);
  assert.equal(fx.git(fx.clone, "branch", "--list", "keep").includes("keep"), true);
  assert.equal(readState(common(), "keep"), null);
});

test("mark in-progress from a local failure goes through awaiting-decision", async () => {
  await setup(["lf"]);
  writeState(common(), "lf", { ...readState(common(), "lf"), stage: "failed", failed_at: "landing:docs-merged-local", reason: "x", next_action: "y" });
  const r = await mark(["lf", "in-progress", "--run", "r2"]);
  assert.equal(r.code, 0, r.text);
  const st = readState(common(), "lf");
  assert.equal(st.stage, "in-progress");
  assert.equal(st.failed_at, undefined);
  assert.deepEqual(st.runs, ["r2"]);
  assert.deepEqual(st.history.slice(-2).map((h) => `${h.from}>${h.to}`), ["failed>awaiting-decision", "awaiting-decision>in-progress"]);
});

test("mark in-progress from failed@docs-pushed is still refused", async () => {
  await setup(["lp"]);
  writeState(common(), "lp", { ...readState(common(), "lp"), stage: "failed", failed_at: "docs-pushed" });
  const r = await mark(["lp", "in-progress"]);
  assert.equal(r.code, 1);
  assert.equal(readState(common(), "lp").stage, "failed");
});

test("new task branch does not track the base branch", async () => {
  assert.equal((await setup(["nt"])).code, 0);
  const r = spawnSync("git", ["config", "branch.nt.merge"], { cwd: fx.clone, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout.trim(), "");
});

test("reserved branch names are refused on create and adopt", async () => {
  writeConfig(fx.clone, `docs_repo:\n  path: ${DOCS}\n  main_branch: trunk\nbase_branch: dev\n`);
  for (const name of ["trunk", "dev", "_integration"]) {
    const r = await setup([name]);
    assert.equal(r.code, 1, name);
    assert.match(r.result.error, /reserved/);
    assert.equal(readState(common(), name), null);
    const outside = join(fx.root, `adopt-${name}`);
    fx.git(fx.clone, "worktree", "add", outside, "-b", `tmp-${name}`, "origin/main");
    fx.git(outside, "branch", "-m", name);
    const a = await setup(["--adopt", outside]);
    assert.equal(a.code, 1, `adopt ${name}`);
    assert.match(a.result.error, /reserved/);
  }
});

test("--from with a leading dash is refused", async () => {
  const r = await setup(["fd", "--from=--orphan"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /--from/);
  assert.equal(fx.git(fx.clone, "branch", "--list", "fd"), "");
});

test("state carries explicit pr and docs_branch_pushed defaults", async () => {
  await setup(["sd"]);
  const st = readState(common(), "sd");
  assert.equal(st.pr, null);
  assert.equal(st.docs_branch_pushed, false);
  assert.equal(st.docs_path, DOCS);
});

test("re-marking the current stage is a no-op success", async () => {
  await setup(["rm"]);
  assert.equal((await mark(["rm", "in-progress", "--run", "a"])).code, 0);
  assert.equal((await mark(["rm", "docs-committed"])).code, 0);
  const n = readState(common(), "rm").history.length;
  const again = await mark(["rm", "docs-committed"]);
  assert.equal(again.code, 0, again.text);
  assert.equal(readState(common(), "rm").history.length, n);
  assert.equal((await mark(["rm", "pr-open"])).code, 0);
  const pr = await mark(["rm", "pr-open"]);
  assert.equal(pr.code, 0, pr.text);
  assert.equal(readState(common(), "rm").stage, "pr-open");
  await mark(["rm", "in-progress", "--run", "b"]);
  const rr = await mark(["rm", "in-progress", "--run", "c"]);
  assert.equal(rr.code, 0);
  assert.deepEqual(readState(common(), "rm").runs, ["a", "b", "c"]);
});

test("mark works from inside the docs submodule", async () => {
  const r0 = await setup(["sub"]);
  const r = await markRun(["sub", "in-progress", "--run", "s1"], { cwd: r0.result.docsPath, json: false, verb: "mark" });
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), "sub").stage, "in-progress");
});

test("mark awaiting-decision from a local failure is a single edge", async () => {
  await setup(["ad"]);
  writeState(common(), "ad", { ...readState(common(), "ad"), stage: "failed", failed_at: "landing:docs-merged-local", reason: "x", next_action: "y" });
  const r = await mark(["ad", "awaiting-decision"]);
  assert.equal(r.code, 0, r.text);
  const st = readState(common(), "ad");
  assert.equal(st.stage, "awaiting-decision");
  assert.deepEqual(st.history.map((h) => `${h.from}>${h.to}`), ["failed>awaiting-decision"]);
});

test("same-stage re-mark merges --run", async () => {
  await setup(["rr"]);
  await mark(["rr", "in-progress"]);
  await mark(["rr", "docs-committed"]);
  assert.equal((await mark(["rr", "docs-committed", "--run", "z"])).code, 0);
  assert.deepEqual(readState(common(), "rr").runs, ["z"]);
  assert.equal((await mark(["rr", "docs-committed", "--run", "z"])).code, 0);
  assert.deepEqual(readState(common(), "rr").runs, ["z"]);
});

test("a docs-phase re-mark at or behind the current pre-landing stage is a no-op that records run and pr (R69 I1)", async () => {
  await setup(["re"]);
  await mark(["re", "in-progress", "--run", "a"]);
  await mark(["re", "docs-committed"]);
  await mark(["re", "pr-open", "--pr", "https://github.com/o/r/pull/7"]);
  const n = readState(common(), "re").history.length;
  let r = await mark(["re", "docs-committed", "--run", "b"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "pr-open");
  let st = readState(common(), "re");
  assert.equal(st.stage, "pr-open");
  assert.deepEqual(st.runs, ["a", "b"]);
  assert.equal(st.history.length, n);
  assert.equal((await mark(["re", "awaiting-decision"])).code, 0);
  r = await mark(["re", "docs-committed"]);
  assert.equal(r.code, 0, r.text);
  r = await mark(["re", "pr-open", "--pr", "https://github.com/o/r/pull/8"]);
  assert.equal(r.code, 0, r.text);
  st = readState(common(), "re");
  assert.equal(st.stage, "awaiting-decision");
  assert.deepEqual(st.pr, { url: "https://github.com/o/r/pull/8", number: 8 });
  assert.equal(st.history.length, n + 1);
  assert.equal((await mark(["re", "awaiting-decision"])).code, 0);
  r = await mark(["re", "in-progress", "--run", "c"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), "re").stage, "in-progress", "in-progress stays a real move back");
});

test("a docs-phase mark is not swallowed outside the pre-landing stages", async () => {
  await setup(["nl"]);
  let r = await mark(["nl", "pr-open"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /illegal transition setup -> pr-open/);
  writeState(common(), "nl", { ...readState(common(), "nl"), stage: "docs-pushed" });
  r = await mark(["nl", "docs-committed"]);
  assert.equal(r.code, 1);
  assert.equal(readState(common(), "nl").stage, "docs-pushed");
});

test("adopt unsets an upstream pointing at base or docs main, warns, leaves others", async () => {
  const a = join(fx.root, "up-a");
  fx.git(fx.clone, "worktree", "add", a, "-b", "up-a", "origin/main");
  assert.equal(fx.git(fx.clone, "config", "branch.up-a.merge"), "refs/heads/main");
  const r = await setup(["--adopt", a]);
  assert.equal(r.code, 0, r.text);
  assert.equal(spawnSync("git", ["config", "branch.up-a.merge"], { cwd: fx.clone }).status, 1);
  assert.ok(r.result.warnings.some((w) => /upstream/.test(w)));
  const b = join(fx.root, "up-b");
  fx.git(fx.clone, "worktree", "add", "--no-track", b, "-b", "up-b", "origin/main");
  fx.git(fx.clone, "branch", "--set-upstream-to=main", "up-b");
  const r2 = await setup(["--adopt", b]);
  assert.equal(r2.code, 0, r2.text);
  assert.equal(fx.git(fx.clone, "config", "branch.up-b.merge"), "refs/heads/main");
  assert.equal(r2.result.warnings.some((w) => /upstream/.test(w)), false);
});

test("re-setup keeps previous attempts in the new state", async () => {
  await setup(["pa"]);
  await mark(["pa", "in-progress", "--run", "old"]);
  const before = readState(common(), "pa");
  writeState(common(), "pa", { ...before, stage: "abandoned" });
  fx.git(fx.clone, "worktree", "remove", "--force", join(fx.clone, ".worktrees", "pa"));
  fx.git(fx.clone, "branch", "-D", "pa");
  assert.equal((await setup(["pa"])).code, 0);
  const st = readState(common(), "pa");
  assert.equal(st.previous_attempts.length, 1);
  const [p] = st.previous_attempts;
  assert.equal(p.stage, "abandoned");
  assert.deepEqual(p.runs, ["old"]);
  assert.ok(p.history.length > 0);
  assert.equal(p.created_at, before.created_at);
  assert.ok(p.updated_at);
  assert.deepEqual(st.runs, []);
  fx.git(fx.clone, "worktree", "remove", "--force", join(fx.clone, ".worktrees", "pa"));
  fx.git(fx.clone, "branch", "-D", "pa");
  writeState(common(), "pa", { ...st, stage: "cleaned" });
  assert.equal((await setup(["pa"])).code, 0);
  assert.equal(readState(common(), "pa").previous_attempts.length, 2);
});

test("a local --from does not fetch: setup works with an unreachable remote", async () => {
  fx.git(fx.clone, "config", "remote.origin.url", join(fx.root, "gone.git"));
  const r = await setup(["off", "--from", "main"]);
  assert.equal(r.code, 0, r.text);
});

async function abandonKeepingBranch(name) {
  await setup([name]);
  const wt = join(fx.clone, ".worktrees", name);
  fx.git(wt, "commit", "--allow-empty", "-m", "work");
  const tip = fx.git(fx.clone, "rev-parse", name);
  writeState(common(), name, { ...readState(common(), name), stage: "abandoned" });
  fx.git(fx.clone, "worktree", "remove", "--force", wt);
  return tip;
}

test("re-setup after abandoned reuses the kept branch and its commits", async () => {
  const tip = await abandonKeepingBranch("kb");
  const r = await setup(["kb"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.warnings.some((w) => /reus/.test(w)));
  assert.equal(fx.git(fx.clone, "rev-parse", "kb"), tip);
  assert.equal(readState(common(), "kb").previous_attempts.length, 1);
});

test("--from with an existing kept branch is refused", async () => {
  await abandonKeepingBranch("kf");
  const r = await setup(["kf", "--from", "main"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /--from/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "kf")), false);
});

test("a failure while reusing a branch keeps the branch", async () => {
  const tip = await abandonKeepingBranch("kr");
  fx.git(fx.clone, "config", `submodule.${DOCS}.url`, join(fx.root, "does-not-exist.git"));
  const r = await setup(["kr"]);
  assert.equal(r.code, 1);
  assert.equal(fx.git(fx.clone, "rev-parse", "kr"), tip);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "kr")), false);
});

test("adopt leaves the upstream alone when the state write fails", async () => {
  const outside = join(fx.root, "up-fail");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "up-fail", "origin/main");
  mkdirSync(join(common(), "sdlc"), { recursive: true });
  writeFileSync(join(common(), "sdlc", "land"), "not a directory");
  const r = await setup(["--adopt", outside]);
  assert.equal(r.code, 1);
  assert.equal(fx.git(fx.clone, "config", "branch.up-fail.merge"), "refs/heads/main");
});

test("re-setup reusing a kept branch unsets an upstream pointing at base, warns", async () => {
  await abandonKeepingBranch("ku");
  fx.git(fx.clone, "branch", "--set-upstream-to=origin/main", "ku");
  const r = await setup(["ku"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(spawnSync("git", ["config", "branch.ku.merge"], { cwd: fx.clone }).status, 1);
  assert.ok(r.result.warnings.some((w) => /upstream/.test(w)));
});

test("re-setup after a docs push restores the docs branch from the remote", async () => {
  await setup(["rd"]);
  const docs = join(fx.clone, ".worktrees", "rd", DOCS);
  writeFileSync(join(docs, "n.md"), "n\n");
  fx.git(docs, "add", "n.md");
  fx.git(docs, "commit", "-m", "docs: n");
  fx.git(docs, "push", "origin", "rd");
  const tip = fx.git(docs, "rev-parse", "HEAD");
  writeState(common(), "rd", { ...readState(common(), "rd"), stage: "abandoned", docs_branch_pushed: true });
  fx.git(fx.clone, "worktree", "remove", "--force", join(fx.clone, ".worktrees", "rd"));
  const r = await setup(["rd"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(fx.git(join(fx.clone, ".worktrees", "rd", DOCS), "rev-parse", "HEAD"), tip);
  assert.ok(r.result.warnings.some((w) => /restored docs branch rd from origin/.test(w)));
});

test("setup and adopt refuse unless docs/plans is git-ignored (D31)", async () => {
  writeFileSync(join(fx.clone, ".gitignore"), ".worktrees/\n");
  const msg = "docs/plans must be git-ignored in docs_repo mode (D31): add /docs/plans/ to .gitignore";
  const r = await setup(["np"]);
  assert.equal(r.code, 1);
  assert.equal(r.result.error, msg);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "np")), false);
  const outside = join(fx.root, "adopt-np");
  fx.git(fx.clone, "worktree", "add", outside, "-b", "anp", "origin/main");
  const r2 = await setup(["--adopt", outside]);
  assert.equal(r2.code, 1);
  assert.equal(r2.result.error, msg);
  assert.equal(readState(common(), "anp"), null);
});

test("a fresh branch name whose remote docs branch exists is refused before anything is created", async () => {
  const docs = join(fx.root, "docs-other");
  fx.git(fx.root, "clone", fx.docsRemote, docs);
  fx.git(docs, "switch", "-c", "lo");
  fx.git(docs, "commit", "--allow-empty", "-m", "docs: teammate");
  fx.git(docs, "push", "origin", "lo");
  const r = await setup(["lo"]);
  assert.equal(r.code, 1);
  assert.equal(r.result.error, "remote docs branch origin/lo already exists; pick another branch name, or delete that remote branch first");
  assert.equal(existsSync(join(fx.clone, ".worktrees", "lo")), false);
  assert.equal(spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/heads/lo"], { cwd: fx.clone }).status, 1);
  assert.equal(readState(common(), "lo"), null);
});

test("a worktree created from a ref that does not ignore docs/plans warns", async () => {
  fx.git(fx.clone, "switch", "-q", "-c", "old");
  writeFileSync(join(fx.clone, ".gitignore"), ".worktrees/\n");
  fx.git(fx.clone, "commit", "-q", "-am", "chore: old ignore");
  fx.git(fx.clone, "switch", "-q", "main");
  const r = await setup(["np2", "--from", "old"]);
  assert.equal(r.code, 0, r.text);
  const wt = join(fx.clone, ".worktrees", "np2");
  assert.ok(r.result.warnings.some((w) => w.includes("docs/plans") && w.includes(wt)), r.result.warnings.join("\n"));
  const ok = await setup(["np3"]);
  assert.ok(!ok.result.warnings.some((w) => w.includes("docs/plans")), ok.result.warnings.join("\n"));
});

test("adopt refuses the integration worktree path", async () => {
  const int = join(fx.clone, ".worktrees", "_integration");
  fx.git(fx.clone, "worktree", "add", int, "-b", "intb", "origin/main");
  const r = await setup(["--adopt", int]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /_integration/);
  assert.equal(readState(common(), "intb"), null);
});
