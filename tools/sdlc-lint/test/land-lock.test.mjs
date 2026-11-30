import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  LOCK_NAME,
  acquireLock,
  releaseLock,
  isStale,
  defaultPidAlive,
} from "../../../plugins/sdlc/tools/land/lock.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "land-lock-"));

test("second acquire fails fast with holder", () => {
  const d = tmp();
  const a = acquireLock(d, { branch: "a" });
  assert.equal(a.ok, true);
  const b = acquireLock(d, { branch: "b" });
  assert.equal(b.ok, false);
  assert.equal(b.holder.branch, "a");
  assert.equal(b.stale, false);
});

test("holder JSON shape", () => {
  const d = tmp();
  acquireLock(d, { branch: "a", now: () => 0, host: "h" });
  const h = JSON.parse(readFileSync(join(d, LOCK_NAME), "utf8"));
  assert.deepEqual(h, { pid: process.pid, host: "h", branch: "a", started_at: new Date(0).toISOString() });
});

test("release frees the lock", () => {
  const d = tmp();
  const a = acquireLock(d, { branch: "a" });
  a.release();
  assert.equal(existsSync(join(d, LOCK_NAME)), false);
  assert.equal(acquireLock(d, { branch: "b" }).ok, true);
});

test("release does not delete a lock re-acquired by someone else", () => {
  const d = tmp();
  const a = acquireLock(d, { branch: "a", now: () => 1000 });
  releaseLock(d);
  const b = acquireLock(d, { branch: "b", now: () => 2000 });
  a.release();
  assert.equal(existsSync(join(d, LOCK_NAME)), true);
  assert.equal(b.ok, true);
});

test("releaseLock reports whether a lock existed", () => {
  const d = tmp();
  assert.equal(releaseLock(d), false);
  acquireLock(d, { branch: "a" });
  assert.equal(releaseLock(d), true);
});

test("dead pid on same host is reclaimed", () => {
  const d = tmp();
  acquireLock(d, { branch: "a" });
  const b = acquireLock(d, { branch: "b", pidAlive: () => false });
  assert.equal(b.ok, true);
  assert.equal(JSON.parse(readFileSync(join(d, LOCK_NAME), "utf8")).branch, "b");
});

test("live pid on same host is not reclaimed", () => {
  const d = tmp();
  acquireLock(d, { branch: "a" });
  const b = acquireLock(d, { branch: "b", pidAlive: () => true });
  assert.equal(b.ok, false);
  assert.equal(b.stale, false);
});

test("other host is never auto-reclaimed", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), JSON.stringify({ pid: 1, host: "elsewhere", branch: "a", started_at: "x" }));
  const b = acquireLock(d, { branch: "b", pidAlive: () => false });
  assert.equal(b.ok, false);
  assert.equal(b.stale, false);
  assert.equal(b.holder.host, "elsewhere");
});

test("corrupt lock file is a non-stale holder", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), "{nope");
  const b = acquireLock(d, { branch: "b", pidAlive: () => false });
  assert.equal(b.ok, false);
  assert.equal(b.stale, false);
  assert.equal(b.holder.corrupt, true);
  assert.equal(existsSync(join(d, LOCK_NAME)), true);
});

test("isStale only for same host and dead pid", () => {
  const dead = () => false;
  assert.equal(isStale({ pid: 1, host: "h" }, { host: "h", pidAlive: dead }), true);
  assert.equal(isStale({ pid: 1, host: "x" }, { host: "h", pidAlive: dead }), false);
  assert.equal(isStale({ pid: 1, host: "h" }, { host: "h", pidAlive: () => true }), false);
  assert.equal(isStale({ corrupt: true }, { host: "h", pidAlive: dead }), false);
});

test("defaultPidAlive: self alive, absurd pid dead", () => {
  assert.equal(defaultPidAlive(process.pid), true);
  assert.equal(defaultPidAlive(2 ** 22 + 12345), false);
});

test("waitSec acquires after release", () => {
  const d = tmp();
  acquireLock(d, { branch: "a" });
  const p = join(d, LOCK_NAME);
  spawn(process.execPath, ["-e", `setTimeout(()=>require('fs').rmSync(${JSON.stringify(p)}),600)`], { stdio: "ignore" });
  const b = acquireLock(d, { branch: "b", waitSec: 5 });
  assert.equal(b.ok, true);
});

test("waitSec gives up with the holder", () => {
  const d = tmp();
  acquireLock(d, { branch: "a" });
  const b = acquireLock(d, { branch: "b", waitSec: 0.2, pollMs: 50 });
  assert.equal(b.ok, false);
  assert.equal(b.holder.branch, "a");
});

test("stale reclaim never deletes a fresh lock created mid-judgment", () => {
  const d = tmp();
  const p = join(d, LOCK_NAME);
  writeFileSync(p, JSON.stringify({ pid: 1, host: "h", branch: "dead", started_at: "old" }));
  const fresh = { pid: 2, host: "h", branch: "fresh", started_at: "new" };
  let calls = 0;
  const pidAlive = () => {
    if (calls++ === 0) writeFileSync(p, JSON.stringify(fresh));
    return false;
  };
  const b = acquireLock(d, { branch: "b", host: "h", pidAlive });
  assert.equal(b.ok, false);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), fresh);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});
