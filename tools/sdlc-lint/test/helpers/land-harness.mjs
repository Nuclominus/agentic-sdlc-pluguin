import { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./git-fixture.mjs";
import { run as setupRun } from "../../../../plugins/sdlc/tools/land/setup.mjs";
import { run as landRun } from "../../../../plugins/sdlc/tools/land/land.mjs";
import { run as retireRun } from "../../../../plugins/sdlc/tools/land/retire.mjs";
import { run as markRun } from "../../../../plugins/sdlc/tools/land/mark.mjs";
import { readState, writeState } from "../../../../plugins/sdlc/tools/land/state.mjs";

export const CLI = fileURLToPath(new URL("../../../../plugins/sdlc/tools/land/cli.mjs", import.meta.url));
export const DOCS = "docs-site";

const ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
};

export function landHarness() {
  let current;
  const saved = {};
  beforeEach(() => {
    current = makeFixture({ docsPath: DOCS });
    for (const [k, v] of Object.entries({ ...ENV, HOME: join(current.root, "home") })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    mkdirSync(join(current.clone, ".sdlc"), { recursive: true });
    writeFileSync(join(current.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    current.cleanup();
  });

  const fx = new Proxy({}, { get: (_, k) => current[k] });
  const ctx = (verb) => ({ cwd: fx.clone, json: false, verb });
  const common = () => join(fx.clone, ".git");
  const wtOf = (b) => join(fx.clone, ".worktrees", b.replaceAll("/", "-"));
  const codeR = (...a) => fx.git(fx.root, "--git-dir", fx.codeRemote, ...a);
  const docsR = (...a) => fx.git(fx.root, "--git-dir", fx.docsRemote, ...a);

  function commitFile(dir, file, body, msg) {
    writeFileSync(join(dir, file), body);
    fx.git(dir, "add", file);
    fx.git(dir, "commit", "-m", msg);
    return fx.git(dir, "rev-parse", "HEAD");
  }

  const setup = (args) => setupRun(args, ctx("setup"));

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

  return {
    fx, common, wtOf, codeR, docsR, commitFile, setup, prepared, otherClone, pushUnrelated,
    land: (args) => landRun(args, ctx("land")),
    cleanup: (args) => retireRun(args, ctx("cleanup")),
    abandon: (args) => retireRun(args, ctx("abandon")),
    mark: (args) => markRun(args, ctx("mark")),
    remoteRefs: () => ({ code: codeR("for-each-ref"), docs: docsR("for-each-ref") }),
    path: (b) => readState(common(), b).history.map((h) => h.to),
    isAncestor: (gitDir, a, b) => spawnSync("git", ["--git-dir", gitDir, "merge-base", "--is-ancestor", a, b]).status === 0,
    docsMergeCount: (b) => docsR("rev-list", "--merges", "--grep", `Merge docs branch '${b}'`, "main").split("\n").filter(Boolean).length,
  };
}
