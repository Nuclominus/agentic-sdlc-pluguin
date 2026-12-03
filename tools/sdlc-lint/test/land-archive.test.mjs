import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync, mkdtempSync, readdirSync, chmodSync, rmSync, utimesSync, symlinkSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { landHarness, DOCS, CLI } from "./helpers/land-harness.mjs";
import { run as archiveVerb, archiveRun, renderRunMd, archiveSealedRun, stashRun } from "../../../plugins/sdlc/tools/land/archive.mjs";
import { VERBS } from "../../../plugins/sdlc/tools/land/cli.mjs";
import { readState, writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";
import { acquireLock, LOCK_NAME } from "../../../plugins/sdlc/tools/land/lock.mjs";
import { parseYaml } from "../../../plugins/sdlc/tools/resolve/yaml.mjs";
import { finishRun } from "../../../plugins/sdlc/tools/run/finish.mjs";
import { doctorChecks } from "../../../plugins/sdlc/tools/land/doctor.mjs";
import { loadCheckpoints } from "../../../plugins/sdlc/tools/run/reentry.mjs";

const { fx, common, wtOf, docsR, commitFile, setup, prepared, land, abandon, mark, pushUnrelated, cleanup } = landHarness();

const D33 = ["slug", "branch", "date", "status", "stack", "workflow", "policy", "phases", "cost_usd", "wall_clock_seconds", "pr_url", "change_note"];
const RECORDER = fileURLToPath(new URL("../../../plugins/sdlc/agents/session-recorder.md", import.meta.url));

function sealedRun(b, slug, { started = "2026-11-30T10:00:00Z", note, sealed = true } = {}) {
  const dir = join(wtOf(b), "docs", "plans", slug);
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  if (sealed) writeFileSync(join(dir, ".checkpoint", "_sealed"), "{}\n");
  writeFileSync(join(dir, "_telemetry.json"), `${JSON.stringify({
    task_slug: slug, workflow: "feature", stack: "generic", ...(started ? { started_at: started } : {}),
    wall_clock_seconds: 187, total_cost_usd: 0.2, phases: [{ phase: "a" }, { phase: "b" }],
    touched_files: ["app.txt", `${DOCS}/modules/billing.md`],
  }, null, 2)}\n`);
  writeFileSync(join(dir, "01-analysis.md"), `facts of ${slug}\n`);
  if (note) writeFileSync(join(dir, "_note.md"), note);
  return dir;
}

const archive = (args, cwd) => archiveVerb(args, { cwd, json: false, verb: "archive" });
const onMain = (p) => docsR("show", `main:${p}`);
const hasOnMain = (p) => {
  try {
    docsR("cat-file", "-e", `main:${p}`);
    return true;
  } catch {
    return false;
  }
};
const frontmatter = (md) => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(md)[1]);
const interim = (b, slug) => join(common(), "sdlc", "runs", stateKey(b), slug);
const intDocs = () => join(fx.clone, ".worktrees", "_integration", DOCS);
const today = () => new Date().toISOString().slice(0, 10);

test("archive is a registered verb", () => {
  assert.equal(VERBS.archive, "archive.mjs");
});

test("archive copies run dir and pushes to docs main", async () => {
  await setup(["feat/a"]);
  sealedRun("feat/a", "r1");
  const docsHeadBefore = fx.git(join(fx.clone, DOCS), "rev-parse", "HEAD");
  const statusBefore = fx.git(fx.clone, "status", "--porcelain");
  const r = await archive(["r1"], wtOf("feat/a"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.path, "sdlc/runs/2026-11-30-r1");
  assert.equal(r.result.commit, docsR("rev-parse", "main"));
  assert.equal(onMain("sdlc/runs/2026-11-30-r1/01-analysis.md"), "facts of r1");
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-r1/_telemetry.json"));
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-r1/.checkpoint/_sealed"), false);
  assert.match(onMain("sdlc/runs/2026-11-30-r1/run.md"), /^---\nslug: "r1"/);
  assert.match(onMain("sdlc/_journal.md"), /```dataview[\s\S]*FROM "sdlc\/runs"/);
  assert.equal(docsR("log", "-1", "--format=%s", "main"), "docs(runs): archive r1");
  assert.equal(fx.git(fx.clone, "status", "--porcelain"), statusBefore);
  assert.equal(fx.git(join(fx.clone, DOCS), "rev-parse", "HEAD"), docsHeadBefore);
});

test("run.md frontmatter is flat scalars with the D33 keys", async () => {
  await setup(["feat/fm"]);
  writeState(common(), "feat/fm", { ...readState(common(), "feat/fm"), pr: { url: "https://github.com/o/r/pull/7", number: 7 } });
  sealedRun("feat/fm", "fm", { note: "Added billing: repository and paywall screen.\n" });
  const r = await archive(["fm"], wtOf("feat/fm"));
  assert.equal(r.code, 0, r.text);
  const md = onMain("sdlc/runs/2026-11-30-fm/run.md");
  const fm = frontmatter(`${md}\n`);
  assert.deepEqual(Object.keys(fm), [...D33, "started_at"]);
  assert.equal(fm.started_at, "2026-11-30T10:00:00Z");
  for (const [k, v] of Object.entries(fm)) assert.ok(v === null || typeof v !== "object", `${k} is not a scalar`);
  assert.equal(fm.slug, "fm");
  assert.equal(fm.branch, "feat/fm");
  assert.equal(String(fm.date), "2026-11-30");
  assert.equal(fm.status, "sealed");
  assert.equal(fm.stack, "generic");
  assert.equal(fm.workflow, "feature");
  assert.equal(fm.phases, 2);
  assert.equal(fm.cost_usd, 0.2);
  assert.equal(fm.wall_clock_seconds, 187);
  assert.equal(fm.pr_url, "https://github.com/o/r/pull/7");
  assert.equal(fm.change_note, "[[changes/fm]]");
  assert.match(md, /Added billing: repository and paywall screen\./);
  assert.match(md, /\[\[changes\/fm\]\]/);
  assert.match(md, /\[\[modules\/billing\]\]/);
});

test("renderRunMd is deterministic and defaults status to sealed", () => {
  const tel = { task_slug: "x", started_at: "2026-01-02T03:04:05Z", phases: [], total_cost_usd: null };
  const a = renderRunMd(tel, { branch: "b" }, "");
  assert.equal(a, renderRunMd(tel, { branch: "b" }, ""));
  const fm = frontmatter(a);
  assert.equal(fm.status, "sealed");
  assert.equal(fm.cost_usd, null);
  assert.equal(fm.phases, 0);
});

test("run.md names a non-standard policy and leaves standard or absent as null, like the local journal", () => {
  const base = { task_slug: "p", started_at: "2026-01-02T03:04:05Z", phases: [] };
  assert.equal(frontmatter(renderRunMd({ ...base, policy: "goal" }, { branch: "b" }, "")).policy, "goal");
  assert.equal(frontmatter(renderRunMd({ ...base, policy: "standard" }, { branch: "b" }, "")).policy, null);
  assert.equal(frontmatter(renderRunMd(base, { branch: "b" }, "")).policy, null);
  assert.equal(frontmatter(renderRunMd({ ...base, policy: 7 }, { branch: "b" }, "")).policy, null);
});

test("the archived journal's table shows each run's policy", async () => {
  await setup(["feat/pol"]);
  const dir = sealedRun("feat/pol", "pol");
  const telPath = join(dir, "_telemetry.json");
  writeFileSync(telPath, JSON.stringify({ ...JSON.parse(readFileSync(telPath, "utf8")), policy: "goal" }));
  const r = await archive(["pol"], wtOf("feat/pol"));
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-pol/run.md")).policy, "goal");
  assert.match(onMain("sdlc/_journal.md"), /^TABLE WITHOUT ID .*\bworkflow, policy, phases\b/m);
});

test("archive works without a PR", async () => {
  await setup(["feat/np"]);
  sealedRun("feat/np", "np");
  const r = await archive(["np"], wtOf("feat/np"));
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-np/run.md")).pr_url, null);
});

test("re-archive is idempotent: no commit when unchanged, one commit when the note changed", async () => {
  await setup(["feat/id"]);
  const dir = sealedRun("feat/id", "id");
  const first = await archive(["id"], wtOf("feat/id"));
  assert.equal(first.code, 0, first.text);
  const tip = docsR("rev-parse", "main");
  const again = await archive(["id"], wtOf("feat/id"));
  assert.equal(again.code, 0, again.text);
  assert.equal(again.result.changed, false);
  assert.equal(docsR("rev-parse", "main"), tip);
  writeFileSync(join(dir, "_note.md"), "Wrote the note after sealing.\n");
  const noted = await archive(["id"], wtOf("feat/id"));
  assert.equal(noted.code, 0, noted.text);
  assert.equal(noted.result.changed, true);
  assert.equal(docsR("rev-parse", "main^"), tip);
  assert.match(onMain("sdlc/runs/2026-11-30-id/run.md"), /Wrote the note after sealing\./);
});

test("an unsealed run is refused", async () => {
  await setup(["feat/us"]);
  sealedRun("feat/us", "us", { sealed: false });
  const r = await archive(["us"], wtOf("feat/us"));
  assert.equal(r.code, 1);
  assert.match(r.result.error, /not sealed/);
});

test("two parallel archives both land", async () => {
  await setup(["feat/p1"]);
  await setup(["feat/p2"]);
  sealedRun("feat/p1", "p1");
  sealedRun("feat/p2", "p2");
  const go = (b, slug) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "archive", slug, "--json"], { cwd: wtOf(b), env: process.env });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out }));
  });
  const [a, b] = await Promise.all([go("feat/p1", "p1"), go("feat/p2", "p2")]);
  assert.equal(a.code, 0, a.out);
  assert.equal(b.code, 0, b.out);
  for (const o of [a, b]) assert.notEqual(JSON.parse(o.out).deferred, true, o.out);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-p1/run.md"));
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-p2/run.md"));
});

test("a rejected docs push is retried once on the moved docs main", async () => {
  await setup(["feat/rj"]);
  sealedRun("feat/rj", "rj");
  const other = join(fx.root, "docs-other");
  fx.git(fx.root, "clone", fx.docsRemote, other);
  let calls = 0;
  const r = archiveRun({ cwd: wtOf("feat/rj"), slug: "rj" }, {
    beforeDocsPush: () => {
      calls += 1;
      if (calls === 1) {
        commitFile(other, "elsewhere.md", "x\n", "docs: elsewhere");
        fx.git(other, "push", "origin", "HEAD:main");
      }
    },
  });
  assert.equal(calls, 2);
  assert.equal(r.deferred, false);
  assert.ok(hasOnMain("elsewhere.md"));
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-rj/run.md"));
});

test("lock busy: the run goes to the interim store with a warning, exit 0; the next archive drains it", async () => {
  await setup(["feat/lb"]);
  sealedRun("feat/lb", "lb");
  const before = docsR("rev-parse", "main");
  const lock = acquireLock(common(), { branch: "someone-else" });
  assert.ok(lock.ok);
  let r;
  try {
    r = await archive(["lb", "--wait", "0"], wtOf("feat/lb"));
  } finally {
    lock.release();
  }
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, true);
  assert.match(r.text, /warning: .*lock/);
  assert.equal(readFileSync(join(interim("feat/lb", "lb"), "01-analysis.md"), "utf8"), "facts of lb\n");
  assert.equal(docsR("rev-parse", "main"), before);
  const drained = await archive([], fx.clone);
  assert.equal(drained.code, 0, drained.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-lb/run.md"));
  assert.equal(existsSync(interim("feat/lb", "lb")), false);
});

test("abandoned run is archived with status abandoned", async () => {
  await setup(["feat/ab"]);
  assert.equal((await mark(["feat/ab", "in-progress", "--run", "ab"])).code, 0);
  sealedRun("feat/ab", "ab");
  assert.equal((await archive(["ab"], wtOf("feat/ab"))).code, 0);
  const r = await abandon(["feat/ab"]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("log", "-1", "--format=%s", "main"), "docs(runs): mark ab abandoned");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-ab/run.md")).status, "abandoned");
  const tip = docsR("rev-parse", "main");
  const drained = await archive([], fx.clone);
  assert.equal(drained.code, 0, drained.text);
  assert.equal(existsSync(interim("feat/ab", "ab")), false);
  assert.equal(docsR("rev-parse", "main"), tip);
});

test("preserved runs under .git/sdlc/runs are archived and removed", async () => {
  await setup(["feat/pv"]);
  sealedRun("feat/pv", "pv");
  stashRun(common(), "feat/pv", "pv", join(wtOf("feat/pv"), "docs", "plans", "pv"));
  writeState(common(), "feat/pv", { ...readState(common(), "feat/pv"), stage: "abandoned" });
  const p = await prepared("feat/pl");
  sealedRun("feat/pl", "pl", { started: "2026-11-29T23:00:00Z" });
  stashRun(common(), "feat/pl", "pl", join(p.wt, "docs", "plans", "pl"));
  writeState(common(), "feat/pl", { ...readState(common(), "feat/pl"), stage: "landed" });
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-pv/run.md")).status, "abandoned");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-29-pl/run.md")).status, "landed");
  assert.equal(existsSync(interim("feat/pv", "pv")), false);
  assert.equal(existsSync(interim("feat/pl", "pl")), false);
});

test("land flips status to landed in one extra commit", async () => {
  const b = "feat/lf";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["lf"] });
  sealedRun(b, "lf");
  assert.equal((await archive(["lf"], wtOf(b))).code, 0);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("log", "-1", "--format=%s", "main"), "docs(runs): mark lf landed");
  assert.equal(docsR("log", "-1", "--format=%s", "main^"), `Merge docs branch '${b}'`);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-lf/run.md")).status, "landed");
});

test("finish archives the sealed run when docs_repo is enabled", async () => {
  await setup(["feat/fi"]);
  assert.equal((await archive([], fx.clone)).code, 0);
  const dir = sealedRun("feat/fi", "fi", { sealed: false });
  const r = finishRun(dir, { enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null });
  assert.ok(r.sealed);
  assert.equal(r.archive.path, "sdlc/runs/2026-11-30-fi");
  assert.ok(hasOnMain(`${r.archive.path}/run.md`));
});

test("finish seals even when archive fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "fin-"));
  writeFileSync(join(dir, "_telemetry.json"), `${JSON.stringify({ task_slug: "z", phases: [] })}\n`);
  const r = finishRun(dir, {
    enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null,
    archive: () => { throw new Error("boom"); },
  });
  assert.ok(r.sealed);
  assert.ok(existsSync(join(dir, ".checkpoint", "_sealed")));
  assert.ok(r.warnings.some((w) => /archive/.test(w) && /boom/.test(w)), r.warnings.join("\n"));
});

test("session-recorder keeps the journal outside docs_repo and archives the note inside it", () => {
  const md = readFileSync(RECORDER, "utf8");
  assert.match(md, /JOURNAL: docs\/plans\/_journal\.md \(entry: \{task_slug\}\)/);
  assert.match(md, /\*\*Missing file\*\* → `Write` it with the stable header/);
  assert.match(md, /# SDLC Run Journal/);
  assert.match(md, /docs\/plans\/\{task_slug\}\/_note\.md/);
  assert.match(md, /node "\$\{CLAUDE_PLUGIN_ROOT\}\/tools\/land\/cli\.mjs" archive \{task_slug\}/);
  assert.match(md, /never .*_journal\.md.* in docs_repo mode|docs_repo mode.*never.*_journal\.md/i);
});

test("the whole run dir is archived at any depth and of any type; dot paths stay out and docs-repo ignores hold", async () => {
  const other = join(fx.root, "docs-ign");
  fx.git(fx.root, "clone", fx.docsRemote, other);
  commitFile(other, ".gitignore", "*.private.md\n", "docs: ignore private notes");
  fx.git(other, "push", "origin", "HEAD:main");
  await setup(["feat/al"]);
  const dir = sealedRun("feat/al", "al");
  writeFileSync(join(dir, ".hidden.md"), "dot\n");
  writeFileSync(join(dir, "notes.private.md"), "private\n");
  mkdirSync(join(dir, "sub", "deeper"), { recursive: true });
  writeFileSync(join(dir, "sub", "x.md"), "nested\n");
  writeFileSync(join(dir, "sub", "deeper", "shot.webp"), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 1, 2]));
  mkdirSync(join(dir, "sub", ".cache"));
  writeFileSync(join(dir, "sub", ".cache", "x.json"), "{}\n");
  writeFileSync(join(dir, "report.html"), "<html></html>\n");
  writeFileSync(join(dir, "leaks.db"), "SQLite format 3\0");
  const r = await archive(["al"], wtOf("feat/al"));
  assert.equal(r.code, 0, r.text);
  const files = docsR("ls-tree", "-r", "--name-only", "main", "sdlc/runs/2026-11-30-al").split("\n").sort();
  assert.deepEqual(files, ["01-analysis.md", "_telemetry.json", "leaks.db", "report.html", "run.md", "sub/deeper/shot.webp", "sub/x.md"]
    .map((f) => `sdlc/runs/2026-11-30-al/${f}`));
  assert.equal(docsR("cat-file", "-s", "main:sdlc/runs/2026-11-30-al/sub/deeper/shot.webp"), "7");
  const manifest = JSON.parse(readFileSync(join(dir, ".checkpoint", "_archived.manifest"), "utf8")).files;
  assert.deepEqual(Object.keys(manifest).sort(), ["01-analysis.md", "_telemetry.json", "leaks.db", "report.html", "sub/deeper/shot.webp", "sub/x.md"]);
});

test("a symlink inside the run dir is never followed or archived; the archive warns about it", async () => {
  await setup(["feat/ls"]);
  const dir = sealedRun("feat/ls", "ls");
  const outside = join(fx.root, "outside-secret.md");
  writeFileSync(outside, "not part of the run\n");
  symlinkSync(outside, join(dir, "linked.md"));
  mkdirSync(join(dir, "shots"));
  symlinkSync(fx.root, join(dir, "shots", "everything"));
  const r = await archive(["ls"], wtOf("feat/ls"));
  assert.equal(r.code, 0, r.text);
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-ls/linked.md"), false);
  assert.equal(docsR("ls-tree", "-r", "--name-only", "main", "sdlc/runs/2026-11-30-ls/shots"), "");
  assert.ok(r.result.warnings.some((w) => /linked\.md/.test(w) && /symlink/.test(w)), r.result.warnings.join("\n"));
  assert.ok(r.result.warnings.some((w) => /shots\/everything/.test(w) && /symlink/.test(w)), r.result.warnings.join("\n"));
});

function maxFileMb(mb) {
  const file = join(fx.clone, ".sdlc", "sdlc.local.yaml");
  writeFileSync(file, `${readFileSync(file, "utf8")}runs_archive_max_file_mb: ${mb}\n`);
}

test("a file over runs_archive_max_file_mb is left out with a warning; the required files never are", async () => {
  await setup(["feat/big"]);
  maxFileMb(0.001);
  const dir = sealedRun("feat/big", "big");
  const telPath = join(dir, "_telemetry.json");
  writeFileSync(telPath, JSON.stringify({ ...JSON.parse(readFileSync(telPath, "utf8")), padding: "x".repeat(4096) }));
  mkdirSync(join(dir, "device"));
  writeFileSync(join(dir, "device", "screen.mp4"), Buffer.alloc(4096, 1));
  writeFileSync(join(dir, "device", "small.png"), Buffer.alloc(16, 1));
  const r = await archive(["big"], wtOf("feat/big"));
  assert.equal(r.code, 0, r.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-big/_telemetry.json"));
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-big/device/small.png"));
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-big/device/screen.mp4"), false);
  assert.ok(r.result.warnings.some((w) => /device\/screen\.mp4/.test(w) && /runs_archive_max_file_mb/.test(w)), r.result.warnings.join("\n"));
});

test("an oversized file of an interim run is kept under runs-kept, never deleted with the interim copy", async () => {
  const b = "feat/bigk";
  await setup([b]);
  maxFileMb(0.001);
  const dir = sealedRun(b, "bigk");
  mkdirSync(join(dir, "device"));
  writeFileSync(join(dir, "device", "screen.mp4"), Buffer.alloc(4096, 2));
  stashRun(common(), b, "bigk", dir);
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  const kept = join(common(), "sdlc", "runs-kept", stateKey(b), "bigk", "device", "screen.mp4");
  assert.equal(readFileSync(kept).length, 4096);
  assert.equal(existsSync(interim(b, "bigk")), false);
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-bigk/device/screen.mp4"), false);
});

test("an interim run's dot paths and symlinks are kept under runs-kept, never deleted with the interim copy; .checkpoint and .DS_Store are not", async () => {
  const b = "feat/dotk";
  await setup([b]);
  const dir = sealedRun(b, "dotk");
  mkdirSync(join(dir, ".playwright"));
  writeFileSync(join(dir, ".playwright", "trace.zip"), "trace");
  writeFileSync(join(dir, ".DS_Store"), "junk");
  symlinkSync(join(fx.root, "nowhere"), join(dir, "evidence"));
  stashRun(common(), b, "dotk", dir);
  symlinkSync(join("..", "..", "..", "..", "outside"), join(interim(b, "dotk"), "rel"));
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  const kept = join(common(), "sdlc", "runs-kept", stateKey(b), "dotk");
  assert.equal(readFileSync(join(kept, ".playwright", "trace.zip"), "utf8"), "trace");
  assert.equal(readlinkSync(join(kept, "evidence")), join(fx.root, "nowhere"), "the symlink is kept as a symlink, never followed");
  assert.equal(readlinkSync(join(kept, "rel")), resolve(interim(b, "dotk"), "../../../../outside"), "a relative link that leaves the run is kept absolute");
  assert.equal(existsSync(join(kept, ".DS_Store")), false);
  assert.equal(existsSync(join(kept, ".checkpoint")), false);
  assert.equal(existsSync(interim(b, "dotk")), false);
  assert.equal(docsR("ls-tree", "-r", "--name-only", "main", "sdlc/runs/2026-11-30-dotk/.playwright"), "");
  assert.ok(r.result.warnings.some((w) => w.includes(join(kept, ".playwright")) && /dot paths/.test(w)), r.result.warnings.join("\n"));
});

test("runs_archive_max_file_mb: 0 archives a file of any size", async () => {
  await setup(["feat/nolim"]);
  maxFileMb(0);
  const dir = sealedRun("feat/nolim", "nolim");
  writeFileSync(join(dir, "trace.bin"), Buffer.alloc(64 * 1024, 3));
  const r = await archive(["nolim"], wtOf("feat/nolim"));
  assert.equal(r.code, 0, r.text);
  assert.equal(docsR("cat-file", "-s", "main:sdlc/runs/2026-11-30-nolim/trace.bin"), String(64 * 1024));
});

test("re-archiving picks up a file added in a subdir after the first archive", async () => {
  const b = "feat/late";
  await setup([b]);
  const dir = sealedRun(b, "late");
  assert.equal((await archive(["late"], wtOf(b))).code, 0);
  mkdirSync(join(dir, "qa"));
  writeFileSync(join(dir, "qa", "after.png"), Buffer.alloc(8, 4));
  const r = await archive(["late"], wtOf(b));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.changed, true);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-late/qa/after.png"));
  assert.match(onMain("sdlc/runs/2026-11-30-late/run.md"), /`qa\/` — 1 file/);
});

test("run.md lists the run's artifacts: top-level files as links, each subdir as one line with its file count", async () => {
  await setup(["feat/art"]);
  const dir = sealedRun("feat/art", "art");
  writeFileSync(join(dir, "report.html"), "<html></html>\n");
  writeFileSync(join(dir, "notes on qa.md"), "spaced\n");
  writeFileSync(join(dir, "report#2.html"), "<html></html>\n");
  writeFileSync(join(dir, "a]b.md"), "bracket\n");
  mkdirSync(join(dir, "screenshots", "pre-fix"), { recursive: true });
  for (const n of ["a.webp", "b.webp"]) writeFileSync(join(dir, "screenshots", n), "x");
  writeFileSync(join(dir, "screenshots", "pre-fix", "c.webp"), "x");
  const r = await archive(["art"], wtOf("feat/art"));
  assert.equal(r.code, 0, r.text);
  const md = onMain("sdlc/runs/2026-11-30-art/run.md");
  const section = /## Artifacts\n\n([\s\S]*?)\n\n/.exec(md)?.[1];
  assert.equal(section, [
    "- [01-analysis.md](01-analysis.md)",
    "- [_telemetry.json](_telemetry.json)",
    "- [a\\]b.md](a%5Db.md)",
    "- [notes on qa.md](notes%20on%20qa.md)",
    "- [report#2.html](report%232.html)",
    "- [report.html](report.html)",
    "- `screenshots/` — 3 files",
  ].join("\n"));
  assert.ok(md.indexOf("## Artifacts") < md.indexOf("<!-- sdlc-run:end"), "the list is generated, inside the markers");
});

test("a foreign _integration is never reset or cleaned", async () => {
  await setup(["feat/fo"]);
  sealedRun("feat/fo", "fo");
  const docs = intDocs();
  mkdirSync(join(fx.clone, ".worktrees", "_integration"), { recursive: true });
  fx.git(fx.root, "clone", fx.docsRemote, docs);
  writeFileSync(join(docs, "wip.md"), "user work\n");
  writeFileSync(join(docs, "README.md"), "edited\n");
  const r = await archive(["fo"], wtOf("feat/fo"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, true);
  assert.equal(readFileSync(join(docs, "wip.md"), "utf8"), "user work\n");
  assert.equal(readFileSync(join(docs, "README.md"), "utf8"), "edited\n");
});

test("a lost lock leaves the integration checkout to the new holder", async () => {
  await setup(["feat/ll"]);
  sealedRun("feat/ll", "ll");
  const before = docsR("rev-parse", "main");
  const lockFile = join(common(), LOCK_NAME);
  let marker;
  const r = archiveRun({ cwd: wtOf("feat/ll"), slug: "ll" }, {
    beforeDocsPush: () => {
      rmSync(lockFile);
      writeFileSync(lockFile, JSON.stringify({ pid: 999999, host: "elsewhere", branch: "thief", started_at: "2026-01-01T00:00:00.000Z" }));
      marker = join(intDocs(), "holder-wip.md");
      writeFileSync(marker, "new holder\n");
    },
  });
  try {
    assert.equal(r.deferred, true);
    assert.ok(r.warnings.some((w) => /lock lost/.test(w)), r.warnings.join("\n"));
    assert.equal(readFileSync(marker, "utf8"), "new holder\n");
    assert.equal(docsR("rev-parse", "main"), before);
    assert.ok(existsSync(interim("feat/ll", "ll")));
  } finally {
    rmSync(lockFile, { force: true });
  }
});

test("finish spawns no git in a project without docs_repo", () => {
  const root = mkdtempSync(join(tmpdir(), "nodocs-"));
  const bin = join(root, "bin");
  const marker = join(root, "git-was-called");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> "${marker}"\nexit 1\n`);
  chmodSync(join(bin, "git"), 0o755);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".sdlc"));
  writeFileSync(join(root, ".sdlc", "sdlc.local.yaml"), "skip_phases: []\n");
  const run = join(root, "docs", "plans", "r");
  mkdirSync(run, { recursive: true });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    assert.equal(archiveSealedRun(run), null);
    rmSync(join(root, ".sdlc"), { recursive: true });
    assert.equal(archiveSealedRun(run), null);
    assert.equal(existsSync(marker), false);
  } finally {
    process.env.PATH = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stashRun swaps in the same run only after the new copy exists, leaving no temp dirs", { skip: process.getuid?.() === 0 }, () => {
  const root = mkdtempSync(join(tmpdir(), "stash-"));
  try {
    const src = join(root, "src");
    mkdirSync(join(src, ".checkpoint"), { recursive: true });
    writeFileSync(join(src, ".checkpoint", "_started_at"), "100\n");
    writeFileSync(join(src, "a.md"), "v1\n");
    const target = stashRun(root, "b", "s", src);
    writeFileSync(join(src, "a.md"), "v2\n");
    writeFileSync(join(src, "locked.md"), "x\n");
    chmodSync(join(src, "locked.md"), 0o000);
    assert.throws(() => stashRun(root, "b", "s", src));
    chmodSync(join(src, "locked.md"), 0o644);
    assert.equal(readFileSync(join(target, "a.md"), "utf8"), "v1\n");
    assert.equal(stashRun(root, "b", "s", src), target);
    assert.equal(readFileSync(join(target, "a.md"), "utf8"), "v2\n");
    assert.deepEqual(readdirSync(dirname(target)), ["s"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a draining archive never deletes a copy swapped in after it was read", async () => {
  await setup(["feat/sw"]);
  const dir = sealedRun("feat/sw", "sw");
  stashRun(common(), "feat/sw", "sw", dir);
  const r = archiveRun({ cwd: fx.clone }, {
    beforeDocsPush: () => {
      writeFileSync(join(dir, "02-late.md"), "late\n");
      stashRun(common(), "feat/sw", "sw", dir);
    },
  });
  assert.equal(r.deferred, false);
  assert.equal(readFileSync(join(interim("feat/sw", "sw"), "02-late.md"), "utf8"), "late\n");
});

test("a run without a start identity never overwrites another archived run", async () => {
  for (const [b, body] of [["feat/n1", "one"], ["feat/n2", "two"]]) {
    await setup([b]);
    const dir = sealedRun(b, "ni", { started: null });
    writeFileSync(join(dir, "01-analysis.md"), `${body}\n`);
    const r = await archive(["ni"], wtOf(b));
    assert.equal(r.code, 0, r.text);
  }
  assert.equal(onMain(`sdlc/runs/${today()}-ni/01-analysis.md`), "one");
  assert.equal(onMain(`sdlc/runs/${today()}-ni.2/01-analysis.md`), "two");
});

test("a dotted slug is not mistaken for a stash suffix", async () => {
  const b = "feat/dot";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "upgrade-1.2"])).code, 0);
  sealedRun(b, "upgrade-1.2");
  assert.equal((await archive(["upgrade-1.2"], wtOf(b))).code, 0);
  assert.equal((await abandon([b])).code, 0);
  assert.equal(docsR("log", "-1", "--format=%s", "main"), "docs(runs): mark upgrade-1.2 abandoned");
  const store = join(common(), "sdlc", "runs", stateKey("feat/rr"));
  for (const [name, started] of [["rr", "2026-11-01T00:00:00Z"], ["rr.2", "2026-11-02T00:00:00Z"]]) {
    mkdirSync(join(store, name), { recursive: true });
    writeFileSync(join(store, name, "_telemetry.json"), JSON.stringify({ started_at: started }));
  }
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  const fm = frontmatter(onMain("sdlc/runs/2026-11-30-upgrade-1.2/run.md"));
  assert.equal(fm.slug, "upgrade-1.2");
  assert.equal(fm.status, "abandoned");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-01-rr/run.md")).slug, "rr");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-02-rr/run.md")).slug, "rr");
});

test("the next archive retries a status flip that did not happen", async () => {
  const b = "feat/m5";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "m5"])).code, 0);
  sealedRun(b, "m5");
  assert.equal((await archive(["m5"], wtOf(b))).code, 0);
  writeState(common(), b, { ...readState(common(), b), stage: "abandoned" });
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-m5/run.md")).status, "abandoned");
});

function teamClone(name) {
  const dir = join(fx.root, name);
  if (!existsSync(dir)) fx.git(fx.root, "clone", fx.docsRemote, dir);
  else fx.git(dir, "pull", "-q", "--ff-only", "origin", "main");
  return dir;
}

function teamPush(dir, msg) {
  fx.git(dir, "add", "-A");
  fx.git(dir, "commit", "-q", "-m", msg);
  fx.git(dir, "push", "-q", "origin", "HEAD:main");
}

function foreignRun(name, { branch, slug, started }) {
  const dir = teamClone("docs-foreign");
  const run = join(dir, "sdlc", "runs", name);
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "_telemetry.json"), JSON.stringify({ task_slug: slug, started_at: started }));
  writeFileSync(join(run, "run.md"), `---\nslug: ${JSON.stringify(slug)}\nbranch: ${JSON.stringify(branch)}\nstatus: sealed\nstarted_at: ${JSON.stringify(started)}\n---\n\n# Run ${slug}\n`);
  teamPush(dir, `docs: foreign run ${name}`);
}

test("a drain keeps teammates' extra files and hand edits; an interim copy brings only files new or changed since it was archived", async () => {
  const b = "feat/ke";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "ke"])).code, 0);
  const dir = sealedRun(b, "ke");
  assert.equal((await archive(["ke"], wtOf(b))).code, 0);
  const team = teamClone("docs-team");
  const run = join(team, "sdlc", "runs", "2026-11-30-ke");
  writeFileSync(join(run, "extra.md"), "team extra\n");
  writeFileSync(join(run, "01-analysis.md"), "team edit\n");
  writeFileSync(join(run, "run.md"), `${readFileSync(join(run, "run.md"), "utf8")}\n## Team notes\n\nhand edit\n`);
  teamPush(team, "docs: team notes");
  writeFileSync(join(dir, "_note.md"), "Late note.\n");
  stashRun(common(), b, "ke", dir);
  writeState(common(), b, { ...readState(common(), b), stage: "abandoned" });
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(onMain("sdlc/runs/2026-11-30-ke/extra.md"), "team extra");
  assert.equal(onMain("sdlc/runs/2026-11-30-ke/01-analysis.md"), "team edit");
  const md = onMain("sdlc/runs/2026-11-30-ke/run.md");
  assert.match(md, /## Team notes\n\nhand edit/);
  assert.match(md, /Late note\./);
  assert.equal(frontmatter(md).status, "abandoned");
  assert.equal(existsSync(interim(b, "ke")), false);
});

test("re-archiving a run overwrites only the files it publishes; a migrated run's report.html and subdirs survive", async () => {
  const b = "feat/mr";
  await setup([b]);
  const dir = sealedRun(b, "mr");
  assert.equal((await archive(["mr"], wtOf(b))).code, 0);
  const team = teamClone("docs-team");
  const run = join(team, "sdlc", "runs", "2026-11-30-mr");
  writeFileSync(join(run, "report.html"), "<html></html>\n");
  mkdirSync(join(run, ".checkpoint"));
  writeFileSync(join(run, ".checkpoint", "_run.json"), "{}\n");
  teamPush(team, "docs: migrated extras");
  writeFileSync(join(dir, "01-analysis.md"), "rewritten\n");
  const r = await archive(["mr"], wtOf(b));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.path, "sdlc/runs/2026-11-30-mr");
  assert.equal(onMain("sdlc/runs/2026-11-30-mr/01-analysis.md"), "rewritten");
  assert.equal(onMain("sdlc/runs/2026-11-30-mr/report.html"), "<html></html>");
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-mr/.checkpoint/_run.json"));
});

test("abandon flips only the run whose started_at matches; another clone's same-slug run stays sealed", async () => {
  const b = "feat/sid";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "sid"])).code, 0);
  sealedRun(b, "sid");
  assert.equal((await archive(["sid"], wtOf(b))).code, 0);
  foreignRun("2026-11-29-sid", { branch: b, slug: "sid", started: "2026-11-29T09:00:00Z" });
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-sid/run.md")).status, "abandoned");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-29-sid/run.md")).status, "sealed");
});

test("the retried flip skips an older same-slug run of a reused branch name", async () => {
  const b = "feat/reuse";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "ru"])).code, 0);
  sealedRun(b, "ru");
  assert.equal((await archive(["ru"], wtOf(b))).code, 0);
  foreignRun("2026-10-01-ru", { branch: b, slug: "ru", started: "2026-10-01T09:00:00Z" });
  writeState(common(), b, { ...readState(common(), b), stage: "abandoned" });
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-ru/run.md")).status, "abandoned");
  assert.equal(frontmatter(onMain("sdlc/runs/2026-10-01-ru/run.md")).status, "sealed");
});

function ignoreOnDocsMain(rules) {
  const team = teamClone("docs-ignore");
  writeFileSync(join(team, ".gitignore"), rules);
  teamPush(team, "docs: ignore");
}

test("an archive dir ignored by the docs repo is refused, naming the rule; never deferred", async () => {
  ignoreOnDocsMain("sdlc/\n");
  await setup(["feat/ig"]);
  sealedRun("feat/ig", "ig");
  const before = docsR("rev-parse", "main");
  const r = await archive(["ig"], wtOf("feat/ig"));
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /\.gitignore:1:sdlc\//);
  assert.equal(docsR("rev-parse", "main"), before);
  assert.equal(existsSync(interim("feat/ig", "ig")), false);
});

test("a partially ignored archive (*.json) is refused with no stray run dirs", async () => {
  ignoreOnDocsMain("*.json\n");
  await setup(["feat/pj"]);
  sealedRun("feat/pj", "pj");
  const before = docsR("rev-parse", "main");
  for (let i = 0; i < 2; i += 1) {
    const r = await archive(["pj"], wtOf("feat/pj"));
    assert.equal(r.code, 1, r.text);
    assert.match(r.result.error, /\.gitignore:1:\*\.json/);
    assert.match(r.result.error, /_telemetry\.json/);
  }
  assert.equal(docsR("rev-parse", "main"), before);
  assert.equal(existsSync(join(intDocs(), "sdlc", "runs")), false);
  assert.equal(existsSync(interim("feat/pj", "pj")), false);
});

test("finish never creates _integration inline: it stashes the run and returns; the next archive drains it", async () => {
  await setup(["feat/fq"]);
  const dir = sealedRun("feat/fq", "fq", { sealed: false });
  const r = finishRun(dir, { enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null });
  assert.ok(r.sealed);
  assert.equal(r.archive.deferred, true);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "_integration")), false);
  assert.ok(existsSync(interim("feat/fq", "fq")));
  assert.ok(r.warnings.some((w) => /deferred/.test(w)), r.warnings.join("\n"));
  const drained = await archive([], fx.clone);
  assert.equal(drained.code, 0, drained.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-fq/run.md"));
});

test("finish does not wait out a busy lock", async () => {
  await setup(["feat/fw"]);
  assert.equal((await archive([], fx.clone)).code, 0);
  const dir = sealedRun("feat/fw", "fw", { sealed: false });
  const lock = acquireLock(common(), { branch: "someone-else" });
  let r;
  const t0 = Date.now();
  try {
    r = finishRun(dir, { enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null });
  } finally {
    lock.release();
  }
  assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
  assert.equal(r.archive.deferred, true);
  assert.ok(existsSync(interim("feat/fw", "fw")));
});

test("archive --quick defers instead of creating _integration", async () => {
  await setup(["feat/qk"]);
  sealedRun("feat/qk", "qk");
  const r = await archive(["qk", "--quick"], wtOf("feat/qk"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, true);
  assert.match(r.text, /warning: .*deferred/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "_integration")), false);
  assert.ok(existsSync(interim("feat/qk", "qk")));
});

test("archive fetches and resets only the docs checkout, never the code side", async () => {
  await setup(["feat/dc"]);
  assert.equal((await archive([], fx.clone)).code, 0);
  const intHead = fx.git(join(fx.clone, ".worktrees", "_integration"), "rev-parse", "HEAD");
  const codeBefore = fx.git(fx.clone, "rev-parse", "refs/remotes/origin/main");
  pushUnrelated("elsewhere", "elsewhere.txt");
  sealedRun("feat/dc", "dc");
  const r = await archive(["dc"], wtOf("feat/dc"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, false);
  assert.equal(fx.git(fx.clone, "rev-parse", "refs/remotes/origin/main"), codeBefore);
  assert.equal(fx.git(join(fx.clone, ".worktrees", "_integration"), "rev-parse", "HEAD"), intHead);
});

test("stashRun sweeps .tmp- and .old- leftovers older than an hour", () => {
  const root = mkdtempSync(join(tmpdir(), "sweep-"));
  try {
    const dir = join(root, "sdlc", "runs", stateKey("b"));
    const old = Date.now() / 1000 - 7200;
    for (const name of [".tmp-s-1-1-a", ".old-s-1-1-b", ".tmp-s-2-2-c"]) mkdirSync(join(dir, name), { recursive: true });
    for (const name of [".tmp-s-1-1-a", ".old-s-1-1-b"]) utimesSync(join(dir, name), old, old);
    const src = join(root, "src");
    mkdirSync(src);
    writeFileSync(join(src, "a.md"), "v1\n");
    stashRun(root, "b", "s", src);
    assert.deepEqual(readdirSync(dir).sort(), [".tmp-s-2-2-c", "s"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deferred archive records its error; a later successful archive clears it", async () => {
  await setup(["feat/le"]);
  sealedRun("feat/le", "le");
  const lock = acquireLock(common(), { branch: "someone-else" });
  try {
    assert.equal((await archive(["le", "--wait", "0"], wtOf("feat/le"))).result.deferred, true);
  } finally {
    lock.release();
  }
  const errFile = join(common(), "sdlc", "runs", ".last-error.json");
  const rec = JSON.parse(readFileSync(errFile, "utf8"));
  assert.match(rec.error, /lock/);
  assert.match(rec.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal((await archive([], fx.clone)).code, 0);
  assert.equal(existsSync(errFile), false);
});

test("unattended archive callers get a long Bash timeout and --quick", () => {
  const recorder = readFileSync(RECORDER, "utf8");
  assert.match(recorder, /archive \{task_slug\} --quick --json/);
  assert.match(recorder, /timeout: 600000/);
  assert.match(recorder, /journal_path[^\n]*ignored in docs_repo mode/);
  const skill = readFileSync(fileURLToPath(new URL("../../../plugins/sdlc/skills/pipeline-orchestrator/SKILL.md", import.meta.url)), "utf8");
  const step5b = skill.slice(skill.indexOf("### Step 5b"), skill.indexOf("### Step 6"));
  assert.match(step5b, /timeout: 600000/);
  const land = readFileSync(fileURLToPath(new URL("../../../plugins/sdlc/commands/land.md", import.meta.url)), "utf8");
  assert.match(land, /\| `\/sdlc:land archive \[<slug>\][^`]*` \| `archive /);
  assert.match(land, /## Retrying the run archive/);
});

test("a symlink in the archived run dir is replaced, never written through", async () => {
  const b = "feat/sl";
  await setup([b]);
  const dir = sealedRun(b, "sl");
  assert.equal((await archive(["sl"], wtOf(b))).code, 0);
  const outside = join(fx.root, "outside.md");
  writeFileSync(outside, "keep me\n");
  const team = teamClone("docs-team");
  const run = join(team, "sdlc", "runs", "2026-11-30-sl");
  rmSync(join(run, "01-analysis.md"));
  symlinkSync(outside, join(run, "01-analysis.md"));
  teamPush(team, "docs: symlink");
  writeFileSync(join(dir, "01-analysis.md"), "fresh\n");
  const r = await archive(["sl"], wtOf(b));
  assert.equal(r.code, 0, r.text);
  assert.equal(readFileSync(outside, "utf8"), "keep me\n");
  assert.equal(onMain("sdlc/runs/2026-11-30-sl/01-analysis.md"), "fresh");
});

test("land and abandon drain the interim store: no archive-pending afterwards", async () => {
  const b = "feat/dr";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["dr"] });
  sealedRun(b, "dr");
  assert.equal((await archive(["dr"], wtOf(b))).code, 0);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(interim(b, "dr")), false);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-dr/run.md")).status, "landed");
  const ab = "feat/dra";
  await setup([ab]);
  assert.equal((await mark([ab, "in-progress", "--run", "dra"])).code, 0);
  sealedRun(ab, "dra");
  assert.equal((await archive(["dra"], wtOf(ab))).code, 0);
  assert.equal((await abandon([ab])).code, 0);
  assert.equal(existsSync(interim(ab, "dra")), false);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-dra/run.md")).status, "abandoned");
  assert.deepEqual(doctorChecks(fx.clone).filter((f) => f.id === "archive-pending"), []);
});

test("a project's first run, deferred at seal because _integration did not exist, is published by its first land", async () => {
  const b = "feat/first";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["first"] });
  const dir = sealedRun(b, "first", { sealed: false });
  const f = finishRun(dir, { enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null });
  assert.equal(f.archive.deferred, true);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "_integration")), false);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-first/run.md")).status, "landed");
  assert.equal(existsSync(interim(b, "first")), false);
  assert.deepEqual(doctorChecks(fx.clone).filter((f) => f.id === "archive-pending"), []);
});

test("a run whose telemetry lacks started_at is identified by its .checkpoint/_started_at anchor", async () => {
  const b = "feat/an";
  await setup([b]);
  const dir = sealedRun(b, "an", { started: null });
  writeFileSync(join(dir, ".checkpoint", "_started_at"), "1764496800\n");
  const day = new Date(1764496800 * 1000).toISOString().slice(0, 10);
  assert.equal((await archive(["an"], wtOf(b))).code, 0);
  writeFileSync(join(dir, "_note.md"), "Second pass.\n");
  const r = await archive(["an"], wtOf(b));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.path, `sdlc/runs/${day}-an`);
  const fm = frontmatter(onMain(`sdlc/runs/${day}-an/run.md`));
  assert.equal(fm.started_at, new Date(1764496800 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"));
  assert.equal(hasOnMain(`sdlc/runs/${day}-an.2/run.md`), false);
});

test("a file added after the first archive (_aar.md) survives the drain at land", async () => {
  const b = "feat/aar";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["aar"] });
  const dir = sealedRun(b, "aar");
  assert.equal((await archive(["aar"], wtOf(b))).code, 0);
  writeFileSync(join(dir, "_aar.md"), "# AAR — aar\n");
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(onMain("sdlc/runs/2026-11-30-aar/_aar.md"), "# AAR — aar");
  assert.equal(existsSync(interim(b, "aar")), false);
});

test("a file the docs repo ignores is kept under runs-kept, never deleted with the interim copy", async () => {
  ignoreOnDocsMain("*.private.md\n");
  const b = "feat/kp";
  await setup([b]);
  const dir = sealedRun(b, "kp");
  writeFileSync(join(dir, "notes.private.md"), "private\n");
  stashRun(common(), b, "kp", dir);
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  const kept = join(common(), "sdlc", "runs-kept", stateKey(b), "kp", "notes.private.md");
  assert.equal(readFileSync(kept, "utf8"), "private\n");
  assert.ok(r.result.warnings.some((w) => w.includes(kept)), r.result.warnings.join("\n"));
  assert.equal(existsSync(interim(b, "kp")), false);
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-kp/notes.private.md"), false);
  assert.deepEqual(doctorChecks(fx.clone).filter((f) => f.id === "archive-pending"), []);
});

function symlinkOnDocsMain(name, target) {
  const team = teamClone("docs-link");
  rmSync(join(team, name), { recursive: true, force: true });
  symlinkSync(target, join(team, name));
  teamPush(team, `docs: ${name} is a symlink`);
}

test("a committed symlink in a parent of the archive is refused and recorded; nothing is written through it", async () => {
  const outside = join(fx.root, "outside");
  mkdirSync(outside);
  symlinkOnDocsMain("sdlc", outside);
  await setup(["feat/ps"]);
  sealedRun("feat/ps", "ps");
  for (const r of [await archive(["ps"], wtOf("feat/ps")), await archive([], fx.clone)]) {
    assert.equal(r.code, 1, r.text);
    assert.match(r.result.error, /symlink/);
    assert.match(r.result.error, /sdlc/);
  }
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(existsSync(interim("feat/ps", "ps")), false);
  assert.match(JSON.parse(readFileSync(join(common(), "sdlc", "runs", ".last-error.json"), "utf8")).error, /symlink/);
});

test("an unattended archive commit that hangs (a slow hook, a pinentry) times out and defers; the next archive succeeds", async () => {
  await setup(["feat/hk"]);
  assert.equal((await archive([], fx.clone)).code, 0);
  const hooks = join(fx.root, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nsleep 5\n");
  chmodSync(join(hooks, "pre-commit"), 0o755);
  fx.git(intDocs(), "config", "core.hooksPath", hooks);
  sealedRun("feat/hk", "hk");
  const t0 = Date.now();
  const r = archiveRun({ cwd: wtOf("feat/hk"), slug: "hk", quick: true }, { commitTimeoutMs: 1000 });
  assert.ok(Date.now() - t0 < 4500, `took ${Date.now() - t0} ms`);
  assert.equal(r.deferred, true);
  assert.ok(existsSync(interim("feat/hk", "hk")));
  fx.git(intDocs(), "config", "--unset", "core.hooksPath");
  const next = await archive([], fx.clone);
  assert.equal(next.code, 0, next.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-hk/run.md"));
});

const quietFinish = (dir) => finishRun(dir, { enrich: () => ({}), renderReport: () => ({ htmlPath: "x.html" }), skillScope: () => null });

test("a run first published by a drain gets a publish record in its worktree, so a later local edit reaches the archive at land", async () => {
  const b = "feat/pr1";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["pr1"] });
  const dir = sealedRun(b, "pr1", { sealed: false });
  assert.equal(quietFinish(dir).archive.deferred, true);
  const drained = await archive([], fx.clone);
  assert.equal(drained.code, 0, drained.text);
  assert.ok(existsSync(join(dir, ".checkpoint", "_archived.manifest")));
  writeFileSync(join(dir, "01-analysis.md"), "edited\n");
  writeFileSync(join(dir, "_aar.md"), "# AAR\n");
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(onMain("sdlc/runs/2026-11-30-pr1/01-analysis.md"), "edited");
  assert.equal(onMain("sdlc/runs/2026-11-30-pr1/_aar.md"), "# AAR");
});

test("without a publish record, a changed file is kept under runs-kept, never dropped; a failed record write is a warning", { skip: process.getuid?.() === 0 }, async () => {
  const b = "feat/pr2";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["pr2"] });
  const dir = sealedRun(b, "pr2", { sealed: false });
  assert.equal(quietFinish(dir).archive.deferred, true);
  chmodSync(join(dir, ".checkpoint"), 0o500);
  let drained;
  try {
    drained = await archive([], fx.clone);
  } finally {
    chmodSync(join(dir, ".checkpoint"), 0o755);
  }
  assert.equal(drained.code, 0, drained.text);
  assert.ok(drained.result.warnings.some((w) => /_archived\.manifest/.test(w)), drained.result.warnings.join("\n"));
  assert.equal(existsSync(join(dir, ".checkpoint", "_archived.manifest")), false);
  writeFileSync(join(dir, "01-analysis.md"), "edited\n");
  writeFileSync(join(dir, "_aar.md"), "# AAR\n");
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(onMain("sdlc/runs/2026-11-30-pr2/01-analysis.md"), "facts of pr2");
  assert.equal(onMain("sdlc/runs/2026-11-30-pr2/_aar.md"), "# AAR");
  const kept = join(common(), "sdlc", "runs-kept", stateKey(b), "pr2", "01-analysis.md");
  assert.equal(readFileSync(kept, "utf8"), "edited\n");
  assert.ok(r.result.warnings.some((w) => w.includes(kept)), r.result.warnings.join("\n"));
  const [f] = doctorChecks(fx.clone).filter((x) => x.id === "archive-kept");
  assert.match(f.message, /1 file/);
  assert.ok(f.message.includes(join(common(), "sdlc", "runs-kept")));
});

test("an interim run whose archive path is ignored waits on its own; an unrelated run still archives", async () => {
  ignoreOnDocsMain("*private*\n");
  await setup(["feat/bl"]);
  const blocked = sealedRun("feat/bl", "add-private-notes");
  stashRun(common(), "feat/bl", "add-private-notes", blocked);
  await setup(["feat/ok"]);
  sealedRun("feat/ok", "ok1");
  const r = await archive(["ok1"], wtOf("feat/ok"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, false);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-ok1/run.md"));
  assert.ok(r.result.warnings.some((w) => /add-private-notes/.test(w) && /runs_archive/.test(w) && !/docs_repo\.runs_archive/.test(w)), r.result.warnings.join("\n"));
  assert.ok(existsSync(interim("feat/bl", "add-private-notes")));
  assert.match(JSON.parse(readFileSync(join(common(), "sdlc", "runs", ".last-error.json"), "utf8")).error, /add-private-notes/);
  const drain = await archive([], fx.clone);
  assert.equal(drain.code, 0, drain.text);
  assert.ok(existsSync(interim("feat/bl", "add-private-notes")));
});

test("an ignored artifact with a non-ASCII name is detected and left out; the run still archives", async () => {
  ignoreOnDocsMain("notes-*.md\n");
  await setup(["feat/na"]);
  const dir = sealedRun("feat/na", "na");
  writeFileSync(join(dir, "notes-ü.md"), "umlaut\n");
  const r = await archive(["na"], wtOf("feat/na"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, false, r.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-na/run.md"));
  assert.ok(r.result.warnings.some((w) => w.includes("notes-ü.md")), r.result.warnings.join("\n"));
});

test("a <slug>.2 interim copy of a run already archived from its worktree reconciles into the same archived dir", async () => {
  const b = "feat/dd";
  await setup([b]);
  const dir = sealedRun(b, "dd");
  assert.equal((await archive(["dd"], wtOf(b))).code, 0);
  const store = join(common(), "sdlc", "runs", stateKey(b));
  mkdirSync(join(store, "dd"), { recursive: true });
  writeFileSync(join(store, "dd", "_telemetry.json"), JSON.stringify({ task_slug: "dd", started_at: "2026-11-01T00:00:00Z" }));
  stashRun(common(), b, "dd", dir);
  assert.ok(existsSync(join(store, "dd.2")));
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-dd.2/run.md"), false);
  assert.ok(hasOnMain("sdlc/runs/2026-11-01-dd/run.md"));
});

test("a symlinked dated run dir is never read or written by a status flip", async () => {
  const b = "feat/sf";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "sf"])).code, 0);
  sealedRun(b, "sf");
  assert.equal((await archive(["sf"], wtOf(b))).code, 0);
  const outside = join(fx.root, "outside-run");
  mkdirSync(outside);
  const body = `---\nslug: "sf"\nbranch: ${JSON.stringify(b)}\nstatus: sealed\nstarted_at: "2026-11-30T10:00:00Z"\n---\n`;
  writeFileSync(join(outside, "run.md"), body);
  symlinkOnDocsMain("sdlc/runs/2026-11-29-sf", outside);
  writeState(common(), b, { ...readState(common(), b), stage: "abandoned" });
  const r = await archive([], fx.clone);
  assert.equal(r.code, 0, r.text);
  assert.equal(readFileSync(join(outside, "run.md"), "utf8"), body);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-sf/run.md")).status, "abandoned");
});

test("the drain publishes only real runs: rollup/, an empty dir and an AAR-only dir never become archived runs; nothing is lost", async () => {
  const b = "feat/nr";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["real"] });
  sealedRun(b, "real");
  const plans = join(wtOf(b), "docs", "plans");
  mkdirSync(join(plans, "rollup"));
  writeFileSync(join(plans, "rollup", "index.html"), "<html></html>\n");
  mkdirSync(join(plans, "leftover"));
  mkdirSync(join(plans, "aar-only"));
  writeFileSync(join(plans, "aar-only", "_aar.md"), "# AAR\n");
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-real/run.md"));
  const dirs = docsR("ls-tree", "--name-only", "main", "sdlc/runs/").split("\n");
  assert.deepEqual(dirs.filter((d) => /rollup|leftover|aar-only/.test(d)), []);
  assert.equal(readFileSync(join(common(), "sdlc", "runs-kept", stateKey(b), "aar-only", "_aar.md"), "utf8"), "# AAR\n");
  assert.deepEqual(readdirSync(join(common(), "sdlc", "runs", stateKey(b))), []);
  const [kept] = doctorChecks(fx.clone).filter((f) => f.id === "archive-kept");
  assert.match(kept.message, /1 file/);
});

test("a run.md with CRLF line endings is still flipped (kept worktree: no drain regenerates it)", async () => {
  const b = "feat/crlf";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "crlf"])).code, 0);
  sealedRun(b, "crlf");
  assert.equal((await archive(["crlf"], wtOf(b))).code, 0);
  const team = teamClone("docs-crlf");
  const file = join(team, "sdlc", "runs", "2026-11-30-crlf", "run.md");
  writeFileSync(file, `${readFileSync(file, "utf8")}\n## Team\n\nkept\n`.replace(/\n/g, "\r\n"));
  teamPush(team, "docs: crlf");
  assert.equal((await abandon([b, "--keep-worktree"])).code, 0);
  const md = onMain("sdlc/runs/2026-11-30-crlf/run.md").replace(/\r\n/g, "\n");
  assert.equal(frontmatter(md).status, "abandoned");
  assert.match(md, /## Team\n\nkept/);
});

test("a core.autocrlf=true user config does not hide run.md from a status flip", async () => {
  const gc = join(fx.root, "gitconfig-crlf");
  writeFileSync(gc, "[core]\n\tautocrlf = true\n");
  process.env.GIT_CONFIG_GLOBAL = gc;
  const b = "feat/acr";
  await setup([b]);
  assert.equal((await mark([b, "in-progress", "--run", "acr"])).code, 0);
  sealedRun(b, "acr");
  assert.equal((await archive(["acr"], wtOf(b))).code, 0);
  rmSync(join(fx.clone, ".worktrees", "_integration"), { recursive: true, force: true });
  fx.git(fx.clone, "worktree", "prune");
  assert.equal((await abandon([b, "--keep-worktree"])).code, 0);
  assert.equal(frontmatter(onMain("sdlc/runs/2026-11-30-acr/run.md").replace(/\r\n/g, "\n")).status, "abandoned");
});

test("cleanup drains the runs it preserved", async () => {
  const b = "feat/cd";
  await prepared(b);
  writeState(common(), b, { ...readState(common(), b), runs: ["cd"] });
  sealedRun(b, "cd");
  const landed = await land([b, "--keep"]);
  assert.equal(landed.code, 0, landed.text);
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-cd/run.md"), false);
  const r = await cleanup([b]);
  assert.equal(r.code, 0, r.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-cd/run.md"));
  assert.equal(existsSync(interim(b, "cd")), false);
});

test("an unreadable interim key dir never fails a successful land", { skip: process.getuid?.() === 0 }, async () => {
  const bad = join(common(), "sdlc", "runs", "zz");
  mkdirSync(bad, { recursive: true });
  chmodSync(bad, 0o000);
  try {
    const b = "feat/ur";
    await prepared(b);
    const r = await land([b]);
    assert.equal(r.code, 0, r.text);
  } finally {
    chmodSync(bad, 0o755);
  }
});

function rejectSecretsOnDocsRemote() {
  const hook = join(fx.docsRemote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nwhile read old new ref; do\n  if git diff \"$old\" \"$new\" | grep -q AKIAFAKE; then echo \"push rejected: secret found\" >&2; exit 1; fi\ndone\nexit 0\n");
  chmodSync(hook, 0o755);
}

test("each archived run is its own commit: a remote-rejected interim run blocks only itself", async () => {
  rejectSecretsOnDocsRemote();
  await setup(["feat/sec"]);
  const bad = sealedRun("feat/sec", "sec");
  writeFileSync(join(bad, "04-security.md"), "found key AKIAFAKE in config\n");
  stashRun(common(), "feat/sec", "sec", bad);
  await setup(["feat/clean"]);
  sealedRun("feat/clean", "clean1");
  const r = await archive(["clean1"], wtOf("feat/clean"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.deferred, false, r.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-clean1/run.md"));
  assert.equal(hasOnMain("sdlc/runs/2026-11-30-sec/run.md"), false);
  assert.ok(existsSync(interim("feat/sec", "sec")));
  assert.ok(r.result.warnings.some((w) => /sec/.test(w) && /secret found/.test(w)), r.result.warnings.join("\n"));
  const errFile = join(common(), "sdlc", "runs", stateKey("feat/sec"), ".sec.error.json");
  assert.match(JSON.parse(readFileSync(errFile, "utf8")).error, /secret found/);
  await setup(["feat/c2"]);
  const c2 = sealedRun("feat/c2", "c2");
  stashRun(common(), "feat/c2", "c2", c2);
  const drain = await archive([], fx.clone);
  assert.equal(drain.code, 0, drain.text);
  assert.ok(hasOnMain("sdlc/runs/2026-11-30-c2/run.md"));
  assert.equal(existsSync(interim("feat/c2", "c2")), false);
  assert.ok(existsSync(interim("feat/sec", "sec")));
  const [pending] = doctorChecks(fx.clone).filter((f) => f.id === "archive-pending");
  assert.match(pending.message, /feat\/sec\/sec/);
  assert.match(pending.message, /secret found/);
});

test("the publish record is not a .json file, so resume never reads it as a unit checkpoint", async () => {
  await setup(["feat/mf"]);
  const dir = sealedRun("feat/mf", "mf");
  assert.equal((await archive(["mf"], wtOf("feat/mf"))).code, 0);
  assert.ok(existsSync(join(dir, ".checkpoint", "_archived.manifest")));
  assert.deepEqual(readdirSync(join(dir, ".checkpoint")).filter((f) => f.endsWith(".json") && f.startsWith("_archived")), []);
  assert.deepEqual(loadCheckpoints(join(dir, ".checkpoint")).warnings, []);
});

test("a publish record written before nested paths existed (top-level names only) still drives the re-archive", async () => {
  const b = "feat/oldm";
  await setup([b]);
  const dir = sealedRun(b, "oldm");
  assert.equal((await archive(["oldm"], wtOf(b))).code, 0);
  const file = join(dir, ".checkpoint", "_archived.manifest");
  const flat = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(flat.files).sort(), ["01-analysis.md", "_telemetry.json"]);
  const before = docsR("rev-parse", "main");
  writeFileSync(join(dir, "report.html"), "<html></html>\n");
  mkdirSync(join(dir, "qa"));
  writeFileSync(join(dir, "qa", "shot.png"), Buffer.alloc(4, 9));
  const r = await archive(["oldm"], wtOf(b));
  assert.equal(r.code, 0, r.text);
  const changed = docsR("diff", "--name-only", before, "main").split("\n").sort();
  assert.deepEqual(changed, ["qa/shot.png", "report.html", "run.md"].map((f) => `sdlc/runs/2026-11-30-oldm/${f}`), "unchanged top-level files are not republished");
  const now = JSON.parse(readFileSync(file, "utf8")).files;
  assert.equal(now["01-analysis.md"], flat.files["01-analysis.md"]);
  assert.ok(now["qa/shot.png"], "the record gains the nested path");
});
