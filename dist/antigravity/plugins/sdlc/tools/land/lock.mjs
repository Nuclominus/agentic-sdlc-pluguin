import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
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

function removeIfUnchanged(path, judgedRaw, onStep = () => {}) {
  const claimed = `${path}.${process.pid}.stale`;
  try {
    renameSync(path, claimed);
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  onStep("claimed");
  const same = readRaw(claimed) === judgedRaw;
  if (!same) {
    try {
      linkSync(claimed, path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  rmSync(claimed, { force: true });
  return same;
}

function clearAbandonedReclaim(rpath, now) {
  const raw = readRaw(rpath);
  if (raw === null) return;
  const t = Date.parse(parseHolder(raw).started_at);
  if (Number.isFinite(t) && now() - t <= RECLAIM_ABANDONED_MS) return;
  removeIfUnchanged(rpath, raw);
}

// Only the reclaim-mutex holder may judge and remove a stale lock; a taken mutex means busy for this attempt.
function reclaimStale(path, { mine, now, host, pidAlive, onStep }) {
  const rpath = `${path}.reclaim`;
  if (!tryCreate(rpath, { pid: mine.pid, host, started_at: mine.started_at })) {
    clearAbandonedReclaim(rpath, now);
    return;
  }
  const myRaw = readRaw(rpath);
  try {
    const raw = readRaw(path);
    if (raw === null || !isStale(parseHolder(raw), { host, pidAlive })) return;
    onStep("judged");
    removeIfUnchanged(path, raw, onStep);
  } finally {
    if (readRaw(rpath) === myRaw) rmSync(rpath, { force: true });
  }
}

function tryCreate(path, holder) {
  let fd;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
  try {
    writeSync(fd, JSON.stringify(holder));
  } finally {
    closeSync(fd);
  }
  return true;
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
    if (tryCreate(path, mine)) {
      return {
        ok: true,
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
      reclaimStale(path, { mine, now, host, pidAlive, onStep });
      if (readRaw(path) === null) continue;
    }
    if (Date.now() >= deadline) return { ok: false, holder: readHolder(path) ?? holder, stale: false };
    sleep(poll);
  }
}

export function releaseLock(commonDir) {
  const path = join(commonDir, LOCK_NAME);
  const existed = readHolder(path) !== null;
  rmSync(path, { force: true });
  return existed;
}
