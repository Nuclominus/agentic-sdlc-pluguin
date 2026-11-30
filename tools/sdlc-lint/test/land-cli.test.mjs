import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

test("stub verb --json prints exactly one JSON object and exits 1", () => {
  for (const v of ["setup", "mark", "land", "status", "abandon", "cleanup", "doctor"]) {
    const r = run(v, "--json");
    assert.equal(r.status, 1, v);
    assert.deepEqual(JSON.parse(r.stdout), { error: "not implemented" }, v);
  }
});

test("stub verb without --json prints the text", () => {
  const r = run("status");
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /not implemented/);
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
    abandon: "retire.mjs", cleanup: "retire.mjs", doctor: "doctor.mjs",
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
