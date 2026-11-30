import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function makeFixture({ docsPath = "docs", base = "main", docsMain = "main" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "land-fx-")));
  const home = join(root, "home");
  mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${r.stderr || r.error}`);
    return r.stdout.trim();
  };

  const docsRemote = join(root, "docs-remote.git");
  const codeRemote = join(root, "code-remote.git");
  git(root, "init", "--bare", "-b", docsMain, docsRemote);
  git(root, "init", "--bare", "-b", base, codeRemote);

  const seedDocs = join(root, "seed-docs");
  git(root, "clone", docsRemote, seedDocs);
  git(seedDocs, "checkout", "-B", docsMain);
  writeFileSync(join(seedDocs, "README.md"), "docs\n");
  git(seedDocs, "add", "README.md");
  git(seedDocs, "commit", "-m", "docs: init");
  git(seedDocs, "push", "origin", docsMain);

  const seedCode = join(root, "seed-code");
  git(root, "clone", codeRemote, seedCode);
  git(seedCode, "checkout", "-B", base);
  writeFileSync(join(seedCode, ".gitignore"), ".worktrees/\n/docs/plans/\n");
  writeFileSync(join(seedCode, "app.txt"), "app\n");
  git(seedCode, "add", ".gitignore", "app.txt");
  git(seedCode, "submodule", "add", "-b", docsMain, docsRemote, docsPath);
  git(seedCode, "commit", "-m", "chore: init");
  git(seedCode, "push", "origin", base);

  const clone = join(root, "clone");
  git(root, "clone", "--recurse-submodules", codeRemote, clone);
  git(clone, "checkout", base);

  return { root, codeRemote, docsRemote, clone, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
