import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, rmSync, utimesSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { seedLegacyLayout } from "./helpers/legacy-layout.mjs";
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

test("lock-held: a live holder is ok under its own id, never stale-lock", () => {
  writeFileSync(lockPath(), holder(process.pid));
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "stale-lock").length, 0);
  const [f] = find(fs, "lock-held");
  assert.equal(f.level, "ok");
  assert.match(f.message, new RegExp(`pid ${process.pid}`));
  assert.match(f.message, /feat-x/);
  assert.match(f.message, /2026-01-01/);
  assert.equal(f.fix, null);
});

test("lock-unreadable: a corrupt lock warns with a manual removal fix naming the path", () => {
  writeFileSync(lockPath(), "not json");
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "stale-lock").length, 0);
  const [f] = find(fs, "lock-unreadable");
  assert.equal(f.level, "warn");
  assert.ok(f.fix.includes(lockPath()));
  assert.match(f.fix, /no land is running/);
});

test("stale-lock: foreign-host dead holder is not stale and not offered a release", () => {
  writeFileSync(lockPath(), holder(deadPid(), "other-host"));
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "stale-lock").length, 0);
  assert.equal(find(fs, "lock-held")[0].fix, null);
});

test("fixes use the absolute path of an existing cli.mjs", () => {
  writeFileSync(lockPath(), holder(deadPid()));
  const [f] = find(doctorChecks(fx.clone), "stale-lock");
  const m = /node "([^"]+)"/.exec(f.fix);
  assert.ok(m, f.fix);
  assert.ok(isAbsolute(m[1]));
  assert.ok(existsSync(m[1]));
  assert.ok(!f.fix.includes("CLAUDE_PLUGIN_ROOT"));
});

test("leftovers: an old .reclaim.<pid>.stale with a dead pid is reported and swept", async () => {
  const p = parked(`sdlc-merge.lock.reclaim.${deadPid()}.stale`, 60000);
  assert.equal(find(doctorChecks(fx.clone), "stale-leftovers").length, 1);
  const live = parked(`sdlc-merge.lock.reclaim.${process.pid}.stale`, 60000);
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.equal(existsSync(p), false);
  assert.ok(existsSync(live));
  assert.equal(r.result.actions.length, 1);
});

test("doctor from inside the docs submodule reports the same findings", async () => {
  writeConfig();
  writeFileSync(lockPath(), holder(deadPid()));
  const root = doctorChecks(fx.clone).map((f) => f.id).sort();
  const sub = doctorChecks(join(fx.clone, DOCS)).map((f) => f.id).sort();
  assert.deepEqual(sub, root);
  assert.ok(root.includes("stale-lock"));
});

test("sweepReclaim: a fresh .reclaim created between rename and put-back survives with the claimed copy", async () => {
  const { sweepReclaim } = await import("../../../plugins/sdlc/tools/land/doctor.mjs");
  const r = join(common(), "sdlc-merge.lock.reclaim");
  writeFileSync(r, "old");
  const mine = `${r}.${process.pid}.stale`;
  const fresh = JSON.stringify({ pid: 1, host: "x" });
  const swept = sweepReclaim(r, {
    onStep: (s) => {
      if (s === "claimed") writeFileSync(r, fresh);
    },
  });
  assert.equal(swept, false);
  assert.equal(readFileSync(r, "utf8"), fresh);
  assert.ok(existsSync(mine));
});

test("parked-live-lock: a .stale holding a live holder is an error and never swept", async () => {
  const p = parked(`sdlc-merge.lock.${deadPid()}.stale`, 60000);
  writeFileSync(p, holder(process.pid));
  const t = new Date(Date.now() - 60000);
  utimesSync(p, t, t);
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "stale-leftovers").length, 0);
  const [f] = find(fs, "parked-live-lock");
  assert.equal(f.level, "error");
  assert.ok(f.fix.includes(p));
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.deepEqual(r.result.actions, []);
  assert.ok(existsSync(p));
});

test("parked .stale with a corrupt body falls back to name-pid and age rules", () => {
  const p = parked(`sdlc-merge.lock.${deadPid()}.stale`, 60000);
  writeFileSync(p, "garbage");
  const t = new Date(Date.now() - 60000);
  utimesSync(p, t, t);
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "parked-live-lock").length, 0);
  assert.equal(find(fs, "stale-leftovers").length, 1);
});

test("gitmodules-without-config: an overlapping submodule path is not suggested as config", () => {
  fx.git(fx.clone, "config", "-f", ".gitmodules", `submodule.${DOCS}.path`, "docs");
  const [f] = find(doctorChecks(fx.clone), "gitmodules-without-config");
  assert.equal(f.level, "warn");
  for (const text of [f.message, f.fix]) assert.match(text, /must not equal, contain or sit under docs\/plans/);
  assert.match(f.fix, /cannot be used without moving it/);
  assert.doesNotMatch(f.fix, /docs_repo:/);
});

test("parked-live-lock: a parked reclaim mutex is described as a mutex record, a lock as a lock", () => {
  for (const [name, re] of [[`sdlc-merge.lock.reclaim.${deadPid()}.stale`, /reclaim-mutex record/], [`sdlc-merge.lock.${deadPid()}.stale`, /lock record/]]) {
    const p = join(common(), name);
    writeFileSync(p, holder(process.pid));
    const [f] = find(doctorChecks(fx.clone), "parked-live-lock");
    assert.match(f.message, re);
    if (name.includes("reclaim")) assert.doesNotMatch(f.message, /holds the lock record/);
    rmSync(p);
  }
});

test("parked-live-lock: a live parking pid is an in-flight claim, not reported and not swept", async () => {
  const p = parked(`sdlc-merge.lock.${process.pid}.stale`, 60000);
  writeFileSync(p, holder(process.pid));
  const t = new Date(Date.now() - 60000);
  utimesSync(p, t, t);
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "parked-live-lock").length, 0);
  assert.equal(find(fs, "stale-leftovers").length, 0);
  const r = await doctorRun(["--sweep-stale"], { cwd: fx.clone, json: false, verb: "doctor" });
  assert.deepEqual(r.result.actions, []);
  assert.ok(existsSync(p));
});

test("plans-not-ignored: error with the .gitignore line only when docs_repo is enabled and docs/plans is not ignored", () => {
  writeConfig();
  assert.equal(find(doctorChecks(fx.clone), "plans-not-ignored").length, 0);
  writeFileSync(join(fx.clone, ".gitignore"), ".worktrees/\n");
  const [f] = find(doctorChecks(fx.clone), "plans-not-ignored");
  assert.equal(f.level, "error");
  assert.equal(f.fix, "/docs/plans/");
  rmSync(join(fx.clone, ".sdlc"), { recursive: true, force: true });
  assert.equal(find(doctorChecks(fx.clone), "plans-not-ignored").length, 0);
});

test("docs-without-code: error for a branch whose docs are on main without its code, unless it holds the lock", () => {
  writeConfig();
  writeState(common(), "dp", { branch: "dp", stage: "docs-pushed", runs: [], history: [] });
  writeState(common(), "fp", { branch: "fp", stage: "failed", failed_at: "docs-pushed", reason: "x", next_action: "land fp", runs: [], history: [] });
  writeState(common(), "lp", { branch: "lp", stage: "failed", failed_at: "landing:gitlink-bumped", runs: [], history: [] });
  const fs = find(doctorChecks(fx.clone), "docs-without-code");
  assert.deepEqual(fs.map((f) => f.fix).sort(), ["land dp", "land fp"]);
  assert.ok(fs.every((f) => f.level === "error"));
  writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, host: hostname(), branch: "dp", started_at: "2026-01-01T00:00:00Z" }));
  assert.deepEqual(find(doctorChecks(fx.clone), "docs-without-code").map((f) => f.fix), ["land fp"]);
});

test("docs-without-code: error for an earlier stage whose recorded docs merge is already on docs main", () => {
  writeConfig();
  const docs = join(fx.clone, DOCS);
  const onMain = fx.git(docs, "rev-parse", "origin/main");
  writeFileSync(join(docs, "local.md"), "local\n");
  fx.git(docs, "add", "local.md");
  fx.git(docs, "commit", "-m", "docs: local only");
  const local = fx.git(docs, "rev-parse", "HEAD");
  const base = { runs: [], history: [], worktree: join(fx.root, "gone"), docs_path: DOCS };
  writeState(common(), "cb", { ...base, branch: "cb", stage: "landing:gitlink-bumped", docs_commit: onMain });
  writeState(common(), "ad", { ...base, branch: "ad", stage: "awaiting-decision", docs_published: onMain, docs_commit: local });
  writeState(common(), "lo", { ...base, branch: "lo", stage: "failed", failed_at: "landing:gitlink-bumped", docs_commit: local });
  writeState(common(), "ld", { ...base, branch: "ld", stage: "landed", docs_commit: onMain });
  const fs = find(doctorChecks(fx.clone), "docs-without-code");
  assert.deepEqual(fs.map((f) => f.fix).sort(), ["land ad", "land cb"]);
  assert.ok(fs.some((f) => f.message.includes("stage awaiting-decision")));
});

test("symlinked docs/plans into the submodule → finding with dry-run summary", () => {
  writeConfig();
  assert.deepEqual(find(doctorChecks(fx.clone), "legacy-run-layout"), []);
  seedLegacyLayout(fx, DOCS, { worktrees: false });
  const [f] = find(doctorChecks(fx.clone), "legacy-run-layout");
  assert.equal(f.level, "error");
  assert.match(f.message, /docs\/plans/);
  assert.match(f.message, /2 runs/);
  assert.match(f.message, /pipeline\/add-billing -> sdlc\/runs\/2026-10-05-add-billing/);
  assert.match(f.message, /pipeline\/fix-crash -> sdlc\/runs\/2026-09-12-fix-crash/);
  assert.match(f.fix, /migrate-runs --apply$/);
  assert.equal(existsSync(join(fx.clone, ".worktrees", "_integration")), false, "doctor stays read-only");
});

test("archive-pending: interim runs are counted with the oldest and the last recorded archive error", () => {
  writeConfig();
  assert.deepEqual(find(doctorChecks(fx.clone), "archive-pending"), []);
  const root = join(common(), "sdlc", "runs");
  for (const r of ["r1", "r2"]) mkdirSync(join(root, encodeURIComponent("feat/a"), r), { recursive: true });
  const old = new Date("2026-11-01T00:00:00Z");
  utimesSync(join(root, encodeURIComponent("feat/a"), "r1"), old, old);
  writeFileSync(join(root, ".last-error.json"), JSON.stringify({ at: "2026-11-02T00:00:00.000Z", error: "merge lock held by pid 1" }));
  const [f] = find(doctorChecks(fx.clone), "archive-pending");
  assert.equal(f.level, "warn");
  assert.match(f.message, /2 runs/);
  assert.match(f.message, /feat\/a\/r1, 2026-11-01/);
  assert.match(f.message, /merge lock held by pid 1/);
  assert.match(f.fix, /cli\.mjs" archive$/);
  rmSync(join(root, encodeURIComponent("feat/a"), "r2"), { recursive: true });
  assert.match(find(doctorChecks(fx.clone), "archive-pending")[0].message, /^1 run waits /);
});

test("plans-not-ignored is not reported while legacy-run-layout is (migrate-runs adds the rule)", () => {
  writeConfig();
  seedLegacyLayout(fx, DOCS, { worktrees: false });
  const fs = doctorChecks(fx.clone);
  assert.equal(find(fs, "legacy-run-layout").length, 1);
  assert.deepEqual(find(fs, "plans-not-ignored"), []);
});

test("archive-kept: files kept out of the run archive are counted with the absolute path", () => {
  writeConfig();
  assert.deepEqual(find(doctorChecks(fx.clone), "archive-kept"), []);
  const kept = join(common(), "sdlc", "runs-kept", "feat%2Fa", "r1");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "notes.private.md"), "x\n");
  writeFileSync(join(kept, "01-analysis.md"), "y\n");
  const [f] = find(doctorChecks(fx.clone), "archive-kept");
  assert.equal(f.level, "ok");
  assert.match(f.message, /2 files/);
  assert.match(f.message, /runs_archive_max_file_mb/, "every reason a file is kept is named");
  assert.match(f.message, /dot path or symlink/);
  assert.ok(f.message.includes(join(common(), "sdlc", "runs-kept")));
});
