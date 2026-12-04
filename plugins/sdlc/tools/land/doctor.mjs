import { existsSync, linkSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runGit, projectContext, isDirIgnored, gitVersion as realGitVersion } from "./git.mjs";
import { loadDocsRepoConfig, overlapsPlans, PR_MODES } from "./config.mjs";
import { listStates, PR_LANDING, DOCS_FIRST_LANDING } from "./state.mjs";
import { defaultExec, failFast } from "./pr.mjs";
import { waitingPr, earlyDocsPr, prNextAction, viewLandingPr } from "./status.mjs";
import { LOCK_NAME, defaultPidAlive, isStale, releaseStaleLock as releaseStale } from "./lock.mjs";
import { isRepo, docsRepoFor, earlyDocsWayOut, stageLabel, docsPushedStage, codeNotPushed, docsShas } from "./guards.mjs";
import { legacyRunLayout, MIGRATE_CLI } from "./migrate-runs.mjs";
import { readLastError } from "./archive.mjs";

export const MIN_GIT = [2, 33, 0];

const RECLAIM_MAX_AGE_MS = 10000;
const OVERLAP = "overlaps docs/plans";
const LAND_CLI = `node "${fileURLToPath(new URL("./cli.mjs", import.meta.url))}"`;
const CLI = `${LAND_CLI} doctor`;

const CODE_MERGED = ["pr:docs-merging", "pr:bump-merging"];
const finding = (id, level, message, fix = null) => ({ id, level, message, fix });
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function readHolder(commonDir, name = LOCK_NAME) {
  const path = join(commonDir, name);
  if (!existsSync(path)) return null;
  try {
    const h = JSON.parse(readFileSync(path, "utf8"));
    return h && typeof h === "object" ? h : { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

const ageOf = (p) => {
  try {
    return Date.now() - statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

function leftovers(commonDir) {
  const out = { stale: [], reclaim: null, parkedLive: [] };
  if (!existsSync(commonDir)) return out;
  for (const f of readdirSync(commonDir)) {
    const m = new RegExp(`^${LOCK_NAME.replaceAll(".", "\\.")}\\.(?:reclaim\\.)?(\\d+)\\.stale$`).exec(f);
    if (!m) continue;
    const p = join(commonDir, f);
    if (defaultPidAlive(Number(m[1]))) continue;
    const inner = readHolder(commonDir, f);
    if (inner && !inner.corrupt && Number.isInteger(inner.pid) && inner.host === hostname() && defaultPidAlive(inner.pid)) {
      out.parkedLive.push(p);
      continue;
    }
    if ((ageOf(p) ?? 0) > RECLAIM_MAX_AGE_MS) out.stale.push(p);
  }
  const rpath = join(commonDir, `${LOCK_NAME}.reclaim`);
  if ((ageOf(rpath) ?? 0) > RECLAIM_MAX_AGE_MS) out.reclaim = rpath;
  return out;
}

export function sweepReclaim(rpath, { onStep = () => {} } = {}) {
  const claimed = `${rpath}.${process.pid}.stale`;
  try {
    renameSync(rpath, claimed);
  } catch {
    return false;
  }
  onStep("claimed");
  if ((ageOf(claimed) ?? 0) > RECLAIM_MAX_AGE_MS) {
    rmSync(claimed, { force: true });
    return true;
  }
  try {
    linkSync(claimed, rpath);
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
  rmSync(claimed, { force: true });
  return false;
}

function firstSubmodulePath(mainRoot) {
  const r = runGit(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: mainRoot });
  if (r.code !== 0) return null;
  const m = /^submodule\..+\.path\s+(.*)$/.exec(r.stdout.split("\n")[0]?.trim() ?? "");
  return m ? m[1] : null;
}

const describe = (h) => (h.corrupt ? "an unreadable holder" : `pid ${h.pid} on ${h.host}${h.branch ? ` (${h.branch})` : ""}`);

function inspect(cwd, { gitVersion = realGitVersion, exec = defaultExec } = {}) {
  const findings = [];
  const earlyDocs = new Set();
  const v = gitVersion();
  const vs = v.join(".");
  findings.push(
    cmp(v, MIN_GIT) < 0
      ? finding("git-version", "error", `git ${vs} is older than the required ${MIN_GIT.join(".")}`, `upgrade git to ${MIN_GIT.join(".")} or newer`)
      : finding("git-version", "ok", `git ${vs}`),
  );

  const ctx = projectContext(cwd);
  if (!ctx.mainRoot) return { findings, warnings: [] };
  const cfg = loadDocsRepoConfig(ctx.mainRoot);

  const sub = firstSubmodulePath(ctx.mainRoot);
  if (sub && !cfg.enabled && cfg.warnings.length === 0) {
    if (overlapsPlans(sub)) {
      const rule = `docs_repo.path must not equal, contain or sit under docs/plans, and the submodule at '${sub}' as placed cannot be used without moving it`;
      findings.push(finding("gitmodules-without-config", "warn", `.gitmodules lists a submodule at '${sub}' but docs_repo is not configured; ${rule}`, rule));
    } else {
      findings.push(finding("gitmodules-without-config", "warn", `.gitmodules lists a submodule but docs_repo is not configured in .sdlc/sdlc.local.yaml`, `docs_repo:\n  path: ${sub}\n  main_branch: main\n  remote: origin`));
    }
  }

  if (cfg.enabled) {
    const dir = cfg.worktreesDir;
    findings.push(
      isDirIgnored(ctx.mainRoot, dir)
        ? finding("worktrees-ignored", "ok", `${dir}/ is git-ignored`)
        : finding("worktrees-ignored", "error", `${dir}/ is not git-ignored; setup refuses to create worktrees`, `/${dir}/`),
    );
    const legacy = legacyRunLayout(cwd);
    if (legacy) findings.push(finding("legacy-run-layout", "error", legacy.message, `${MIGRATE_CLI} --apply`));
    else if (!isDirIgnored(ctx.mainRoot, "docs/plans")) {
      findings.push(finding("plans-not-ignored", "error", "docs/plans is not git-ignored; run records must never be committed in docs_repo mode (D31) and setup refuses", "/docs/plans/"));
    }
    const pending = archivePending(ctx.commonDir);
    if (pending) findings.push(finding("archive-pending", "warn", pending, `${LAND_CLI} archive`));
    const kept = archiveKept(ctx.commonDir);
    if (kept) findings.push(finding("archive-kept", "ok", kept));
    if (PR_MODES.includes(cfg.landing.mode)) findings.push(...prModeFindings(ctx, cfg, failFast(exec), earlyDocs));
  }

  for (const w of cfg.warnings) {
    findings.push(w.includes(OVERLAP) ? finding("docs-plans-overlap", "error", w) : finding("config-warnings", "warn", w));
  }

  if (ctx.commonDir) {
    const h = readHolder(ctx.commonDir);
    if (h) {
      if (h.corrupt) {
        const lp = join(ctx.commonDir, LOCK_NAME);
        findings.push(finding("lock-unreadable", "warn", `lock file ${lp} is unreadable`, `remove ${lp} manually, after making sure no land is running`));
      } else if (isStale(h)) {
        findings.push(finding("stale-lock", "warn", `lock held by ${describe(h)}, which is no longer running`, `${CLI} --release-lock`));
      } else {
        findings.push(finding("lock-held", "ok", `lock held by ${describe(h)}, started ${h.started_at}`));
      }
    }
    const left = leftovers(ctx.commonDir);
    for (const pl of left.parkedLive) {
      const what = pl.includes(".reclaim.") ? "the reclaim-mutex record" : "the lock record";
      findings.push(finding("parked-live-lock", "error", `${pl} holds ${what} of a running process; two processes may believe they hold the ${what.includes("mutex") ? "reclaim mutex" : "lock"}`, `check for running lands, then remove ${pl} manually`));
    }
    if (left.stale.length || left.reclaim) {
      const names = [...left.stale, ...(left.reclaim ? [left.reclaim] : [])].map((p) => p.slice(ctx.commonDir.length + 1));
      findings.push(finding("stale-leftovers", "warn", `leftover lock files: ${names.join(", ")}`, `${CLI} --sweep-stale`));
    }
    const liveHolder = h && !h.corrupt && !isStale(h) ? h.branch : null;
    for (const s of listStates(ctx.commonDir)) {
      if (!s.corrupt && s.branch !== liveHolder && !earlyDocs.has(s.branch) && !CODE_MERGED.includes(s.stage === "failed" ? s.failed_at : s.stage) && (docsPushedStage(s) || (cfg.enabled && codeNotPushed(s) && docsOnMainLocally(ctx, cfg, s)))) {
        findings.push(finding("docs-without-code", "error", `${s.branch} has its docs on the docs main branch but its code is not landed (stage ${stageLabel(s)})`, `land ${s.branch}`));
      }
      if (s.corrupt) findings.push(finding("corrupt-state", "warn", `corrupt land state file ${s.file}: ${s.error}`));
      else if (s.stage === "failed") {
        findings.push(finding("failed-branches", "warn", `${s.branch} failed at ${s.failed_at}${s.reason ? `: ${s.reason}` : ""}`, s.next_action ?? null));
      }
    }
  }
  return { findings, warnings: cfg.warnings };
}

function ghAuth(exec, cwd, mode) {
  let r;
  try {
    r = exec("gh", ["auth", "status"], { cwd, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
  } catch (e) {
    r = { error: e };
  }
  if (r?.error) {
    return r.error.code === "ENOENT"
      ? finding("gh-auth", "error", `gh is not installed; landing.mode ${mode} lands through pull requests and needs it`, "install the GitHub CLI (https://cli.github.com), then gh auth login")
      : finding("gh-auth", "error", `gh did not answer: ${r.error.message}`, "check gh and the network, then gh auth status");
  }
  if (r.status !== 0) return finding("gh-auth", "error", `gh is not authenticated: ${String(r.stderr || r.stdout || "").trim().split("\n")[0]}`, "gh auth login");
  return finding("gh-auth", "ok", `gh is installed and authenticated (landing.mode ${mode})`);
}

function prModeFindings(ctx, cfg, gh, earlyDocs) {
  const auth = ghAuth(gh, ctx.mainRoot, cfg.landing.mode);
  if (auth.level !== "ok") return [auth];
  const out = [auth];
  for (const s of listStates(ctx.commonDir)) {
    const at = s.stage === "failed" ? s.failed_at : s.stage;
    if (s.corrupt || !(PR_LANDING.includes(at) || DOCS_FIRST_LANDING.includes(at))) continue;
    const w = waitingPr(s, { mainRoot: ctx.mainRoot, cfg, gh });
    const early = earlyDocsPr(s, { mainRoot: ctx.mainRoot, cfg, gh });
    if (early) {
      earlyDocs.add(s.branch);
      out.push(finding("docs-without-code", "error", `${s.branch}: docs PR #${early.number} was merged before code PR #${s.code_pr?.number}; the docs main branch describes code that is not landed`, `get code PR #${s.code_pr?.number} merged, then land ${s.branch}; ${earlyDocsWayOut(ctx.commonDir, s.branch)}`));
    }
    if (w?.state === "CLOSED") {
      out.push(finding("landing-pr-closed", "warn", `${s.branch} is at ${stageLabel(s)}, but its ${w.kind} PR #${w.number} was closed without merging`, prNextAction(s, w, early)));
    }
    const code = at === "docs-first:docs-merging" ? viewLandingPr(s, "code", "code_pr", { mainRoot: ctx.mainRoot, cfg, gh }) : null;
    if (code?.state === "CLOSED") {
      out.push(finding("landing-pr-closed", "warn", `${s.branch} is at ${stageLabel(s)}, but its code PR #${code.number} was closed without merging; its docs PR may still merge if auto-merge is on`, prNextAction(s, code)));
    }
  }
  return out;
}

function countFiles(dir) {
  let n = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
  return n;
}

function archiveKept(commonDir) {
  const root = join(commonDir, "sdlc", "runs-kept");
  const n = countFiles(root);
  if (!n) return null;
  return `${n} file${n === 1 ? "" : "s"} kept out of the run archive in ${root} (ignored by the docs repo, over runs_archive_max_file_mb, a dot path or symlink of a drained run, or changed locally without a publish record); review them and move or delete them by hand`;
}

function readJsonSafe(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function archivePending(commonDir) {
  const root = join(commonDir, "sdlc", "runs");
  const runs = [];
  let keys = [];
  try {
    keys = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return null;
  }
  for (const k of keys) {
    let branch;
    try {
      branch = decodeURIComponent(k.name);
    } catch {
      branch = k.name;
    }
    let names = [];
    try {
      names = readdirSync(join(root, k.name), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name);
    } catch {}
    for (const n of names) {
      try {
        const blocked = readJsonSafe(join(root, k.name, `.${n}.error.json`));
        runs.push({ name: `${branch}/${n}`, mtime: statSync(join(root, k.name, n)).mtimeMs, blocked: typeof blocked?.error === "string" ? blocked.error : null });
      } catch {}
    }
  }
  if (!runs.length) return null;
  const blockedRuns = runs.filter((r) => r.blocked).map((r) => `${r.name}: ${r.blocked}`);
  const oldest = runs.reduce((a, b) => (b.mtime < a.mtime ? b : a));
  const err = readLastError(commonDir);
  const last = err && typeof err.error === "string" ? `; last archive error (${err.at ?? "unknown time"}): ${err.error}` : "";
  const why = blockedRuns.length ? `; blocked: ${blockedRuns.join("; ")} (edit or remove that copy under ${root}, or move it to ${join(commonDir, "sdlc", "runs-kept")}, then run archive)` : "";
  return `${runs.length === 1 ? "1 run waits" : `${runs.length} runs wait`} in ${root} for the run archive (oldest: ${oldest.name}, ${new Date(oldest.mtime).toISOString().slice(0, 10)})${why}${last}`;
}

function docsOnMainLocally(ctx, cfg, state) {
  const shas = docsShas(state);
  if (!shas.length) return false;
  const integ = join(ctx.mainRoot, cfg.worktreesDir, "_integration", cfg.path);
  const repo = isRepo(integ) ? integ : docsRepoFor(ctx, cfg, state);
  if (!repo) return false;
  const target = `${cfg.remote}/${cfg.mainBranch}`;
  return shas.some((sha) => runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: repo }).code === 0 &&
    runGit(["merge-base", "--is-ancestor", sha, target], { cwd: repo }).code === 0);
}

export const doctorChecks = (cwd, opts) => inspect(cwd, opts).findings;

class Refusal extends Error {}

function releaseStaleLock(commonDir) {
  const h = readHolder(commonDir);
  if (!h) throw new Refusal("no lock is held");
  if (!isStale(h)) throw new Refusal(`lock held by ${describe(h)}; not stale, refusing to release it`);
  if (!releaseStale(commonDir).released) throw new Refusal("lock changed while releasing; left in place");
  return `released stale lock held by ${describe(h)}`;
}

function sweepStale(commonDir) {
  const left = leftovers(commonDir);
  const actions = [];
  for (const p of left.stale) {
    rmSync(p, { force: true });
    actions.push(`removed ${p.slice(commonDir.length + 1)}`);
  }
  if (left.reclaim && sweepReclaim(left.reclaim)) actions.push(`removed ${left.reclaim.slice(commonDir.length + 1)}`);
  return actions;
}

export async function run(args, ctx) {
  let values;
  try {
    ({ values } = parseArgs({ args, allowPositionals: false, strict: true, options: { "release-lock": { type: "boolean" }, "sweep-stale": { type: "boolean" } } }));
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const actions = [];
  if (values["release-lock"] || values["sweep-stale"]) {
    const pc = projectContext(ctx.cwd);
    if (!pc.commonDir) {
      const msg = "not inside a git repository";
      return { code: 1, result: { error: msg }, text: msg };
    }
    try {
      if (values["release-lock"]) actions.push(releaseStaleLock(pc.commonDir));
      if (values["sweep-stale"]) actions.push(...sweepStale(pc.commonDir));
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return { code: 1, result: { error: e.message }, text: e.message };
    }
  }
  const { findings, warnings } = inspect(ctx.cwd, { exec: ctx.exec ?? defaultExec });
  const lines = findings.map((f) => `${f.level.padEnd(5)} ${f.id}: ${f.message}${f.fix ? `\n      fix: ${f.fix.replaceAll("\n", "\n           ")}` : ""}`);
  return { code: 0, result: { findings, actions, warnings }, text: [...actions.map((a) => `done: ${a}`), ...lines].join("\n") };
}
