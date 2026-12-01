import { spawnSync } from "node:child_process";

export const GH_TIMEOUT_MS = 10000;

export function defaultExec(cmd, args, { cwd, timeout = GH_TIMEOUT_MS } = {}) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
}

const UNREACHABLE = new Set(["ENOENT", "ETIMEDOUT"]);

export function failFast(exec) {
  let down = null;
  return (cmd, args, opts) => {
    if (down) return { status: null, error: down, stdout: "", stderr: "" };
    let r;
    try {
      r = exec(cmd, args, opts);
    } catch (e) {
      if (UNREACHABLE.has(e?.code)) down = e;
      throw e;
    }
    if (UNREACHABLE.has(r?.error?.code)) down = r.error;
    return r;
  };
}

const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR"]);

function tally(rollup) {
  const checks = { pass: 0, fail: 0, pending: 0 };
  for (const c of Array.isArray(rollup) ? rollup : []) {
    const verdict = String(c?.conclusion || c?.state || "").toUpperCase();
    if (PASS.has(verdict)) checks.pass += 1;
    else if (FAIL.has(verdict)) checks.fail += 1;
    else checks.pending += 1;
  }
  return checks;
}

export function prStatus(branch, { cwd, exec = defaultExec } = {}) {
  if (/^#?\d+$/.test(branch)) return { state: "UNKNOWN", reason: "the branch name reads as a PR number; not queried" };
  let r;
  try {
    r = exec("gh", ["pr", "view", branch, "--json", "number,state,reviewDecision,statusCheckRollup,url"], { cwd });
  } catch {
    return { state: "UNKNOWN" };
  }
  if (!r || r.error) return { state: "UNKNOWN" };
  if (r.status !== 0) {
    return /no pull requests found/i.test(`${r.stderr ?? ""}${r.stdout ?? ""}`) ? { state: "NONE" } : { state: "UNKNOWN" };
  }
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    return { state: "UNKNOWN" };
  }
  const state = ["OPEN", "MERGED", "CLOSED"].includes(j?.state) ? j.state : "UNKNOWN";
  return {
    state, ...(Number.isInteger(j?.number) ? { number: j.number } : {}), url: j?.url,
    reviewDecision: j?.reviewDecision || undefined, checks: tally(j?.statusCheckRollup),
  };
}
