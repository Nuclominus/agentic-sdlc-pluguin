import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export const LOCK_NAME = "sdlc-merge.lock";

export function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function isStale(holder, { host = hostname(), pidAlive = defaultPidAlive } = {}) {
  if (!holder || holder.corrupt) return false;
  return holder.host === host && !pidAlive(holder.pid);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function parseHolder(raw) {
  try {
    const h = JSON.parse(raw);
    return h && typeof h === "object" ? h : { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

function readRaw(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    return "";
  }
}

function readHolder(path) {
  const raw = readRaw(path);
  return raw === null ? null : parseHolder(raw);
}

const RECLAIM_ABANDONED_MS = 10000;

// A claimed file that cannot be put back is kept as <path>.<pid>.stale, never deleted: it may be a live lock.
function removeIfUnchanged(path, judgedRaw, { onStep = () => {}, claimedStep = "claimed", minAgeMs = 0 } = {}) {
  const claimed = `${path}.${process.pid}.stale`;
  try {
    renameSync(path, claimed);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  onStep(claimedStep);
  let same = false;
  try {
    same = readRaw(claimed) === judgedRaw && (minAgeMs === 0 || Date.now() - statSync(claimed).mtimeMs > minAgeMs);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (same) {
    rmSync(claimed, { force: true });
    return true;
  }
  try {
    linkSync(claimed, path);
    rmSync(claimed, { force: true });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return false;
}

function clearAbandonedReclaim(rpath, onStep) {
  let age;
  try {
    age = Date.now() - statSync(rpath).mtimeMs;
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (age <= RECLAIM_ABANDONED_MS) return;
  const raw = readRaw(rpath);
  if (raw === null) return;
  onStep("mutex-judged");
  removeIfUnchanged(rpath, raw, { onStep, claimedStep: "mutex-claimed", minAgeMs: RECLAIM_ABANDONED_MS });
}

// Only the reclaim-mutex holder may judge and remove a stale lock; a taken mutex means busy for this attempt.
function reclaimStale(path, { mine, host, pidAlive, onStep }) {
  const rpath = `${path}.reclaim`;
  const myRaw = tryCreate(rpath, { pid: mine.pid, host, started_at: new Date().toISOString() });
  if (myRaw === null) {
    clearAbandonedReclaim(rpath, onStep);
    return false;
  }
  try {
    const raw = readRaw(path);
    if (raw === null || !isStale(parseHolder(raw), { host, pidAlive })) return false;
    onStep("judged");
    if (readRaw(rpath) !== myRaw) return false;
    return removeIfUnchanged(path, raw, { onStep });
  } finally {
    if (readRaw(rpath) === myRaw) rmSync(rpath, { force: true });
  }
}

function tryCreate(path, holder) {
  let fd;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if (e.code === "EEXIST") return null;
    throw e;
  }
  const text = JSON.stringify(holder);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return text;
}

export function acquireLock(
  commonDir,
  { branch, waitSec = 0, pollMs = 500, now = Date.now, pidAlive = defaultPidAlive, host = hostname(), onStep = () => {} } = {},
) {
  const path = join(commonDir, LOCK_NAME);
  const mine = { pid: process.pid, host, branch, started_at: new Date(now()).toISOString() };
  const wait = Number.isFinite(waitSec) && waitSec > 0 ? waitSec : 0;
  const poll = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 500;
  const deadline = Date.now() + wait * 1000;
  for (;;) {
    const written = tryCreate(path, mine);
    if (written !== null) {
      return {
        ok: true,
        raw: written,
        release() {
          const h = readHolder(path);
          if (h && h.pid === mine.pid && h.started_at === mine.started_at) rmSync(path, { force: true });
        },
      };
    }
    const raw = readRaw(path);
    if (raw === null) continue;
    const holder = parseHolder(raw);
    if (isStale(holder, { host, pidAlive })) {
      reclaimStale(path, { mine, host, pidAlive, onStep });
      if (readRaw(path) === null) continue;
    }
    if (Date.now() >= deadline) return { ok: false, holder: readHolder(path) ?? holder, stale: false };
    sleep(poll);
  }
}

export function stillHeld(commonDir, raw) {
  return typeof raw === "string" && raw !== "" && readRaw(join(commonDir, LOCK_NAME)) === raw;
}

export function releaseStaleLock(commonDir, { host = hostname(), pidAlive = defaultPidAlive, onStep = () => {} } = {}) {
  const path = join(commonDir, LOCK_NAME);
  const holder = readHolder(path);
  if (holder === null || !isStale(holder, { host, pidAlive })) return { released: false, holder };
  const released = reclaimStale(path, { mine: { pid: process.pid }, host, pidAlive, onStep });
  return { released, holder };
}
