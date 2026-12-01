import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext, NON_INTERACTIVE, NON_INTERACTIVE_CLONE } from "./git.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { readState, stateKey } from "./state.mjs";
import { acquireLock, stillHeld } from "./lock.mjs";
import { Refusal, LockBusy } from "./errors.mjs";
import { StepFailed, integrationOf, prepareIntegration, fetchDocs, resetDocs, isOurDetachedWorktree } from "./landing-steps.mjs";

export const ARCHIVE_WAIT_SEC = 30;
const STATUSES = ["sealed", "landed", "abandoned"];
const DATED = /^(\d{4}-\d{2}-\d{2})-(.+)$/;
export const SLUG_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;
export const ARTIFACT = /^[^.].*\.(md|json)$/;
const LOCK_LOST = "merge lock lost before push";

const refuse = (msg) => new Refusal(msg);
const readText = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const readStateSafe = (commonDir, branch) => {
  try {
    return readState(commonDir, branch);
  } catch {
    return null;
  }
};

export function statusFor(state) {
  if (state?.stage === "landed" || state?.stage === "cleaned") return "landed";
  if (state?.stage === "abandoned") return "abandoned";
  return "sealed";
}

const today = () => new Date().toISOString().slice(0, 10);

function runDate(dir, tel) {
  if (typeof tel?.started_at === "string" && ISO_DATE.test(tel.started_at)) return tel.started_at.slice(0, 10);
  const anchor = Number(readText(join(dir, ".checkpoint", "_started_at"))?.trim());
  if (Number.isFinite(anchor) && anchor > 0) return new Date(anchor * 1000).toISOString().slice(0, 10);
  return today();
}

const scalar = (v) => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "boolean") return String(v);
  return JSON.stringify(String(v));
};

function docsNotes(tel, docsPath) {
  const prefix = `${docsPath}/`;
  const files = Array.isArray(tel?.touched_files) ? tel.touched_files : [];
  return [...new Set(files.filter((f) => typeof f === "string" && f.startsWith(prefix) && f.endsWith(".md"))
    .map((f) => f.slice(prefix.length, -3)))].sort();
}

export function renderRunMd(telemetry, state, note, { slug, date, status = "sealed", docsPath = null } = {}) {
  const tel = telemetry ?? {};
  const name = slug ?? tel.task_slug ?? null;
  const day = date ?? (typeof tel.started_at === "string" && ISO_DATE.test(tel.started_at) ? tel.started_at.slice(0, 10) : null);
  const fields = [
    ["slug", scalar(name)],
    ["branch", scalar(state?.branch ?? null)],
    ["date", day && ISO_DATE.test(day) ? day.slice(0, 10) : "null"],
    ["status", STATUSES.includes(status) ? status : "sealed"],
    ["stack", scalar(typeof tel.stack === "string" ? tel.stack : null)],
    ["workflow", scalar(typeof tel.workflow === "string" ? tel.workflow : null)],
    ["phases", scalar(Array.isArray(tel.phases) ? tel.phases.length : null)],
    ["cost_usd", scalar(typeof tel.total_cost_usd === "number" ? tel.total_cost_usd : null)],
    ["wall_clock_seconds", scalar(typeof tel.wall_clock_seconds === "number" ? tel.wall_clock_seconds : null)],
    ["pr_url", scalar(state?.pr?.url ?? null)],
    ["change_note", scalar(name ? `[[changes/${name}]]` : null)],
  ];
  const text = String(note ?? "").trim();
  const links = [];
  if (name) links.push(`- Change note: [[changes/${name}]]`);
  const notes = docsPath ? docsNotes(tel, docsPath) : [];
  if (notes.length) links.push(`- Docs: ${notes.map((n) => `[[${n}]]`).join(", ")}`);
  return [
    "---", ...fields.map(([k, v]) => `${k}: ${v}`), "---", "",
    `# Run ${name ?? "unknown"}`, "",
    text || "No session note.", "",
    ...(links.length ? ["## Links", "", ...links, ""] : []),
  ].join("\n");
}

function journalNote(runsArchive) {
  return [
    "# SDLC run journal", "",
    "One row per archived pipeline run, newest first. Each run's `run.md` holds the data; nothing is appended here.", "",
    "```dataview",
    "TABLE WITHOUT ID link(file.path, slug) AS run, date, branch, status, workflow, phases, cost_usd, wall_clock_seconds, pr_url",
    `FROM "${runsArchive}"`,
    'WHERE file.name = "run"',
    "SORT date DESC, slug ASC",
    "```", "",
  ].join("\n");
}

function runIds(a, b) {
  const anchor = (d) => readText(join(d, ".checkpoint", "_started_at"))?.trim() || null;
  const started = (d) => readJson(join(d, "_telemetry.json"))?.started_at ?? null;
  const [aa, ba] = [anchor(a), anchor(b)];
  if (aa && ba) return [aa, ba];
  const [as, bs] = [started(a), started(b)];
  return as && bs ? [as, bs] : null;
}

// Unknown identity counts as a different run: a copy is never overwritten on a guess.
const sameRun = (a, b) => {
  const ids = runIds(a, b);
  return ids !== null && ids[0] === ids[1];
};

// The same run copied twice replaces its copy; a different run with the same slug goes beside it (R58).
export function stashRun(commonDir, branch, name, src, warnings = []) {
  const dir = join(commonDir, "sdlc", "runs", stateKey(branch));
  const first = join(dir, name);
  let target = first;
  for (let n = 2; existsSync(target) && !sameRun(target, src); n += 1) target = `${first}.${n}`;
  if (target !== first) warnings.push(`run record ${name} already preserved at ${first}; not overwritten`);
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmp = join(dir, `.tmp-${name}-${tag}`);
  const old = join(dir, `.old-${name}-${tag}`);
  const drop = (p) => {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {}
  };
  try {
    mkdirSync(dir, { recursive: true });
    cpSync(src, tmp, { recursive: true });
  } catch (e) {
    drop(tmp);
    throw new Error(`${target}: ${e.message}`);
  }
  const had = existsSync(target);
  try {
    if (had) renameSync(target, old);
    renameSync(tmp, target);
  } catch (e) {
    if (had && !existsSync(target) && existsSync(old)) {
      try {
        renameSync(old, target);
      } catch {}
    }
    drop(tmp);
    throw new Error(`${target}: ${e.message}`);
  }
  if (had) drop(old);
  return target;
}

function stashSlug(src, name) {
  const ts = readJson(join(src, "_telemetry.json"))?.task_slug;
  if (typeof ts === "string" && SLUG_SAFE.test(ts) && (name === ts || name.startsWith(`${ts}.`))) return ts;
  const m = /^(.+)\.\d+$/.exec(name);
  return m && existsSync(join(dirname(src), m[1])) ? m[1] : name;
}

const inode = (p) => {
  try {
    return statSync(p).ino;
  } catch {
    return null;
  }
};

function interimItems(commonDir) {
  const root = join(commonDir, "sdlc", "runs");
  let keys;
  try {
    keys = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  const out = [];
  for (const k of keys.sort((a, b) => a.name.localeCompare(b.name))) {
    let branch;
    try {
      branch = decodeURIComponent(k.name);
    } catch {
      continue;
    }
    const state = readStateSafe(commonDir, branch);
    const runs = readdirSync(join(root, k.name), { withFileTypes: true }).filter((d) => d.isDirectory() && SLUG_SAFE.test(d.name));
    for (const r of runs.sort((a, b) => a.name.localeCompare(b.name))) {
      const src = join(root, k.name, r.name);
      out.push({ src, name: r.name, slug: stashSlug(src, r.name), branch, state, interim: true, ino: inode(src) });
    }
  }
  return out;
}

function placeRun(I, cfg, item) {
  const tel = readJson(join(item.src, "_telemetry.json")) ?? {};
  const date = runDate(item.src, tel);
  const base = posix.join(cfg.runsArchive, `${date}-${item.name}`);
  let rel = base;
  for (let n = 2; existsSync(join(I.docs, rel)) && !sameRun(join(I.docs, rel), item.src); n += 1) rel = `${base}.${n}`;
  const dest = join(I.docs, rel);
  const prior = /^status: (\w+)$/m.exec(readText(join(dest, "run.md")) ?? "")?.[1];
  let status = statusFor(item.state);
  if (status === "sealed" && (prior === "landed" || prior === "abandoned")) status = prior;
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(item.src, { withFileTypes: true })) {
    if (e.isFile() && ARTIFACT.test(e.name)) copyFileSync(join(item.src, e.name), join(dest, e.name));
  }
  const note = readText(join(item.src, "_note.md")) ?? "";
  const state = { ...(item.state ?? {}), branch: item.branch };
  writeFileSync(join(dest, "run.md"), renderRunMd(tel, state, note, { slug: item.slug, date, status, docsPath: cfg.path }));
  return { rel, status };
}

function frontmatterOf(md) {
  const fm = md && /^---\n[\s\S]*?\n---\n/.exec(md);
  if (!fm) return null;
  const field = (k) => {
    const v = new RegExp(`^${k}: (.*)$`, "m").exec(fm[0])?.[1];
    if (v === undefined || v === "null") return null;
    try {
      return v.startsWith('"') ? JSON.parse(v) : v;
    } catch {
      return null;
    }
  };
  return { block: fm[0], slug: field("slug"), branch: field("branch"), status: field("status") };
}

function rewriteStatus(file, md, fm, status) {
  writeFileSync(file, fm.block.replace(/^status: .*$/m, `status: ${status}`) + md.slice(fm.block.length));
}

function pendingFlips(ctx, I, cfg, skip) {
  const root = join(I.docs, cfg.runsArchive);
  if (!existsSync(root)) return [];
  const out = [];
  for (const d of readdirSync(root).sort()) {
    const rel = posix.join(cfg.runsArchive, d);
    if (!DATED.test(d) || skip.has(rel)) continue;
    const file = join(root, d, "run.md");
    const md = readText(file);
    const fm = frontmatterOf(md);
    if (!fm || fm.status !== "sealed" || !fm.slug || !fm.branch) continue;
    const state = readStateSafe(ctx.commonDir, fm.branch);
    const status = statusFor(state);
    if (status === "sealed" || !(state.runs ?? []).includes(fm.slug)) continue;
    rewriteStatus(file, md, fm, status);
    out.push({ rel: posix.join(rel, "run.md"), slug: fm.slug, status });
  }
  return out;
}

export function ensureJournal(I, cfg) {
  const dir = posix.dirname(cfg.runsArchive);
  const rel = dir === "." ? "_journal.md" : posix.join(dir, "_journal.md");
  const file = join(I.docs, rel);
  if (existsSync(file) || runGit(["check-ignore", "-q", rel], { cwd: I.docs }).code === 0) return null;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, journalNote(cfg.runsArchive));
  return rel;
}

function git(step, args, cwd) {
  const r = runGit(args, { cwd });
  if (r.code !== 0) throw new StepFailed(step, r.stderr || r.stdout || `git ${args[0]} failed`);
  return r.stdout;
}

export function commitAndPush(ctx, cfg, I, lockRaw, write, message, seams) {
  for (let attempt = 1; ; attempt += 1) {
    const paths = write();
    if (!paths.length) return { changed: false, commit: null };
    git("archive-commit", ["add", "-A", "--", ...paths], I.docs);
    const diff = runGit(["diff", "--cached", "--quiet"], { cwd: I.docs });
    if (diff.code === 0) return { changed: false, commit: git("archive-commit", ["rev-parse", "HEAD"], I.docs) };
    if (diff.code !== 1) throw new StepFailed("archive-commit", diff.stderr || "git diff --cached failed");
    git("archive-commit", ["commit", "-q", "-m", message()], I.docs);
    seams.beforeDocsPush?.();
    if (!stillHeld(ctx.commonDir, lockRaw)) throw new StepFailed("docs-push", LOCK_LOST);
    const r = runGit(["push", "--no-recurse-submodules", cfg.remote, `HEAD:refs/heads/${cfg.mainBranch}`], { cwd: I.docs, ...NON_INTERACTIVE });
    if (r.code === 0) return { changed: true, commit: git("archive-commit", ["rev-parse", "HEAD"], I.docs) };
    if (attempt === 2) throw new StepFailed("docs-push", `docs push failed twice: ${r.stderr || r.stdout}`);
    fetchDocs(I, NON_INTERACTIVE);
    resetDocs(I);
  }
}

// Never touch an _integration that is not ours (D14) or one whose lock passed to a new holder.
export function safeReset(I, e) {
  if (e instanceof StepFailed && e.message === LOCK_LOST) return;
  if (!existsSync(join(I.docs, ".git")) || !isOurDetachedWorktree(I)) return;
  runGit(["checkout", "--no-recurse-submodules", "--detach", "--force", I.docsMain], { cwd: I.docs });
  runGit(["clean", "-fdx"], { cwd: I.docs });
}

const summary = (names) => (names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", "));

export function load(cwd) {
  const ctx = projectContext(cwd);
  if (!ctx.mainRoot) throw refuse("not inside a git repository");
  const cfg = loadDocsRepoConfig(ctx.mainRoot);
  if (!cfg.enabled) throw refuse(`docs_repo is not configured in .sdlc/sdlc.local.yaml${cfg.warnings.length ? ` (${cfg.warnings.join("; ")})` : ""}`);
  return { ctx, cfg };
}

const currentBranch = (cwd) => {
  const r = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  return r.code === 0 && r.stdout ? r.stdout : null;
};

export function archiveRun({ cwd, slug = null, waitSec = ARCHIVE_WAIT_SEC }, seams = {}) {
  const { ctx, cfg } = load(cwd);
  const warnings = [...cfg.warnings];
  let own = null;
  if (slug !== null) {
    if (!SLUG_SAFE.test(slug)) throw refuse(`invalid run slug ${JSON.stringify(slug)}`);
    const src = join(ctx.worktreeRoot, "docs", "plans", slug);
    if (!existsSync(src)) throw refuse(`no run ${slug} at ${src}`);
    if (!existsSync(join(src, ".checkpoint", "_sealed"))) throw refuse(`run ${slug} is not sealed; seal it with run/cli.mjs finish first`);
    const branch = currentBranch(ctx.worktreeRoot);
    if (!branch) throw refuse(`${ctx.worktreeRoot} has a detached HEAD; archive needs the run's branch`);
    own = { src, name: slug, slug, branch, state: readStateSafe(ctx.commonDir, branch), interim: false };
  }
  const result = { slug, path: null, commit: null, status: null, changed: false, pushed: false, deferred: false, drained: [], warnings };
  const defer = (why) => {
    result.deferred = true;
    if (!own) {
      warnings.push(`run archive deferred (${why}); preserved runs stay in ${join(ctx.commonDir, "sdlc", "runs")} until the next archive`);
      return result;
    }
    try {
      const target = stashRun(ctx.commonDir, own.branch, own.name, own.src, warnings);
      warnings.push(`run archive deferred (${why}); run ${slug} copied to ${target}, which the next archive call publishes`);
    } catch (e) {
      warnings.push(`run archive deferred (${why}); copying run ${slug} to the interim store failed (${e.message}); it stays in ${own.src}`);
    }
    return result;
  };
  const lock = acquireLock(ctx.commonDir, { branch: own?.branch ?? "archive", waitSec });
  if (!lock.ok) return defer(new LockBusy(lock.holder).message);
  const I = integrationOf(ctx, cfg, own?.branch ?? "archive");
  try {
    prepareIntegration(I, NON_INTERACTIVE_CLONE);
    const items = [...interimItems(ctx.commonDir), ...(own ? [own] : [])];
    let placed = [];
    let flips = [];
    const write = () => {
      placed = items.map((it) => ({ it, ...placeRun(I, cfg, it) }));
      flips = pendingFlips(ctx, I, cfg, new Set(placed.map((p) => p.rel)));
      const journal = ensureJournal(I, cfg);
      return [...placed.map((p) => p.rel), ...flips.map((f) => f.rel), ...(journal ? [journal] : [])];
    };
    const message = () => {
      const parts = [];
      if (placed.length) parts.push(`archive ${summary([...new Set(placed.map((p) => p.it.slug))])}`);
      if (flips.length) parts.push(`mark ${summary(flips.map((f) => `${f.slug} ${f.status}`))}`);
      return `docs(runs): ${parts.join("; ")}`;
    };
    const out = commitAndPush(ctx, cfg, I, lock.raw, write, message, seams);
    result.changed = out.changed;
    result.pushed = out.changed;
    result.commit = out.commit;
    for (const p of placed) {
      if (p.it.interim) {
        if (inode(p.it.src) !== p.it.ino) {
          warnings.push(`run ${p.it.name} of ${p.it.branch} was preserved again during the archive; kept for the next archive`);
          continue;
        }
        rmSync(p.it.src, { recursive: true, force: true });
        result.drained.push({ branch: p.it.branch, run: p.it.name, path: p.rel, status: p.status });
      } else {
        result.path = p.rel;
        result.status = p.status;
      }
    }
    if (slug !== null && result.path === null) {
      const hit = result.drained.find((d) => d.run === slug);
      if (hit) Object.assign(result, { path: hit.path, status: hit.status });
    }
    return result;
  } catch (e) {
    safeReset(I, e);
    return defer(e?.message ?? String(e));
  } finally {
    lock.release();
  }
}

// Pure fs, so finish spawns no git in a project that never configured docs_repo.
function mainRootByFs(root) {
  const dotgit = join(root, ".git");
  let st;
  try {
    st = statSync(dotgit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return root;
  const m = /^gitdir:\s*(.+)$/m.exec(readText(dotgit) ?? "");
  if (!m) return null;
  const gitdir = resolve(root, m[1].trim());
  const common = readText(join(gitdir, "commondir"))?.trim();
  const cd = common ? resolve(gitdir, common) : gitdir;
  return basename(cd) === ".git" ? dirname(cd) : null;
}

const declaresDocsRepo = (dir) => /^docs_repo\s*:/m.test(readText(join(dir, ".sdlc", "sdlc.local.yaml")) ?? "");

export function archiveSealedRun(runDir) {
  const abs = resolve(runDir);
  const plans = dirname(abs);
  if (basename(plans) !== "plans" || basename(dirname(plans)) !== "docs") return null;
  const root = dirname(dirname(plans));
  const main = mainRootByFs(root);
  if (!declaresDocsRepo(root) && !(main && declaresDocsRepo(main))) return null;
  const ctx = projectContext(root);
  if (!ctx.mainRoot || !existsSync(join(ctx.mainRoot, ".sdlc", "sdlc.local.yaml"))) return null;
  if (!loadDocsRepoConfig(ctx.mainRoot).enabled) return null;
  return archiveRun({ cwd: root, slug: basename(abs) });
}

export function setRunStatus({ cwd, slug, slugs, status, branch = null, lock = null, waitSec = ARCHIVE_WAIT_SEC }, seams = {}) {
  if (!STATUSES.includes(status)) throw refuse(`status must be one of ${STATUSES.join(", ")}`);
  const wanted = slugs ?? [slug];
  if (!wanted.length) return null;
  const { ctx, cfg } = load(cwd);
  const held = lock ?? acquireLock(ctx.commonDir, { branch: branch ?? "archive", waitSec });
  if (!held.ok) throw new LockBusy(held.holder);
  const I = integrationOf(ctx, cfg, branch ?? "archive");
  try {
    prepareIntegration(I, NON_INTERACTIVE_CLONE);
    let marked = [];
    const write = () => {
      marked = [];
      const root = join(I.docs, cfg.runsArchive);
      if (!existsSync(root)) return [];
      const paths = [];
      for (const d of readdirSync(root).sort()) {
        if (!DATED.test(d)) continue;
        const file = join(root, d, "run.md");
        const md = readText(file);
        const fm = frontmatterOf(md);
        if (!fm || !wanted.includes(fm.slug) || fm.status === status) continue;
        if (branch && fm.branch !== branch) continue;
        rewriteStatus(file, md, fm, status);
        paths.push(posix.join(cfg.runsArchive, d, "run.md"));
        marked.push(fm.slug);
      }
      return paths;
    };
    const out = commitAndPush(ctx, cfg, I, held.raw, write, () => `docs(runs): mark ${summary([...new Set(marked)])} ${status}`, seams);
    return out.changed ? out.commit : null;
  } catch (e) {
    safeReset(I, e);
    throw e instanceof StepFailed ? refuse(e.message) : e;
  } finally {
    if (!lock) held.release();
  }
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { wait: { type: "string" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const usage = "usage: archive [<slug>] [--wait <sec>]  (no slug: archive only the runs preserved under the git common dir)";
  const { positionals, values } = parsed;
  const waitSec = values.wait === undefined ? ARCHIVE_WAIT_SEC : Number(values.wait);
  if (positionals.length > 1 || !Number.isFinite(waitSec) || waitSec < 0) return { code: 2, result: { error: usage }, text: usage };
  const slug = positionals[0] ?? null;
  try {
    const r = archiveRun({ cwd: ctx.cwd, slug, waitSec });
    const lines = r.warnings.map((w) => `warning: ${w}`);
    if (!r.deferred) {
      if (slug !== null) lines.push(`${slug}: ${r.changed ? "archived" : "already archived"} at ${r.path} (${r.status})`);
      for (const d of r.drained) lines.push(`drained preserved run ${d.run} of ${d.branch} into ${d.path} (${d.status})`);
      lines.push(r.changed ? `pushed ${r.commit?.slice(0, 12)}` : "run archive unchanged");
    }
    return { code: 0, result: r, text: lines.join("\n") };
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
