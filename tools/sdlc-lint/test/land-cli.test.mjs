import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = fileURLToPath(new URL("../../../plugins/sdlc/tools/land/cli.mjs", import.meta.url));
const run = (...a) => spawnSync("node", [CLI, ...a], { encoding: "utf8" });

test("unknown verb exits 2 with usage on stderr", () => {
  const r = run("bogus");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});

test("missing verb exits 2", () => {
  assert.equal(run().status, 2);
  assert.equal(run("--json").status, 2);
});

test("a verb usage error with --json prints exactly one JSON object and exits 2", () => {
  const r = run("status", "--bogus", "--json");
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /bogus/);
});

test("a verb usage error without --json prints the text", () => {
  const r = run("status", "--bogus");
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /bogus/);
});

test("usage error with --json prints one JSON object on stdout and usage on stderr", () => {
  for (const a of [["--json"], ["bogus", "--json"]]) {
    const r = run(...a);
    assert.equal(r.status, 2);
    const o = JSON.parse(r.stdout);
    assert.equal(o.error, "usage");
    assert.match(o.usage, /usage/);
    assert.match(r.stderr, /usage/);
  }
});

test("importing cli.mjs does not exit and exposes VERBS", async () => {
  const { VERBS } = await import("../../../plugins/sdlc/tools/land/cli.mjs");
  assert.deepEqual(VERBS, {
    setup: "setup.mjs", mark: "mark.mjs", land: "land.mjs", status: "status.mjs",
    abandon: "retire.mjs", cleanup: "retire.mjs", doctor: "doctor.mjs", archive: "archive.mjs",
    "migrate-runs": "migrate-runs.mjs",
  });
});

test("render fails closed without a numeric code and prints {} for no result", async () => {
  const { render } = await import("../../../plugins/sdlc/tools/land/cli.mjs");
  assert.deepEqual(render({ result: { ok: true } }, true), { code: 1, stdout: '{"ok":true}', stderr: "" });
  assert.deepEqual(render({ code: "0" }, true), { code: 1, stdout: "{}", stderr: "" });
  assert.deepEqual(render(undefined, true), { code: 1, stdout: "{}", stderr: "" });
  assert.deepEqual(render({ code: 0, result: {}, text: "ok" }, false), { code: 0, stdout: "ok", stderr: "" });
  assert.equal(render({ code: 3, result: { error: "busy" } }, false).stderr, "busy");
});

test("a large piped --json result is flushed completely before exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "land-verbs-"));
  writeFileSync(join(dir, "status.mjs"), 'export async function run() { return { code: 0, result: { blob: "x".repeat(300000) } }; }\n');
  copyFileSync(CLI, join(dir, "cli.mjs"));
  const r = spawnSync("sh", ["-c", `node "$0" status --json | cat`, join(dir, "cli.mjs")], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(JSON.parse(r.stdout).blob.length, 300000);
});

test("land without a branch is a usage error with one JSON object", () => {
  const r = run("land", "--json");
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /usage: land <branch>/);
});

test("--json may precede the verb", () => {
  const r = run("--json", "status", "--bogus");
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /bogus/);
});
