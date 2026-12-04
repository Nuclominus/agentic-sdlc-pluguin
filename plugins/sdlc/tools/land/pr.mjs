import { spawnSync } from "node:child_process";

export const GH_TIMEOUT_MS = 10000;

export function defaultExec(cmd, args, { cwd, env, timeout = GH_TIMEOUT_MS } = {}) {
  return spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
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

export class GhFailed extends Error {
  constructor(op, message) {
    super(message);
    this.op = op;
  }
}

const GH_ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
const VIEW_FIELDS = "number,state,url,headRefName,headRefOid,baseRefName,isCrossRepository,mergeCommit,autoMergeRequest,mergeable,reviewDecision,statusCheckRollup";

function gh(op, exec, args, cwd) {
  let r;
  try {
    r = exec("gh", args, { cwd, env: { ...process.env, ...GH_ENV }, timeout: op === "view" ? GH_TIMEOUT_MS : 60000 });
  } catch (e) {
    throw new GhFailed(op, `gh ${args[0]} ${args[1]} failed: ${e.message}`);
  }
  if (!r || r.error) throw new GhFailed(op, `gh is unavailable: ${r?.error?.message ?? "no result"}`);
  return { ok: r.status === 0, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "").trim() };
}

const numberOfUrl = (url) => {
  const m = /\/pull\/(\d+)/.exec(url ?? "");
  return m ? Number(m[1]) : null;
};

export function prView(ref, { cwd, exec = defaultExec }) {
  const r = gh("view", exec, ["pr", "view", String(ref), "--json", VIEW_FIELDS], cwd);
  if (!r.ok) {
    if (/no pull requests found/i.test(`${r.err}${r.out}`)) return { state: "NONE" };
    throw new GhFailed("view", `gh pr view ${ref} failed: ${r.err || r.out}`);
  }
  let j;
  try {
    j = JSON.parse(r.out);
  } catch {
    throw new GhFailed("view", `gh pr view ${ref} returned no JSON`);
  }
  return {
    state: ["OPEN", "MERGED", "CLOSED"].includes(j?.state) ? j.state : "UNKNOWN",
    number: j?.number, url: j?.url, head: j?.headRefName, headOid: j?.headRefOid ?? null, base: j?.baseRefName, crossRepo: j?.isCrossRepository !== false,
    mergeCommit: j?.mergeCommit?.oid ?? null, autoMerge: Boolean(j?.autoMergeRequest),
    mergeable: j?.mergeable ?? "UNKNOWN", reviewDecision: j?.reviewDecision || undefined,
    checks: tally(j?.statusCheckRollup),
  };
}

export function prCreate({ cwd, base, head, title, body, exec = defaultExec }) {
  const r = gh("create", exec, ["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body], cwd);
  if (!r.ok) throw new GhFailed("create", `gh pr create --head ${head} failed: ${r.err || r.out}`);
  const url = r.out.split("\n").map((l) => l.trim()).find((l) => numberOfUrl(l) !== null) ?? null;
  if (!url) throw new GhFailed("create", `gh pr create --head ${head} printed no pull request URL: ${r.out}`);
  return { number: numberOfUrl(url), url };
}

export function prMerge(number, { cwd, method = "merge", auto = false, deleteBranch = false, matchHead = null, exec = defaultExec }) {
  const args = [
    "pr", "merge", String(number), `--${method}`, ...(auto ? ["--auto"] : []), ...(deleteBranch ? ["--delete-branch"] : []),
    ...(matchHead ? ["--match-head-commit", matchHead] : []),
  ];
  const r = gh("merge", exec, args, cwd);
  return { ok: r.ok, reason: r.err || r.out };
}

export function prClose(number, { cwd, comment, exec = defaultExec }) {
  const r = gh("close", exec, ["pr", "close", String(number), ...(comment ? ["--comment", comment] : [])], cwd);
  return { ok: r.ok, reason: r.err || r.out };
}

export function prDisableAuto(number, { cwd, exec = defaultExec }) {
  const r = gh("merge", exec, ["pr", "merge", String(number), "--disable-auto"], cwd);
  return { ok: r.ok, reason: r.err || r.out };
}

export function prFor(head, base, { cwd, exec = defaultExec }) {
  const r = gh("view", exec, ["pr", "list", "--head", head, "--base", base, "--state", "all", "--limit", "30", "--json", "number,state,isCrossRepository"], cwd);
  if (!r.ok) throw new GhFailed("view", `gh pr list --head ${head} failed: ${r.err || r.out}`);
  let list;
  try {
    list = JSON.parse(r.out || "[]");
  } catch {
    throw new GhFailed("view", `gh pr list --head ${head} returned no JSON`);
  }
  const own = (Array.isArray(list) ? list : []).filter((p) => p?.isCrossRepository === false && Number.isInteger(p.number));
  if (!own.length) return { state: "NONE" };
  const rank = (p) => ({ OPEN: 2, MERGED: 1 })[p.state] ?? 0;
  const best = own.reduce((a, p) => (rank(p) > rank(a) || (rank(p) === rank(a) && p.number > a.number) ? p : a));
  return prView(best.number, { cwd, exec });
}
