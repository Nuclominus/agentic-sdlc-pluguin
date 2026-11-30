import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { doctorChecks, run as doctorRun, MIN_GIT } from "../../../plugins/sdlc/tools/land/doctor.mjs";
import { writeState } from "../../../plugins/sdlc/tools/land/state.mjs";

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

function writeConfig(body = `docs_repo:\n  path: ${DOCS}\n`) {
  mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), body);
}

const common = () => join(fx.clone, ".git");
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const lockPath = () => join(common(), "sdlc-merge.lock");
const holder = (pid, host = hostname()) => JSON.stringify({ pid, host, branch: "feat-x", started_at: "2026-01-01T00:00:00Z" });
const find = (fs, id) => fs.filter((f) => f.id === id);

beforeEach(() => {
  fx = makeFixture({ docsPath: DOCS });
  isolate(fx.root);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fx.cleanup();
});

test("MIN_GIT is 2.33.0", () => {
  assert.deepEqual(MIN_GIT, [2, 33, 0]);
});

test("git-version: ok at or above the minimum, error below", () => {
  assert.equal(find(doctorChecks(fx.clone, { gitVersion: () => [2, 33, 0] }), "git-version")[0].level, "ok");
  const [f] = find(doctorChecks(fx.clone, { gitVersion: () => [2, 30, 1] }), "git-version");
  assert.equal(f.level, "error");
  assert.match(f.message, /2\.30\.1/);
  assert.ok(f.fix);
});

test("nothing applies: only git-version, every finding has the full shape", () => {
  fx.git(fx.clone, "rm", "-q", "-f", ".gitmodules", DOCS);
  const fs = doctorChecks(fx.clone);
  assert.deepEqual(fs.map((f) => f.id), ["git-version"]);
  for (const f of fs) assert.deepEqual(Object.keys(f).sort(), ["fix", "id", "level", "message"]);
});

test("gitmodules-without-config: warn with a YAML snippet naming the first submodule", () => {
  const [f] = find(doctorChecks(fx.clone), "gitmodules-without-config");
  assert.equal(f.level, "warn");
  assert.match(f.fix, new RegExp(`docs_repo:\\n\\s+path: ${DOCS}`));
});

test("gitmodules-without-config: absent once docs_repo is configured", () => {
  writeConfig();
  assert.equal(find(doctorChecks(fx.clone), "gitmodules-without-config").length, 0);
});

test("worktrees-ignored: ok when ignored, error with the .gitignore line when not", () => {
  writeConfig();
  assert.equal(find(doctorChecks(fx.clone), "worktrees-ignored")[0].level, "ok");
  writeFileSync(join(fx.clone, ".gitignore"), "");
  const [f] = find(doctorChecks(fx.clone), "worktrees-ignored");
  assert.equal(f.level, "error");
  assert.equal(f.fix, "/.worktrees/");
});

test("worktrees-ignored: not reported when docs_repo is not enabled", () => {
  writeFileSync(join(fx.clone, ".gitignore"), "");
  assert.equal(find(doctorChecks(fx.clone), "worktrees-ignored").length, 0);
});

test("docs-plans-overlap: reported on its own id, not duplicated in config-warnings", () => {
  writeConfig("docs_repo:\n  path: docs/plans\n");
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "docs-plans-overlap")[0].level, "error");
  assert.equal(find(fs, "config-warnings").length, 0);
});

test("config-warnings: any other config warning is a warn", () => {
  writeConfig("docs_repo:\n  path: not-a-submodule\n");
  const fs = doctorChecks(fx.clone);
  const ws = find(fs, "config-warnings");
  assert.equal(ws.length, 1);
  assert.equal(ws[0].level, "warn");
  assert.match(ws[0].message, /not a submodule path/);
});

test("stale-lock: dead pid on this host is a warn with the release command", () => {
  writeFileSync(lockPath(), holder(deadPid()));
  const [f] = find(doctorChecks(fx.clone), "stale-lock");
  assert.equal(f.level, "warn");
  assert.match(f.fix, /cli\.mjs" doctor --release-lock/);
});

test("stale-lock: live, foreign-host and corrupt holders never offer a release", () => {
  for (const body of [holder(process.pid), holder(deadPid(), "other-host"), "not json"]) {
    writeFileSync(lockPath(), body);
    const [f] = find(doctorChecks(fx.clone), "stale-lock");
    assert.equal(f.level, "warn");
    assert.match(f.message, /lock held by/);
    assert.equal(f.fix, null);
  }
});

test("stale-leftovers: parked .stale file and an old .reclaim are warned, a fresh .reclaim is not", () => {
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 0);
  const stalePath = parked(`sdlc-merge.lock.${deadPid()}.stale`, 60000);
  const [f] = find(doctorChecks(fx.clone), "stale-leftovers");
  assert.equal(f.level, "warn");
  assert.match(f.fix, /doctor --sweep-stale/);
  rmSync(stalePath);
  writeFileSync(join(common(), "sdlc-merge.lock.reclaim"), "{}");
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 0);
  const old = new Date(Date.now() - 60000);
  utimesSync(join(common(), "sdlc-merge.lock.reclaim"), old, old);
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 1);
});

test("failed-branches: a failed state warns with its next_action", () => {
  writeState(common(), "feat/x", { branch: "feat/x", stage: "failed", failed_at: "landing:gitlink-bumped", reason: "push rejected", next_action: "run land again", runs: [], history: [] });
  writeState(common(), "ok", { branch: "ok", stage: "in-progress", runs: [], history: [] });
  const fs = find(doctorChecks(fx.clone), "failed-branches");
  assert.equal(fs.length, 1);
  assert.equal(fs[0].level, "warn");
  assert.match(fs[0].message, /feat\/x/);
  assert.match(fs[0].fix, /run land again/);
});

test("corrupt-state: a corrupt state file is named", () => {
  const dir = join(common(), "sdlc", "land");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bad.json"), "{nope");
  const [f] = find(doctorChecks(fx.clone), "corrupt-state");
  assert.equal(f.level, "warn");
  assert.match(f.message, /bad\.json/);
});

test("run: read-only by default, exit 0 even with errors, result shape", async () => {
  writeConfig();
  writeFileSync(join(fx.clone, ".gitignore"), "");
  writeFileSync(lockPath(), holder(deadPid()));
  const r = await doctorRun([], { cwd: fx.clone, json: true, verb: "doctor" });
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.result).sort(), ["actions", "findings", "warnings"]);
  assert.deepEqual(r.result.actions, []);
  assert.ok(existsSync(lockPath()));
  assert.match(r.text, /worktrees-ignored/);
});

test("--release-lock: removes a stale lock and reports the action", async () => {
  writeFileSync(lockPath(), holder(deadPid()));
  const r = await doctorRun(["--release-lock"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(r.code, 0, r.text);
  assert.equal(existsSync(lockPath()), false);
  assert.equal(r.result.actions.length, 1);
});

test("--release-lock: refuses a live, foreign or corrupt holder and an absent lock", async () => {
  for (const body of [holder(process.pid), holder(deadPid(), "other-host"), "not json", null]) {
    if (body !== null) writeFileSync(lockPath(), body);
    const r = await doctorRun(["--release-lock"], { cwd: fx.clone, json: false, verb: "doctor" });
    assert.equal(r.code, 1);
    if (body !== null) assert.ok(existsSync(lockPath()));
  }
});

test("--sweep-stale: removes .stale files and an old .reclaim, never the live lock", async () => {
  writeFileSync(lockPath(), holder(process.pid));
  const stalePath = parked(`sdlc-merge.lock.${deadPid()}.stale`, 60000);
  writeFileSync(join(common(), "sdlc-merge.lock.reclaim"), "{}");
  const old = new Date(Date.now() - 60000);
  utimesSync(join(common(), "sdlc-merge.lock.reclaim"), old, old);
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.actions.length, 2);
  assert.ok(existsSync(lockPath()));
  assert.equal(existsSync(stalePath), false);
  assert.equal(existsSync(join(common(), "sdlc-merge.lock.reclaim")), false);
});

test("--sweep-stale: keeps a fresh .reclaim", async () => {
  writeFileSync(join(common(), "sdlc-merge.lock.reclaim"), "{}");
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result.actions, []);
  assert.ok(existsSync(join(common(), "sdlc-merge.lock.reclaim")));
});

test("run: unknown flag is a usage error", async () => {
  const r = await doctorRun(["--bogus"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(r.code, 2);
});

const parked = (name, ageMs) => {
  const p = join(common(), name);
  writeFileSync(p, "{}");
  const t = new Date(Date.now() - ageMs);
  utimesSync(p, t, t);
  return p;
};

test("stale-leftovers and sweep: a .stale whose pid is alive is in use, never reported or removed", async () => {
  const p = parked(`sdlc-merge.lock.${process.pid}.stale`, 60000);
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 0);
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.deepEqual(r.result.actions, []);
  assert.ok(existsSync(p));
});

test("stale-leftovers and sweep: a fresh .stale is neither reported nor swept", async () => {
  const p = parked(`sdlc-merge.lock.${deadPid()}.stale`, 0);
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 0);
  await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.ok(existsSync(p));
});

test("stale-leftovers and sweep: an old .stale with a dead pid is reported and swept", async () => {
  const p = parked(`sdlc-merge.lock.${deadPid()}.stale`, 60000);
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 1);
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(r.result.actions.length, 1);
  assert.equal(existsSync(p), false);
});

test("--release-lock: a fresh lock created after the staleness judgment survives", async () => {
  const { releaseStaleLock } = await import("../../../plugins/sdlc/tools/land/lock.mjs");
  writeFileSync(lockPath(), holder(deadPid()));
  const fresh = holder(process.pid);
  const r = releaseStaleLock(common(), {
    onStep: (s) => {
      if (s === "judged") {
        rmSync(lockPath());
        writeFileSync(lockPath(), fresh);
      }
    },
  });
  assert.equal(r.released, false);
  assert.equal((await import("node:fs")).readFileSync(lockPath(), "utf8"), fresh);
});
