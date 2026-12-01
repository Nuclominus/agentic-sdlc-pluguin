import { spawnSync } from "node:child_process";

export function defaultExec(cmd, args, { cwd } = {}) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8" });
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
  let r;
  try {
    r = exec("gh", ["pr", "view", branch, "--json", "state,reviewDecision,statusCheckRollup,url"], { cwd });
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
  return { state, url: j?.url, reviewDecision: j?.reviewDecision || undefined, checks: tally(j?.statusCheckRollup) };
}
