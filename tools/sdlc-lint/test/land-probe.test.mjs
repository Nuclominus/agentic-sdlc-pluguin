import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { runGit, gitCommonDir, mainWorktreeRoot, projectContext, isIgnored, isDirIgnored, gitVersion } from "../../../plugins/sdlc/tools/land/git.mjs";

let fx;
before(() => { fx = makeFixture(); mkdirSync(join(fx.clone, ".sdlc")); });
after(() => { fx?.cleanup(); });

function addWorktree(name) {
  const wt = join(fx.clone, ".worktrees", name);
  fx.git(fx.clone, "worktree", "add", "-b", name, wt, "origin/main");
  fx.git(wt, "submodule", "update", "--init");
  fx.git(join(wt, "docs"), "checkout", "-b", name);
  return wt;
}

function commitDocs(wt, file) {
  const d = join(wt, "docs");
  writeFileSync(join(d, file), `${file}\n`);
  fx.git(d, "add", file);
  fx.git(d, "commit", "-m", `docs: ${file}`);
  return fx.git(d, "rev-parse", "HEAD");
}

test("worktree submodule has its own object store", () => {
  const wt = addWorktree("t1");
  const sha = commitDocs(wt, "one.md");
  assert.equal(fx.git(join(wt, "docs"), "cat-file", "-t", sha), "commit");
  assert.notEqual(fx.git(join(wt, "docs"), "rev-parse", "--git-dir"), fx.git(join(fx.clone, "docs"), "rev-parse", "--git-dir"));
  assert.throws(() => fx.git(join(fx.clone, "docs"), "cat-file", "-e", sha));
});

test("local fetch from a worktree submodule", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  const sha = fx.git(join(wt, "docs"), "rev-parse", "HEAD");
  fx.git(join(fx.clone, "docs"), "fetch", join(wt, "docs"), "t1:refs/sdlc/land/t1");
  assert.equal(fx.git(join(fx.clone, "docs"), "rev-parse", "refs/sdlc/land/t1"), sha);
});

test("ignore=all scoped to one worktree", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  const t2 = addWorktree("t2");
  commitDocs(t2, "two.md");
  assert.equal(fx.git(wt, "status", "--porcelain"), "M docs");
  fx.git(fx.clone, "config", "extensions.worktreeConfig", "true");
  fx.git(wt, "config", "--worktree", "submodule.docs.ignore", "all");
  assert.equal(fx.git(wt, "status", "--porcelain"), "");
  assert.equal(fx.git(t2, "status", "--porcelain"), "M docs");
  assert.notEqual(runGit(["config", "--local", "--get", "submodule.docs.ignore"], { cwd: fx.clone }).stdout, "all");
});

test("add -A under ignore=all", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  const t2 = join(fx.clone, ".worktrees", "t2");
  fx.git(wt, "add", "-A");
  assert.equal(fx.git(wt, "diff", "--cached", "--name-only"), "");
  fx.git(t2, "add", "-A");
  assert.equal(fx.git(t2, "diff", "--cached", "--name-only"), "docs");
});

test("detached integration worktree while base is checked out", () => {
  assert.equal(fx.git(fx.clone, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  const int = join(fx.clone, ".worktrees", "_integration");
  fx.git(fx.clone, "fetch", "origin");
  fx.git(fx.clone, "worktree", "add", "--detach", int, "origin/main");
  fx.git(int, "config", "user.name", "Fixture");
  writeFileSync(join(int, "int.txt"), "x\n");
  fx.git(int, "add", "int.txt");
  fx.git(int, "commit", "-m", "chore: int");
  const head = fx.git(int, "rev-parse", "HEAD");
  fx.git(int, "push", "origin", "HEAD:main");
  assert.equal(fx.git(fx.clone, "ls-remote", "origin", "refs/heads/main").split(/\s/)[0], head);
});

test("mainWorktreeRoot resolves the main checkout from a linked worktree", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  assert.equal(mainWorktreeRoot(fx.clone), fx.clone);
  assert.equal(mainWorktreeRoot(wt), fx.clone);
  assert.equal(gitCommonDir(wt), join(fx.clone, ".git"));
});

test("project context resolves through the docs submodule of a linked worktree", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  const inside = join(wt, "docs");
  assert.notEqual(fx.git(inside, "rev-parse", "--git-common-dir"), join(fx.clone, ".git"));
  assert.equal(gitCommonDir(inside), join(fx.clone, ".git"));
  assert.equal(mainWorktreeRoot(inside), fx.clone);
  assert.deepEqual(projectContext(inside), { worktreeRoot: wt, mainRoot: fx.clone, commonDir: join(fx.clone, ".git") });
  assert.equal(projectContext(join(fx.clone, "docs")).worktreeRoot, fx.clone);
  assert.equal(projectContext(join(fx.root, "does-not-exist")).commonDir, "");
});

test("isDirIgnored sees a directory pattern before the directory exists", () => {
  assert.equal(isIgnored(fx.clone, ".worktrees-missing"), false);
  assert.equal(isIgnored(fx.clone, ".worktrees/t1"), true);
  assert.equal(isDirIgnored(fx.clone, ".worktrees"), true);
  assert.equal(isDirIgnored(fx.clone, ".worktrees/"), true);
  assert.equal(isDirIgnored(fx.clone, "not-ignored-dir"), false);
  const fresh = makeFixture();
  try {
    assert.ok(!existsSync(join(fresh.clone, ".worktrees")));
    assert.equal(isIgnored(fresh.clone, ".worktrees"), false);
    assert.equal(isDirIgnored(fresh.clone, ".worktrees"), true);
  } finally { fresh.cleanup(); }
});

test("isIgnored and runGit", () => {
  assert.equal(isIgnored(fx.clone, ".worktrees/t1"), true);
  assert.equal(isIgnored(fx.clone, "app.txt"), false);
  const bad = runGit(["nope-not-a-command"], { cwd: fx.clone });
  assert.notEqual(bad.code, 0);
  const missing = runGit(["status"], { cwd: join(fx.root, "does-not-exist") });
  assert.equal(missing.code, -1);
  assert.ok(missing.stderr.length > 0);
  const v = gitVersion();
  assert.equal(v.length, 3);
  assert.ok(v.every(Number.isInteger));
});

test("remove --force drops the worktree", () => {
  const wt = join(fx.clone, ".worktrees", "t1");
  fx.git(fx.clone, "worktree", "remove", "--force", wt);
  assert.ok(!existsSync(wt));
  assert.ok(!fx.git(fx.clone, "worktree", "list", "--porcelain").includes(wt));
});

test("project nested as a submodule of an outer repo resolves to the project, not the outer repo", () => {
  const outer = join(fx.root, "outer");
  mkdirSync(outer);
  fx.git(outer, "init", "-b", "main");
  fx.git(outer, "commit", "--allow-empty", "-m", "init");
  fx.git(outer, "submodule", "add", fx.codeRemote, "proj");
  const proj = join(outer, "proj");
  mkdirSync(join(proj, ".sdlc"));
  fx.git(proj, "submodule", "update", "--init");
  assert.equal(fx.git(join(proj, "docs"), "rev-parse", "--show-toplevel"), join(proj, "docs"));
  assert.equal(projectContext(proj).worktreeRoot, proj);
  assert.equal(projectContext(join(proj, "docs")).worktreeRoot, proj);
  assert.equal(gitCommonDir(proj), fx.git(proj, "rev-parse", "--absolute-git-dir"));
});

test("a plain repo without .sdlc resolves to itself", () => {
  const plain = join(fx.root, "plain");
  mkdirSync(plain);
  fx.git(plain, "init", "-b", "main");
  assert.equal(projectContext(plain).worktreeRoot, plain);
  assert.equal(projectContext(plain).mainRoot, plain);
});
