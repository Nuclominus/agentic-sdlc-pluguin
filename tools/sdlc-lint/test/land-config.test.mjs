import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { loadDocsRepoConfig } from "../../../plugins/sdlc/tools/land/config.mjs";

function withConfig(yaml, docsPath = "docs-site") {
  const fx = makeFixture({ docsPath });
  if (yaml != null) {
    mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
    writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), yaml);
  }
  return fx;
}
const load = (yaml, docsPath) => {
  const fx = withConfig(yaml, docsPath);
  try { return loadDocsRepoConfig(fx.clone); } finally { fx.cleanup(); }
};

test("no config file -> disabled, no warnings", () => {
  assert.deepEqual(load(null), { enabled: false, warnings: [] });
});

test("absent docs_repo key -> disabled, no warnings", () => {
  assert.deepEqual(load("skip_phases:\n  - security\n"), { enabled: false, warnings: [] });
});

test("defaults applied", () => {
  const c = load("docs_repo:\n  path: docs-site\n");
  assert.equal(c.enabled, true);
  assert.equal(c.path, "docs-site");
  assert.equal(c.mainBranch, "main");
  assert.equal(c.remote, "origin");
  assert.equal(c.worktreesDir, ".worktrees");
  assert.equal(c.baseBranch, "main");
  assert.equal(c.submoduleName, "docs-site");
  assert.equal(c.runsArchive, "sdlc/runs");
});

test("runs_archive is read and normalised", () => {
  assert.equal(load("docs_repo:\n  path: docs-site\nruns_archive: ./archive/runs/\n").runsArchive, "archive/runs");
});

test("runs_archive_max_file_mb defaults to 10 and reads an explicit value; 0 means no limit", () => {
  assert.equal(load("docs_repo:\n  path: docs-site\n").runsArchiveMaxFileMb, 10);
  assert.equal(load("docs_repo:\n  path: docs-site\nruns_archive_max_file_mb: 25\n").runsArchiveMaxFileMb, 25);
  assert.equal(load("docs_repo:\n  path: docs-site\nruns_archive_max_file_mb: 0.5\n").runsArchiveMaxFileMb, 0.5);
  const off = load("docs_repo:\n  path: docs-site\nruns_archive_max_file_mb: 0\n");
  assert.equal(off.runsArchiveMaxFileMb, 0);
  assert.deepEqual(off.warnings, []);
});

for (const v of ["-1", "big", "''", "[1]"]) {
  test(`runs_archive_max_file_mb ${v} warns and falls back to 10, docs_repo stays enabled`, () => {
    const c = load(`docs_repo:\n  path: docs-site\nruns_archive_max_file_mb: ${v}\n`);
    assert.equal(c.enabled, true);
    assert.equal(c.runsArchiveMaxFileMb, 10);
    assert.match(c.warnings.join("\n"), /runs_archive_max_file_mb/);
  });
}

for (const v of ["../runs", "/abs/runs", "a/../b", "-runs", "a/-b", ".", "''", "a b", "a/x.lock"]) {
  test(`runs_archive rejected: ${v}`, () => {
    const c = load(`docs_repo:\n  path: docs-site\nruns_archive: ${v}\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /runs_archive/);
  });
}

test("explicit values win over defaults and symbolic-ref", () => {
  const c = load("docs_repo:\n  path: ./docs-site/\n  main_branch: trunk\n  remote: upstream\nworktrees_dir: wt\nbase_branch: dev\n");
  assert.equal(c.enabled, true);
  assert.equal(c.path, "docs-site");
  assert.equal(c.mainBranch, "trunk");
  assert.equal(c.remote, "upstream");
  assert.equal(c.worktreesDir, "wt");
  assert.equal(c.baseBranch, "dev");
});

test("base_branch defaults from origin/HEAD", () => {
  const fx = makeFixture({ docsPath: "docs-site", base: "develop" });
  try {
    mkdirSync(join(fx.clone, ".sdlc"));
    writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs-site\n");
    assert.equal(loadDocsRepoConfig(fx.clone).baseBranch, "develop");
  } finally { fx.cleanup(); }
});

for (const p of ["docs", ".", "docs/plans/x", "docs/plans", "./docs/"]) {
  test(`docs/plans overlap rejected: ${p}`, () => {
    const c = load(`docs_repo:\n  path: ${p}\n`, "docs");
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /docs\/plans/);
  });
}

test("path missing rejected", () => {
  const c = load("docs_repo:\n  main_branch: main\n");
  assert.equal(c.enabled, false);
  assert.equal(c.warnings.length, 1);
});

test("path not in .gitmodules rejected", () => {
  const c = load("docs_repo:\n  path: other\n");
  assert.equal(c.enabled, false);
  assert.match(c.warnings.join("\n"), /\.gitmodules/);
});

for (const w of ["../wt", "/abs/wt", ".."]) {
  test(`worktrees_dir rejected: ${w}`, () => {
    const c = load(`docs_repo:\n  path: docs-site\nworktrees_dir: ${w}\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /worktrees_dir/);
  });
}

test("docs_repo not a mapping -> disabled with warning", () => {
  const c = load("docs_repo: nope\n");
  assert.equal(c.enabled, false);
  assert.equal(c.warnings.length, 1);
});

test("unparseable YAML -> disabled with warning naming the file", () => {
  const c = load("docs_repo: [unclosed\n  - : :\n\t bad");
  assert.equal(c.enabled, false);
  assert.match(c.warnings.join("\n"), /sdlc\.local\.yaml/);
});

const bad = [
  ["non-string", "[a, b]"],
  ["empty", '""'],
  ["leading dash", "--upload-pack=x"],
];
for (const [label, v] of bad) {
  test(`docs_repo.main_branch ${label} -> disabled naming the key`, () => {
    const c = load(`docs_repo:\n  path: docs-site\n  main_branch: ${v}\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /main_branch/);
  });
  test(`docs_repo.remote ${label} -> disabled naming the key`, () => {
    const c = load(`docs_repo:\n  path: docs-site\n  remote: ${v}\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /remote/);
  });
  test(`base_branch ${label} -> disabled naming the key`, () => {
    const c = load(`docs_repo:\n  path: docs-site\nbase_branch: ${v}\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /base_branch/);
  });
}

test("ref-unsafe shapes rejected", () => {
  for (const v of ["a..b", "a/", "x.lock", "a b"]) {
    const c = load(`docs_repo:\n  path: docs-site\nbase_branch: "${v}"\n`);
    assert.equal(c.enabled, false, v);
  }
});

for (const v of ["-x", "a/-b", "--opt"]) {
  test(`docs_repo.path with a leading '-' segment rejected: ${v}`, () => {
    const c = load(`docs_repo:\n  path: "${v}"\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /docs_repo\.path/);
    assert.match(c.warnings.join("\n"), /'-'/);
  });
  test(`worktrees_dir with a leading '-' segment rejected: ${v}`, () => {
    const c = load(`docs_repo:\n  path: docs-site\nworktrees_dir: "${v}"\n`);
    assert.equal(c.enabled, false);
    assert.match(c.warnings.join("\n"), /worktrees_dir/);
    assert.match(c.warnings.join("\n"), /'-'/);
  });
}

test("base_branch derived from origin/HEAD gives no warning; the main fallback warns", () => {
  const fx = makeFixture({ docsPath: "docs-site" });
  try {
    mkdirSync(join(fx.clone, ".sdlc"));
    writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs-site\n");
    const derived = loadDocsRepoConfig(fx.clone);
    assert.equal(derived.baseBranch, "main");
    assert.deepEqual(derived.warnings, []);
    fx.git(fx.clone, "remote", "set-head", "origin", "-d");
    const fallback = loadDocsRepoConfig(fx.clone);
    assert.equal(fallback.enabled, true);
    assert.equal(fallback.baseBranch, "main");
    assert.match(fallback.warnings.join("\n"), /base_branch/);
    assert.match(fallback.warnings.join("\n"), /defaulted to main/);
  } finally { fx.cleanup(); }
});

test("an explicit base_branch never warns about the fallback", () => {
  const c = load("docs_repo:\n  path: docs-site\nbase_branch: dev\n");
  assert.deepEqual(c.warnings, []);
});

test("landing defaults to the local mode with merge commits", () => {
  const c = load("docs_repo:\n  path: docs-site\n");
  assert.deepEqual(c.landing, { mode: "local", mergeMethod: "merge" });
  assert.deepEqual(c.warnings, []);
});

test("landing pr mode with a squash merge method", () => {
  const c = load("docs_repo:\n  path: docs-site\nlanding:\n  mode: pr\n  merge_method: squash\n");
  assert.deepEqual(c.landing, { mode: "pr", mergeMethod: "squash" });
});

test("landing pr-docs-first mode (ADR-0049)", () => {
  const c = load("docs_repo:\n  path: docs-site\nlanding:\n  mode: pr-docs-first\n  merge_method: squash\n");
  assert.deepEqual(c.landing, { mode: "pr-docs-first", mergeMethod: "squash" });
  assert.deepEqual(c.warnings, []);
});

test("an unknown landing mode warns and falls back to local", () => {
  const c = load("docs_repo:\n  path: docs-site\nlanding:\n  mode: github\n");
  assert.equal(c.enabled, true);
  assert.deepEqual(c.landing, { mode: "local", mergeMethod: "merge" });
  assert.match(c.warnings.join("\n"), /landing\.mode 'github' must be one of local, pr, pr-docs-first/);
});

test("an unknown merge method warns and falls back to merge", () => {
  const c = load("docs_repo:\n  path: docs-site\nlanding:\n  mode: pr\n  merge_method: octopus\n");
  assert.deepEqual(c.landing, { mode: "pr", mergeMethod: "merge" });
  assert.match(c.warnings.join("\n"), /landing\.merge_method 'octopus'/);
});

test("landing nested under docs_repo is ignored with a warning that names the local fallback", () => {
  const c = load("docs_repo:\n  path: docs-site\n  landing:\n    mode: pr\n");
  assert.equal(c.enabled, true);
  assert.deepEqual(c.landing, { mode: "local", mergeMethod: "merge" });
  assert.equal(c.warnings.length, 1);
  assert.match(c.warnings[0], /^docs_repo\.landing is ignored: landing is a top-level key/);
  assert.match(c.warnings[0], /; landing mode in effect: local \(land merges and pushes straight to the base branches/);
});

test("nested landing next to a top-level one: the top-level one applies, still warned", () => {
  const c = load("docs_repo:\n  path: docs-site\n  landing:\n    mode: local\nlanding:\n  mode: pr\n");
  assert.deepEqual(c.landing, { mode: "pr", mergeMethod: "merge" });
  assert.match(c.warnings.join("\n"), /docs_repo\.landing is ignored: .*; landing mode in effect: pr$/m);
});

test("nested landing next to an invalid top-level one names the local fallback, not the top-level mode", () => {
  const c = load("docs_repo:\n  path: docs-site\n  landing:\n    mode: pr\nlanding: pr\n");
  assert.deepEqual(c.landing, { mode: "local", mergeMethod: "merge" });
  assert.match(c.warnings.join("\n"), /docs_repo\.landing is ignored: .*; landing mode in effect: local \(/);
  assert.match(c.warnings.join("\n"), /landing in \.sdlc\/sdlc\.local\.yaml must be a mapping/);
});

for (const k of ["worktrees_dir: .wt", "base_branch: develop", "runs_archive: sdlc/runs", "runs_archive_max_file_mb: 5"]) {
  const key = k.split(":")[0];
  test(`${key} nested under docs_repo warns that it belongs at the top level`, () => {
    const c = load(`docs_repo:\n  path: docs-site\n  ${k}\n`);
    assert.equal(c.enabled, true);
    assert.deepEqual(c.warnings, [`docs_repo.${key} is ignored: ${key} is a top-level key of .sdlc/sdlc.local.yaml, a sibling of docs_repo — move it out of docs_repo`]);
  });
}

test("an unknown key under docs_repo warns; known keys do not", () => {
  assert.deepEqual(load("docs_repo:\n  path: docs-site\n  main_branch: main\n  remote: origin\n").warnings, []);
  const c = load("docs_repo:\n  path: docs-site\n  mainbranch: trunk\n");
  assert.deepEqual(c.warnings, ["docs_repo.mainbranch is not a docs_repo key (known: path, main_branch, remote); ignored"]);
});

test("a misplaced key is reported even when docs_repo is disabled for another reason", () => {
  const c = load("docs_repo:\n  landing:\n    mode: pr\n");
  assert.equal(c.enabled, false);
  assert.deepEqual(c.warnings, [
    "docs_repo.landing is ignored: landing is a top-level key of .sdlc/sdlc.local.yaml, a sibling of docs_repo — move it out of docs_repo",
    "docs_repo.path is missing — docs_repo disabled",
  ]);
});
