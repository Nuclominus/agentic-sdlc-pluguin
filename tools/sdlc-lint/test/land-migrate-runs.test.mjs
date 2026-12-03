import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { seedLegacyLayout, publishLegacyRuns } from "./helpers/legacy-layout.mjs";
import { run as migrateVerb, migrateRuns } from "../../../plugins/sdlc/tools/land/migrate-runs.mjs";
import { VERBS } from "../../../plugins/sdlc/tools/land/cli.mjs";
import { acquireLock } from "../../../plugins/sdlc/tools/land/lock.mjs";
import { parseYaml } from "../../../plugins/sdlc/tools/resolve/yaml.mjs";

const VAULT = ".obsidian-vault";
let fx;
let L;
const saved = {};

beforeEach(() => {
  fx = makeFixture({ docsPath: VAULT });
  const env = {
    HOME: join(fx.root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${VAULT}\n`);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fx.cleanup();
});

const migrate = (args, cwd = fx.clone) => migrateVerb(args, { cwd, json: false, verb: "migrate-runs" });
const docsR = (...a) => fx.git(fx.root, "--git-dir", fx.docsRemote, ...a);
const codeR = (...a) => fx.git(fx.root, "--git-dir", fx.codeRemote, ...a);
const onMain = (p) => docsR("show", `main:${p}`);
const hasOnMain = (p) => {
  try {
    docsR("cat-file", "-e", `main:${p}`);
    return true;
  } catch {
    return false;
  }
};
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const frontmatter = (md) => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(`${md}\n`)[1]);
const integration = () => join(fx.clone, ".worktrees", "_integration");
const snapshot = () => ({
  docs: docsR("rev-parse", "main"),
  code: codeR("rev-parse", "main"),
  head: fx.git(fx.clone, "rev-parse", "HEAD"),
  status: fx.git(fx.clone, "status", "--porcelain"),
});

test("migrate-runs is a registered verb", () => {
  assert.equal(VERBS["migrate-runs"], "migrate-runs.mjs");
});

test("--dry-run changes nothing and lists every move", async () => {
  L = seedLegacyLayout(fx, VAULT);
  const before = snapshot();
  for (const args of [["--dry-run"], []]) {
    const r = await migrate(args);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.result.apply, false);
    assert.equal(r.result.source, "pipeline");
    assert.deepEqual(r.result.moves.map((m) => [m.from, m.to]), [
      ["pipeline/add-billing", "sdlc/runs/2026-10-05-add-billing"],
      ["pipeline/fix-crash", "sdlc/runs/2026-09-12-fix-crash"],
    ]);
    assert.deepEqual(r.result.moves.map((m) => m.date_source), ["telemetry", "commit"]);
    assert.deepEqual(r.result.moves.map((m) => m.journal_entries), [1, 1]);
    assert.equal(r.result.journal.action, "remove");
    assert.equal(r.result.code_repo.action, "remove-symlink");
    assert.deepEqual(r.result.worktrees.replace.map((w) => w.worktree), [L.wtLegacy]);
    assert.deepEqual(r.result.worktrees.skipped.map((w) => w.worktree), [L.wtDirty]);
    assert.match(r.text, /move pipeline\/add-billing -> sdlc\/runs\/2026-10-05-add-billing/);
    assert.match(r.text, /move pipeline\/fix-crash -> sdlc\/runs\/2026-09-12-fix-crash/);
    assert.match(r.text, /docs\/plans symlink/);
    assert.match(r.text, /--apply/);
    assert.doesNotMatch(r.text, /not archived/);
  }
  assert.deepEqual(snapshot(), before);
  assert.ok(isLink(join(fx.clone, "docs", "plans")));
  assert.ok(isLink(join(L.wtLegacy, VAULT)));
  assert.equal(existsSync(integration()), false);
});

test("--dry-run and --apply together is a usage error", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  assert.equal((await migrate(["--dry-run", "--apply"])).code, 2);
  assert.equal((await migrate(["extra"])).code, 2);
});

test("runs moved to sdlc/runs/<date>-<slug> with run.md", async () => {
  seedLegacyLayout(fx, VAULT);
  const before = docsR("rev-parse", "main");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.pushed, true);
  assert.equal(docsR("rev-parse", "main^"), before, "exactly one docs commit");
  assert.equal(r.result.commit, docsR("rev-parse", "main"));
  const status = docsR("show", "--no-renames", "--name-status", "--format=", "main").split("\n");
  assert.ok(status.includes("A\tsdlc/runs/2026-10-05-add-billing/01-analysis.md"), "copy is added");
  assert.ok(status.includes("D\tpipeline/add-billing/01-analysis.md"), "source is removed in the same commit");
  const fm = frontmatter(onMain("sdlc/runs/2026-10-05-add-billing/run.md"));
  assert.equal(fm.slug, "add-billing");
  assert.equal(String(fm.date), "2026-10-05");
  assert.equal(fm.status, "migrated");
  assert.equal(fm.phases, 2);
  assert.equal(String(frontmatter(onMain("sdlc/runs/2026-09-12-fix-crash/run.md")).date), "2026-09-12");
  assert.equal(onMain("sdlc/runs/2026-10-05-add-billing/01-analysis.md"), "facts of add-billing");
  assert.ok(hasOnMain("sdlc/runs/2026-10-05-add-billing/_telemetry.json"));
  assert.ok(hasOnMain("sdlc/runs/2026-09-12-fix-crash/02-dev.md"));
  for (const p of [".checkpoint/_sealed", "report.html", "assets/flow.txt"]) {
    assert.ok(hasOnMain(`sdlc/runs/2026-10-05-add-billing/${p}`), `${p} moves with the run`);
    assert.equal(hasOnMain(`pipeline/add-billing/${p}`), false);
  }
  assert.equal(hasOnMain("pipeline/add-billing"), false);
  assert.equal(hasOnMain("pipeline/fix-crash"), false);
  assert.match(docsR("log", "-1", "--format=%s", "main"), /^docs\(runs\): migrate 2 legacy runs from pipeline$/);
});

test("journal entries folded into run.md", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  const billing = onMain("sdlc/runs/2026-10-05-add-billing/run.md");
  assert.match(billing, /Added billing: repository and paywall screen\./);
  assert.match(billing, /3m 07s/);
  assert.doesNotMatch(billing, /Fixed the crash/);
  assert.match(onMain("sdlc/runs/2026-09-12-fix-crash/run.md"), /Fixed the crash on launch\./);
  assert.equal(hasOnMain("pipeline/_journal.md"), false, "a fully folded journal is removed");
  assert.match(onMain("sdlc/_journal.md"), /```dataview/);
});

test("a journal entry without a run keeps the legacy journal", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, { "pipeline/_journal.md": "## 2026-08-01 · gone-run\nA run whose dir was deleted.\n\n---\n" });
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.journal.action, "keep");
  assert.deepEqual(r.result.journal.unmatched, ["gone-run"]);
  assert.equal(hasOnMain("pipeline/_journal.md"), false);
  assert.match(onMain("sdlc/_journal-legacy.md"), /gone-run/, "the kept journal moves beside the archive under a name that does not clash with the Dataview note");
  assert.match(onMain("sdlc/_journal.md"), /```dataview/);
});

const NOTES = {
  "pipeline/_index.md": "# Plans index\n\n| [add-billing](add-billing/) | [fix-crash](fix-crash/02-dev.md) |\n\nSee [journal](_journal.md).\n",
  "pipeline/_briefs/next-idea.md": "Builds on [the crash fix](../fix-crash/02-dev.md).\n",
  "pipeline/_model-enforcement.log": "2026-10-05 add-billing ok\n",
  "modules/billing.md": [
    "# Billing",
    "Analysis: [[pipeline/add-billing/01-analysis|BA]] and ![[pipeline/add-billing/assets/flow.txt]].",
    "Evidence: `pipeline/fix-crash/02-dev.md`; historic `docs/plans/fix-crash/02-dev.md`.",
    "Broken before: [[pipeline/never-existed/x]].",
    "```",
    "[[pipeline/add-billing/01-analysis]]",
    "```",
    "",
  ].join("\n"),
  "sdlc-moc.md": "Runs live in [`pipeline/`](pipeline/); the [index](pipeline/_index.md#runs).\n",
  "audit/q3.md": "Shortest path: [[add-billing/01-analysis|analysis]].\n",
};

test("--apply moves the non-run rest beside the archive, so the legacy dir disappears", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, NOTES);
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.result.relocations, [
    { from: "pipeline/_briefs", to: "sdlc/_briefs" },
    { from: "pipeline/_index.md", to: "sdlc/_index.md" },
    { from: "pipeline/_model-enforcement.log", to: "sdlc/_model-enforcement.log" },
  ]);
  assert.equal(docsR("ls-tree", "--name-only", "main", "pipeline/"), "", "nothing is left in the legacy dir");
  assert.equal(onMain("sdlc/_model-enforcement.log"), "2026-10-05 add-billing ok");
  assert.match(docsR("log", "-1", "--format=%s", "main"), /^docs\(runs\): migrate 2 legacy runs from pipeline$/);
});

test("--apply rewrites the links into the legacy dir in the same commit; fences, docs/plans paths and dead links stay", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, NOTES);
  const before = docsR("rev-parse", "main");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("rev-parse", "main^"), before, "moves and link rewrites are one commit");
  assert.equal(onMain("modules/billing.md"), [
    "# Billing",
    "Analysis: [[sdlc/runs/2026-10-05-add-billing/01-analysis|BA]] and ![[sdlc/runs/2026-10-05-add-billing/assets/flow.txt]].",
    "Evidence: `sdlc/runs/2026-09-12-fix-crash/02-dev.md`; historic `docs/plans/fix-crash/02-dev.md`.",
    "Broken before: [[pipeline/never-existed/x]].",
    "```",
    "[[pipeline/add-billing/01-analysis]]",
    "```",
  ].join("\n"));
  assert.equal(onMain("sdlc/_index.md"),
    "# Plans index\n\n| [add-billing](runs/2026-10-05-add-billing/) | [fix-crash](runs/2026-09-12-fix-crash/02-dev.md) |\n\nSee [journal](_journal.md).");
  assert.equal(onMain("sdlc/_briefs/next-idea.md"), "Builds on [the crash fix](../runs/2026-09-12-fix-crash/02-dev.md).");
  assert.equal(onMain("sdlc-moc.md"), "Runs live in [`pipeline/`](pipeline/); the [index](sdlc/_index.md#runs).");
  assert.equal(onMain("audit/q3.md"), "Shortest path: [[2026-10-05-add-billing/01-analysis|analysis]].", "a partial wikilink without the source name is found and rewritten");
  assert.deepEqual(r.result.links.unresolved.map((u) => [u.path, u.target]).sort(), [
    ["modules/billing.md", "pipeline/never-existed/x"],
    ["sdlc-moc.md", "pipeline/"],
  ]);
  assert.deepEqual(r.result.links.hints, ["sdlc-moc.md", "sdlc/_index.md"]);
});

test("the dry run prints the relocations, the link rewrites, the dead links, the hints and the code repo's mentions; nothing changes", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, NOTES);
  writeFileSync(join(fx.clone, "CLAUDE.md"), `Run records: ${VAULT}/pipeline/<slug>/ and ${VAULT}/pipeline/_index.md\n`);
  fx.git(fx.clone, "add", "CLAUDE.md");
  fx.git(fx.clone, "commit", "-q", "-m", "docs: mention the run dir");
  const before = snapshot();
  const r = await migrate(["--dry-run"]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(snapshot(), before);
  assert.match(r.text, /^move pipeline\/_index\.md -> sdlc\/_index\.md \(not a run/m);
  assert.match(r.text, /^rewrite \d+ links in \d+ files to the new paths$/m);
  assert.match(r.text, /^  modules\/billing\.md: 3$/m);
  assert.match(r.text, /^unresolved: sdlc-moc\.md -> pipeline\/ /m);
  assert.match(r.text, /^hint: sdlc\/_index\.md describes the legacy pipeline layout/m);
  assert.match(r.text, /^code repo: CLAUDE\.md names \.obsidian-vault\/pipeline on 1 line; not changed$/m);
  assert.doesNotMatch(r.text, /^leave /m);
});

test("--apply retargets a tracked symlink that leaves its run or points into the legacy dir; one inside its run stays as it is", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, {
    ...NOTES,
    "pipeline/add-billing/brief": { symlink: "../_briefs/next-idea.md" },
    "pipeline/add-billing/latest": { symlink: "assets/flow.txt" },
    "modules/flow": { symlink: "../pipeline/add-billing/assets/flow.txt" },
    "pipeline/add-billing/cache": { symlink: "../../.cache/billing" },
    "plans": { symlink: "pipeline" },
    "pipeline/fix-crash/run.md": { symlink: "../_index.md" },
  });
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(onMain("sdlc/runs/2026-10-05-add-billing/brief"), "../../_briefs/next-idea.md");
  assert.equal(onMain("sdlc/runs/2026-10-05-add-billing/latest"), "assets/flow.txt");
  assert.equal(onMain("modules/flow"), "../sdlc/runs/2026-10-05-add-billing/assets/flow.txt");
  assert.equal(onMain("sdlc/runs/2026-10-05-add-billing/cache"), "../../../.cache/billing", "an untracked target outside the source keeps resolving");
  assert.equal(onMain("plans"), "pipeline", "a link to the legacy dir itself is left as written");
  assert.deepEqual(r.result.links.symlinks.map((x) => x.path).sort(), ["modules/flow", "sdlc/runs/2026-10-05-add-billing/brief", "sdlc/runs/2026-10-05-add-billing/cache"]);
  assert.ok(r.result.links.unresolved.some((u) => u.path === "plans" && u.target === "pipeline"), "and reported");
  assert.match(onMain("sdlc/runs/2026-09-12-fix-crash/run.md"), /^# Run fix-crash$/m, "a legacy run.md symlink is replaced by the generated run.md, never planned as a retarget");
});

test("a partial wikilink that starts below a run is scanned, so an ambiguous one is reported", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, { "pipeline/fix-crash/assets/flow.txt": "flow too\n", "modules/flow.md": "Flow: ![[assets/flow.txt]].\n" });
  const r = await migrate(["--dry-run"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.result.links.unresolved.some((u) => u.path === "modules/flow.md" && u.target === "assets/flow.txt"), r.text);
});

test("a migrated run.md lists the run's artifacts; .checkpoint stays out of the list", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  const md = onMain("sdlc/runs/2026-10-05-add-billing/run.md");
  const section = /## Artifacts\n\n([\s\S]*?)\n\n/.exec(md)?.[1];
  assert.equal(section, ["- [01-analysis.md](01-analysis.md)", "- [_telemetry.json](_telemetry.json)", "- [report.html](report.html)", "- `assets/` — 1 file"].join("\n"));
});

test("symlink docs/plans removed from code repo", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const before = snapshot();
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(fx.git(fx.clone, "ls-files", "--", "docs/plans"), "");
  assert.equal(isLink(join(fx.clone, "docs", "plans")), false);
  assert.equal(fx.git(fx.clone, "rev-parse", "HEAD^"), before.head, "one local commit");
  assert.equal(r.result.code_commit, fx.git(fx.clone, "rev-parse", "HEAD"));
  assert.equal(fx.git(fx.clone, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(codeR("rev-parse", "main"), before.code, "never pushed");
  fx.git(fx.clone, "check-ignore", "-q", "docs/plans/");
  assert.equal(fx.git(fx.clone, "status", "--porcelain", "--untracked-files=no"), "");
  assert.match(r.text, /not pushed/);
  assert.equal(fx.git(fx.clone, "show", "--name-only", "--format=", "HEAD"), "docs/plans", "the commit carries only the symlink");
});

test("--apply refuses a dirty main checkout before any change", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  writeFileSync(join(fx.clone, "app.txt"), "dirty\n");
  const before = snapshot();
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /uncommitted changes/);
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(integration()), false);
  const dry = await migrate([]);
  assert.equal(dry.code, 0, dry.text);
  assert.equal(dry.result.code_repo.action, "blocked");
});

test("worktree symlinked submodule replaced by a real checkout", async () => {
  L = seedLegacyLayout(fx, VAULT);
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  const vault = join(L.wtLegacy, VAULT);
  assert.equal(isLink(vault), false);
  assert.ok(lstatSync(vault).isDirectory());
  assert.equal(fx.git(vault, "rev-parse", "--show-toplevel"), vault);
  assert.ok(existsSync(join(vault, "README.md")));
  assert.deepEqual(r.result.worktrees.replaced.map((w) => w.worktree), [L.wtLegacy]);
  assert.ok(isLink(join(L.wtDirty, VAULT)), "a dirty worktree is left alone");
  assert.deepEqual(r.result.worktrees.skipped.map((w) => [w.worktree, w.reason]), [[L.wtDirty, "uncommitted changes"]]);
  assert.equal(readFileSync(join(L.wtDirty, "app.txt"), "utf8"), "uncommitted change\n");
  assert.match(r.text, /skipped .*feat-dirty.*uncommitted changes/);
  assert.match(r.text, /submodule update --init -- \.obsidian-vault/);
  assert.match(r.text, /migrate-runs --from pipeline --apply/);
});

test("idempotent second run", async () => {
  L = seedLegacyLayout(fx, VAULT);
  const first = await migrate(["--apply"]);
  assert.equal(first.code, 0, first.text);
  const after = snapshot();
  for (const args of [["--apply"], ["--apply", "--from", "pipeline"]]) {
    const again = await migrate(args);
    assert.equal(again.code, 0, again.text);
    assert.deepEqual(again.result.moves ?? [], []);
    assert.equal(again.result.pushed ?? false, false);
    assert.deepEqual(snapshot(), after);
  }
});

test("--from overrides detection", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, {
    "old-plans/old-run": { telemetry: { task_slug: "old-run", started_at: "2025-03-01T00:00:00Z" }, files: { "01-analysis.md": "old\n" } },
  });
  const dry = await migrate(["--from", "old-plans"]);
  assert.equal(dry.code, 0, dry.text);
  assert.equal(dry.result.source, "old-plans");
  assert.deepEqual(dry.result.moves.map((m) => m.to), ["sdlc/runs/2025-03-01-old-run"]);
  const r = await migrate(["--from", "old-plans", "--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(hasOnMain("sdlc/runs/2025-03-01-old-run/run.md"));
  assert.equal(hasOnMain("old-plans/old-run"), false);
  assert.ok(hasOnMain("pipeline/add-billing/01-analysis.md"), "the detected source is untouched");
});

test("--from must stay inside the docs repo and outside the run archive", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  for (const bad of ["../x", "/abs", "a/../../x", "sdlc/runs", "sdlc/runs/x", "-x", ".", "sdlc"]) {
    const r = await migrate([`--from=${bad}`]);
    assert.equal(r.code, 1, `--from ${bad}`);
  }
});

test("no symlink and no --from → no-op", async () => {
  seedLegacyLayout(fx, VAULT, { symlink: false, worktrees: false });
  const before = snapshot();
  for (const args of [[], ["--apply"]]) {
    const r = await migrate(args);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.result.noop, true);
    assert.match(r.text, /nothing to migrate/);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(integration()), false);
});

test("a docs/plans symlink that leaves the docs repo is refused", async () => {
  seedLegacyLayout(fx, VAULT, { symlink: false, worktrees: false });
  mkdirSync(join(fx.clone, "elsewhere"));
  mkdirSync(join(fx.clone, "docs"), { recursive: true });
  fx.git(fx.clone, "config", "core.symlinks", "true");
  const { symlinkSync } = await import("node:fs");
  symlinkSync("../elsewhere", join(fx.clone, "docs", "plans"));
  const r = await migrate([]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /outside the docs repo/);
});

test("--apply with the merge lock held exits 3 and changes nothing", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const before = snapshot();
  const lock = acquireLock(join(fx.clone, ".git"), { branch: "feat/busy", waitSec: 0 });
  assert.ok(lock.ok);
  try {
    const r = await migrate(["--apply", "--wait", "0"]);
    assert.equal(r.code, 3);
    assert.equal(r.result.holder.branch, "feat/busy");
  } finally {
    lock.release();
  }
  assert.deepEqual(snapshot(), before);
});

const journalOnMain = (body) => publishLegacyRuns(fx, { "pipeline/_journal.md": body });

test("a journal heading that does not parse keeps the legacy journal", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  journalOnMain([
    "# SDLC Run Journal", "",
    "## 2026-10-05 · add-billing", "Added billing.", "", "---", "",
    "## 2026-09-12 – fix-crash", "Heading with an en dash.", "", "---", "",
  ].join("\n"));
  const dry = await migrate([]);
  assert.equal(dry.result.journal.action, "keep");
  assert.equal(dry.result.journal.unparsed, 2, "the deviating heading and its body line");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(hasOnMain("pipeline/_journal.md"), false);
  assert.ok(hasOnMain("sdlc/_journal-legacy.md"), "a kept journal moves beside the archive");
});

test("a journal without parsed entries but with a body is kept", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  journalOnMain("# SDLC Run Journal\n\nIntro.\n\n---\n\nsome hand-written note about fix-crash\n");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.journal.action, "keep");
  assert.equal(hasOnMain("pipeline/_journal.md"), false);
  assert.ok(hasOnMain("sdlc/_journal-legacy.md"), "a kept journal moves beside the archive");
});

test("a journal with neither entries nor --- delimiters but with text is kept", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  journalOnMain("# SDLC Run Journal\n\nA hand-kept log, never in the entry format.\nfix-crash shipped on Friday.\n");
  const dry = await migrate([]);
  assert.equal(dry.result.journal.action, "keep");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(hasOnMain("pipeline/_journal.md"), false);
  assert.ok(hasOnMain("sdlc/_journal-legacy.md"), "a kept journal moves beside the archive");
});

test("an ignored run.md refuses the migration and keeps the legacy journal", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  publishLegacyRuns(fx, { ".gitignore": "run.md\n" });
  const before = docsR("rev-parse", "main");
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /run\.md/);
  assert.match(r.result.error, /\.gitignore:1:run\.md/);
  assert.equal(docsR("rev-parse", "main"), before);
  assert.ok(hasOnMain("pipeline/_journal.md"));
});

test("a staged submodule change in the main checkout is refused", async () => {
  L = seedLegacyLayout(fx, VAULT, { worktrees: false });
  writeFileSync(join(L.mainDocs, "extra.md"), "x\n");
  fx.git(L.mainDocs, "add", "extra.md");
  fx.git(L.mainDocs, "commit", "-q", "-m", "docs: local");
  fx.git(fx.clone, "add", VAULT);
  const before = snapshot();
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /staged changes/);
  assert.deepEqual(snapshot(), before);
  assert.equal((await migrate([])).result.code_repo.action, "blocked");
});

test("re-run after the docs push and a failed code commit finishes the code side", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const hook = join(fx.clone, ".git", "hooks", "pre-commit");
  mkdirSync(join(hook, ".."), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const head = fx.git(fx.clone, "rev-parse", "HEAD");
  const first = await migrate(["--apply"]);
  assert.equal(first.code, 1, first.text);
  assert.equal(first.result.pushed, true);
  assert.match(first.result.errors.join("\n"), /docs\/plans symlink/);
  assert.equal(fx.git(fx.clone, "rev-parse", "HEAD"), head);
  assert.ok(isLink(join(fx.clone, "docs", "plans")), "the symlink is restored");
  assert.equal(fx.git(fx.clone, "status", "--porcelain", "--untracked-files=no"), "");
  rmSync(hook);
  const docsTip = docsR("rev-parse", "main");
  const again = await migrate(["--apply"]);
  assert.equal(again.code, 0, again.text);
  assert.deepEqual(again.result.moves, []);
  assert.equal(docsR("rev-parse", "main"), docsTip);
  assert.equal(fx.git(fx.clone, "rev-parse", "HEAD^"), head);
  assert.equal(fx.git(fx.clone, "ls-files", "--", "docs/plans"), "");
});

test("an absolute docs/plans symlink is detected", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false, linkTarget: join(fx.clone, VAULT, "pipeline") });
  const r = await migrate([]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.source, "pipeline");
  assert.equal(r.result.moves.length, 2);
});

test("a docs/plans symlink to the docs repo root is refused with a --from hint", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false, linkTarget: `../${VAULT}` });
  const r = await migrate([]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /docs repo root/);
  assert.match(r.result.error, /--from/);
});

test("an untracked docs/plans symlink is left for removal by hand", async () => {
  seedLegacyLayout(fx, VAULT, { symlink: false, worktrees: false });
  mkdirSync(join(fx.clone, "docs"), { recursive: true });
  symlinkSync(`../${VAULT}/pipeline`, join(fx.clone, "docs", "plans"));
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.code_repo.action, "untracked-symlink");
  assert.match(r.text, /remove the docs\/plans symlink by hand/);
  assert.ok(isLink(join(fx.clone, "docs", "plans")));
});

test("a worktree with in-flight run files is skipped", async () => {
  L = seedLegacyLayout(fx, VAULT);
  mkdirSync(join(L.mainDocs, "pipeline", "wip-run"), { recursive: true });
  writeFileSync(join(L.mainDocs, "pipeline", "wip-run", "01-analysis.md"), "in flight\n");
  const dry = await migrate([]);
  assert.deepEqual(dry.result.unpublished, ["pipeline/wip-run"]);
  assert.deepEqual(dry.result.worktrees.replace, []);
  const skip = dry.result.worktrees.skipped.find((w) => w.worktree === L.wtLegacy);
  assert.match(skip.reason, /in-flight run files.*pipeline\/wip-run/);
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(isLink(join(L.wtLegacy, VAULT)));
});

test("a folded journal that links into the runs never overwrites the Dataview journal note; a legacy run.md never overwrites the generated one", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  journalOnMain([
    "# SDLC Run Journal", "",
    "## 2026-10-05 · add-billing", "Added billing, see [analysis](add-billing/01-analysis.md).", "", "---", "",
    "## 2026-09-12 · fix-crash", "Fixed the crash: [[pipeline/fix-crash/02-dev]].", "", "---", "",
  ].join("\n"));
  publishLegacyRuns(fx, { "pipeline/add-billing/run.md": "legacy run note linking [[pipeline/fix-crash/02-dev]]\n" });
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.journal.action, "remove");
  assert.match(onMain("sdlc/_journal.md"), /```dataview/, "the journal note is the generated Dataview query");
  assert.doesNotMatch(onMain("sdlc/_journal.md"), /Added billing/);
  assert.match(onMain("sdlc/runs/2026-10-05-add-billing/run.md"), /^---\nslug: "add-billing"/);
  assert.match(onMain("sdlc/runs/2026-10-05-add-billing/run.md"), /see \[analysis\]\(add-billing\/01-analysis\.md\)/, "the folded entry is the run's record, kept as written");
});

test("a docs push rejected during the migration is retried against the moved main, planning from its fresh tree", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  let calls = 0;
  const r = migrateRuns({ cwd: fx.clone, apply: true }, {
    beforeDocsPush: () => {
      calls += 1;
      if (calls === 1) {
        publishLegacyRuns(fx, {
          "pipeline/add-billing/late.md": "added while the migration ran\n",
          "modules/late-note.md": "See [[pipeline/add-billing/late]].\n",
        });
      }
    },
  });
  assert.equal(calls, 2);
  assert.equal(r.pushed, true);
  assert.equal(onMain("sdlc/runs/2026-10-05-add-billing/late.md"), "added while the migration ran");
  assert.equal(onMain("modules/late-note.md"), "See [[sdlc/runs/2026-10-05-add-billing/late]].");
  assert.deepEqual(r.links.unresolved, []);
  assert.match(onMain("sdlc/runs/2026-10-05-add-billing/run.md"), /\[late\.md\]\(late\.md\)/);
});

test("a note that is not valid UTF-8 is never rewritten, and the dry run names it", async () => {
  seedLegacyLayout(fx, VAULT, { worktrees: false });
  const seed = join(fx.root, "seed-docs");
  mkdirSync(join(seed, "modules"), { recursive: true });
  writeFileSync(join(seed, "modules", "latin1.md"), Buffer.concat([Buffer.from("Caf"), Buffer.from([0xe9]), Buffer.from(" [[pipeline/fix-crash/02-dev]]\n")]));
  fx.git(seed, "add", "modules/latin1.md");
  fx.git(seed, "commit", "-q", "-m", "docs: latin-1 note");
  fx.git(seed, "push", "-q", "origin", "HEAD:main");
  const blob = docsR("rev-parse", "main:modules/latin1.md");
  const dry = await migrate([]);
  assert.match(dry.text, /^skip modules\/latin1\.md: not valid UTF-8/m);
  const r = await migrate(["--apply"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("rev-parse", "main:modules/latin1.md"), blob, "its bytes are untouched");
});
