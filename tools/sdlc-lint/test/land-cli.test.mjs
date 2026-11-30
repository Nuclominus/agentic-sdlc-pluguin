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
