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

// Rename is atomic, so only one racer claims the file; verify it is still the holder judged stale.
function claimStale(path, judgedRaw) {
  const claimed = `${path}.${process.pid}.stale`;
  try {
    renameSync(path, claimed);
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (readRaw(claimed) !== judgedRaw) {
    try {
      linkSync(claimed, path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  rmSync(claimed, { force: true });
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
  { branch, waitSec = 0, pollMs = 500, now = Date.now, pidAlive = defaultPidAlive, host = hostname() } = {},
) {
  const path = join(commonDir, LOCK_NAME);
  const mine = { pid: process.pid, host, branch, started_at: new Date(now()).toISOString() };
  const deadline = Date.now() + waitSec * 1000;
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
    const holder = raw === null ? null : parseHolder(raw);
    if (holder && isStale(holder, { host, pidAlive })) {
      claimStale(path, raw);
      if (readRaw(path) === null) continue;
    }
    if (Date.now() >= deadline) return { ok: false, holder: readHolder(path) ?? holder ?? { corrupt: true }, stale: false };
    sleep(pollMs);
  }
}

export function releaseLock(commonDir) {
  const path = join(commonDir, LOCK_NAME);
  const existed = readHolder(path) !== null;
  rmSync(path, { force: true });
  return existed;
}
