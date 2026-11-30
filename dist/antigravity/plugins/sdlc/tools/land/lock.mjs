import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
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

function readHolder(path) {
  try {
    const h = JSON.parse(readFileSync(path, "utf8"));
    return h && typeof h === "object" ? h : { corrupt: true };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    return { corrupt: true };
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
    const holder = readHolder(path);
    if (holder && isStale(holder, { host, pidAlive })) {
      rmSync(path, { force: true });
      continue;
    }
    if (Date.now() >= deadline) return { ok: false, holder: holder ?? { corrupt: true }, stale: false };
    sleep(pollMs);
  }
}

export function releaseLock(commonDir) {
  const path = join(commonDir, LOCK_NAME);
  const existed = readHolder(path) !== null;
  rmSync(path, { force: true });
  return existed;
}
