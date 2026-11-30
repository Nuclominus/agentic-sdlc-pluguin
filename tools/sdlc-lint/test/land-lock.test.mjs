import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  LOCK_NAME,
  acquireLock,
  releaseStaleLock,
  isStale,
  defaultPidAlive,
  stillHeld,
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
  rmSync(join(d, LOCK_NAME));
  const b = acquireLock(d, { branch: "b", now: () => 2000 });
  a.release();
  assert.equal(existsSync(join(d, LOCK_NAME)), true);
  assert.equal(b.ok, true);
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
  const pidAlive = (pid) => {
    if (calls++ === 0) writeFileSync(p, JSON.stringify(fresh));
    return pid !== 1;
  };
  const b = acquireLock(d, { branch: "b", host: "h", pidAlive });
  assert.equal(b.ok, false);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), fresh);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

const DEAD = { pid: 999999999, host: "h", branch: "dead", started_at: "old" };
const aliveSelf = (pid) => pid === process.pid;

test("three racers around a stale lock never yield two holders", () => {
  const d = tmp();
  const p = join(d, LOCK_NAME);
  writeFileSync(p, JSON.stringify(DEAD));
  const opts = { host: "h", pidAlive: aliveSelf };
  const results = {};
  const onStep = (step) => {
    if (step === "judged") results.A = acquireLock(d, { ...opts, branch: "A" });
    if (step === "claimed") results.C = acquireLock(d, { ...opts, branch: "C" });
  };
  results.B = acquireLock(d, { ...opts, branch: "B", onStep });
  const winners = Object.entries(results).filter(([, r]) => r.ok).map(([k]) => k);
  assert.equal(winners.length, 1, `holders: ${winners}`);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).branch, winners[0]);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

test("a fresh reclaim mutex makes the stale lock busy for that attempt", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
  writeFileSync(join(d, `${LOCK_NAME}.reclaim`), JSON.stringify({ pid: 5, host: "h", started_at: new Date().toISOString() }));
  const b = acquireLock(d, { branch: "b", host: "h", pidAlive: aliveSelf });
  assert.equal(b.ok, false);
  assert.equal(readdirSync(d).length, 2);
});

test("a reclaim mutex older than 10 s is abandoned and cleared", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
  const r = join(d, `${LOCK_NAME}.reclaim`);
  writeFileSync(r, JSON.stringify({ pid: 5, host: "h", started_at: new Date().toISOString() }));
  const old = new Date(Date.now() - 20000);
  utimesSync(r, old, old);
  const b = acquireLock(d, { branch: "b", host: "h", pidAlive: aliveSelf, waitSec: 2, pollMs: 20 });
  assert.equal(b.ok, true);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

test("reclaim leaves no .stale or .reclaim files behind", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
  const b = acquireLock(d, { branch: "b", host: "h", pidAlive: aliveSelf });
  assert.equal(b.ok, true);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

test("non-finite or negative waitSec and pollMs do not wait forever", () => {
  const d = tmp();
  acquireLock(d, { branch: "a" });
  const lockUrl = new URL("../../../plugins/sdlc/tools/land/lock.mjs", import.meta.url).href;
  for (const [waitSec, pollMs] of [["NaN", "500"], ["-5", "500"], ["Infinity", "500"], ["0", "NaN"], ["0.1", "-1"]]) {
    const script = `import(${JSON.stringify(lockUrl)}).then((m)=>{const r=m.acquireLock(${JSON.stringify(d)},{branch:"b",waitSec:${waitSec},pollMs:${pollMs}});console.log(JSON.stringify({ok:r.ok}));})`;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 4000 });
    assert.equal(r.error, undefined, `waitSec=${waitSec} pollMs=${pollMs} hung`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: false });
  }
});

test("a racer whose acquire started long ago keeps its reclaim mutex", () => {
  const d = tmp();
  const p = join(d, LOCK_NAME);
  writeFileSync(p, JSON.stringify(DEAD));
  const opts = { host: "h", pidAlive: aliveSelf };
  const r = {};
  const t0 = Date.now() - 15000;
  const onStep = (step) => {
    if (step === "judged") r.A = acquireLock(d, { ...opts, branch: "A", waitSec: 0.2, pollMs: 10 });
    if (step === "claimed") r.C = acquireLock(d, { ...opts, branch: "C" });
  };
  r.B = acquireLock(d, { ...opts, branch: "B", now: () => t0, onStep });
  const winners = Object.entries(r).filter(([, v]) => v.ok).map(([k]) => k);
  assert.equal(winners.length, 1, `holders: ${winners}`);
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

test("an empty or unparseable fresh reclaim mutex is not cleared", () => {
  for (const content of ["", "{nope"]) {
    const d = tmp();
    writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
    const r = join(d, `${LOCK_NAME}.reclaim`);
    writeFileSync(r, content);
    const b = acquireLock(d, { branch: "b", host: "h", pidAlive: aliveSelf });
    assert.equal(b.ok, false, JSON.stringify(content));
    assert.equal(readFileSync(r, "utf8"), content);
  }
});

test("an empty or unparseable reclaim mutex older than 10 s is cleared", () => {
  for (const content of ["", "{nope"]) {
    const d = tmp();
    writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
    const r = join(d, `${LOCK_NAME}.reclaim`);
    writeFileSync(r, content);
    const old = new Date(Date.now() - 20000);
    utimesSync(r, old, old);
    const b = acquireLock(d, { branch: "b", host: "h", pidAlive: aliveSelf, waitSec: 2, pollMs: 20 });
    assert.equal(b.ok, true, JSON.stringify(content));
    assert.deepEqual(readdirSync(d), [LOCK_NAME]);
  }
});

const staleFiles = (d) => readdirSync(d).filter((f) => f.endsWith(".stale"));

test("a stalled reclaimer whose mutex was cleared aborts without touching the new lock", () => {
  const d = tmp();
  const p = join(d, LOCK_NAME);
  const r = join(d, `${LOCK_NAME}.reclaim`);
  writeFileSync(p, JSON.stringify(DEAD));
  const opts = { host: "h", pidAlive: aliveSelf };
  const res = {};
  const onStep = (step) => {
    if (step !== "judged") return;
    const old = new Date(Date.now() - 20000);
    utimesSync(r, old, old);
    res.C = acquireLock(d, { ...opts, branch: "C", waitSec: 1, pollMs: 10 });
  };
  res.B = acquireLock(d, { ...opts, branch: "B", onStep });
  assert.equal(res.C.ok, true);
  assert.equal(res.B.ok, false);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).branch, "C");
  assert.deepEqual(readdirSync(d), [LOCK_NAME]);
});

test("a failed put-back never deletes the claimed lock", () => {
  const d = tmp();
  const p = join(d, LOCK_NAME);
  writeFileSync(p, JSON.stringify(DEAD));
  const fresh = { pid: process.pid, host: "h", branch: "fresh", started_at: "new" };
  const third = { pid: process.pid, host: "h", branch: "third", started_at: "newer" };
  const onStep = (step) => {
    if (step === "judged") writeFileSync(p, JSON.stringify(fresh));
    if (step === "claimed") writeFileSync(p, JSON.stringify(third));
  };
  const b = acquireLock(d, { host: "h", pidAlive: aliveSelf, branch: "B", onStep });
  assert.equal(b.ok, false);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), third);
  const stale = staleFiles(d);
  assert.equal(stale.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(d, stale[0]), "utf8")), fresh);
});

test("clearing an abandoned mutex never deletes a replaced mutex when put-back fails", () => {
  const d = tmp();
  const r = join(d, `${LOCK_NAME}.reclaim`);
  writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
  writeFileSync(r, JSON.stringify({ pid: 5, host: "h", started_at: "a" }));
  const old = new Date(Date.now() - 20000);
  utimesSync(r, old, old);
  const live = JSON.stringify({ pid: 6, host: "h", started_at: "live" });
  const yours = JSON.stringify({ pid: 7, host: "h", started_at: "yours" });
  const onStep = (step) => {
    if (step === "mutex-judged") writeFileSync(r, live);
    if (step === "mutex-claimed") writeFileSync(r, yours);
  };
  const b = acquireLock(d, { host: "h", pidAlive: aliveSelf, branch: "B", onStep });
  assert.equal(b.ok, false);
  assert.equal(readFileSync(r, "utf8"), yours);
  const stale = staleFiles(d);
  assert.equal(stale.length, 1);
  assert.equal(readFileSync(join(d, stale[0]), "utf8"), live);
});

test("a mutex rewritten with identical content but a fresh mtime is put back", () => {
  const d = tmp();
  const r = join(d, `${LOCK_NAME}.reclaim`);
  writeFileSync(join(d, LOCK_NAME), JSON.stringify(DEAD));
  const text = JSON.stringify({ pid: 5, host: "h", started_at: "a" });
  writeFileSync(r, text);
  const old = new Date(Date.now() - 20000);
  utimesSync(r, old, old);
  const onStep = (step) => {
    if (step === "mutex-judged") {
      rmSync(r);
      writeFileSync(r, text);
    }
  };
  const b = acquireLock(d, { host: "h", pidAlive: aliveSelf, branch: "B", onStep });
  assert.equal(b.ok, false);
  assert.equal(readFileSync(r, "utf8"), text);
  assert.deepEqual(staleFiles(d), []);
});

test("releaseStaleLock removes a dead holder's lock", () => {
  const d = tmp();
  writeFileSync(join(d, LOCK_NAME), JSON.stringify({ pid: 1, host: "h", branch: "a", started_at: "x" }));
  const r = releaseStaleLock(d, { host: "h", pidAlive: () => false });
  assert.equal(r.released, true);
  assert.equal(existsSync(join(d, LOCK_NAME)), false);
  assert.deepEqual(readdirSync(d), []);
});

test("releaseStaleLock leaves a live, foreign or absent lock alone", () => {
  const d = tmp();
  assert.equal(releaseStaleLock(d, { host: "h", pidAlive: () => false }).released, false);
  writeFileSync(join(d, LOCK_NAME), JSON.stringify({ pid: 1, host: "h", branch: "a", started_at: "x" }));
  assert.equal(releaseStaleLock(d, { host: "h", pidAlive: () => true }).released, false);
  assert.equal(releaseStaleLock(d, { host: "other", pidAlive: () => false }).released, false);
  assert.ok(existsSync(join(d, LOCK_NAME)));
});

test("releaseStaleLock does not delete a fresh lock created after the judgment", () => {
  const d = tmp();
  const path = join(d, LOCK_NAME);
  writeFileSync(path, JSON.stringify({ pid: 1, host: "h", branch: "old", started_at: "x" }));
  const fresh = JSON.stringify({ pid: process.pid, host: "h", branch: "new", started_at: "y" });
  const onStep = (step) => {
    if (step === "judged") {
      rmSync(path);
      writeFileSync(path, fresh);
    }
  };
  const r = releaseStaleLock(d, { host: "h", pidAlive: (pid) => pid !== 1, onStep });
  assert.equal(r.released, false);
  assert.equal(readFileSync(path, "utf8"), fresh);
});

test("stillHeld is true only while the lock file holds exactly the string written", () => {
  const d = tmp();
  const a = acquireLock(d, { branch: "a" });
  assert.equal(a.raw, readFileSync(join(d, LOCK_NAME), "utf8"));
  assert.equal(stillHeld(d, a.raw), true);
  writeFileSync(join(d, LOCK_NAME), JSON.stringify({ pid: 1, host: "x", branch: "b", started_at: "y" }));
  assert.equal(stillHeld(d, a.raw), false);
  rmSync(join(d, LOCK_NAME));
  assert.equal(stillHeld(d, a.raw), false);
  assert.equal(stillHeld(d, ""), false);
});
