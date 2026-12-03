import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { runGit, projectContext, NON_INTERACTIVE, NON_INTERACTIVE_CLONE } from "./git.mjs";
import { loadDocsRepoConfig } from "./config.mjs";
import { readState, stateKey } from "./state.mjs";
import { acquireLock, stillHeld } from "./lock.mjs";
import { Refusal, LockBusy } from "./errors.mjs";
import { StepFailed, integrationOf, prepareDocsIntegration, fetchDocs, resetDocs, isOurDetachedWorktree } from "./landing-steps.mjs";

export const ARCHIVE_WAIT_SEC = 30;
const STATUSES = ["sealed", "landed", "abandoned"];
const RENDERED = [...STATUSES, "migrated"];
const KEPT_STATUSES = ["landed", "abandoned", "migrated"];
const BEGIN = "<!-- sdlc-run:begin (generated; edits between these markers are replaced) -->";
const END = "<!-- sdlc-run:end -->";
const LEFTOVER_MS = 60 * 60 * 1000;
const REQUIRED = ["run.md", "_telemetry.json"];

export class ArchiveRefused extends Refusal {}
export class ArchiveIgnored extends ArchiveRefused {}
const UNATTENDED_COMMIT_MS = 20000;
const MANIFEST = "_archived.manifest";
const DATED = /^(\d{4}-\d{2}-\d{2})-(.+)$/;
export const SLUG_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;
export const RUN_RECORD = /^[^.].*\.(md|json)$/;
export const hiddenPath = (rel) => rel.split("/").some((seg) => seg.startsWith("."));

// Regular files only: a symlink is reported, never followed, so nothing outside the run reaches the shared remote.
export function runFiles(dir) {
  const files = [];
  const links = [];
  const hidden = [];
  const walk = (rel) => {
    for (const e of readdirSync(rel ? join(dir, rel) : dir, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith(".")) {
        if (p !== ".checkpoint" && e.name !== ".DS_Store") hidden.push(p);
        continue;
      }
      if (e.isSymbolicLink()) links.push(p);
      else if (e.isDirectory()) walk(p);
      else if (e.isFile()) files.push(p);
    }
  };
  walk("");
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return { files: files.sort(order), links: links.sort(order), hidden: hidden.sort(order) };
}

const mib = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

function artifactLines(files) {
  const top = files.filter((f) => !f.includes("/") && f !== "run.md");
  const dirs = new Map();
  for (const f of files) {
    const i = f.indexOf("/");
    if (i > 0) dirs.set(f.slice(0, i), (dirs.get(f.slice(0, i)) ?? 0) + 1);
  }
  const href = (f) => encodeURIComponent(f).replace(/\(/g, "%28").replace(/\)/g, "%29");
  const label = (f) => f.replace(/[\\[\]]/g, "\\$&");
  return [
    ...top.map((f) => `- [${label(f)}](${href(f)})`),
    ...[...dirs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, n]) => `- \`${d}/\` — ${n} file${n === 1 ? "" : "s"}`),
  ];
}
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

export function renderRunMd(telemetry, state, note, { slug, date, status = "sealed", docsPath = null, artifacts = [] } = {}) {
  const tel = telemetry ?? {};
  const name = slug ?? tel.task_slug ?? null;
  const day = date ?? (typeof tel.started_at === "string" && ISO_DATE.test(tel.started_at) ? tel.started_at.slice(0, 10) : null);
  const fields = [
    ["slug", scalar(name)],
    ["branch", scalar(state?.branch ?? null)],
    ["date", day && ISO_DATE.test(day) ? day.slice(0, 10) : "null"],
    ["status", RENDERED.includes(status) ? status : "sealed"],
    ["stack", scalar(typeof tel.stack === "string" ? tel.stack : null)],
    ["workflow", scalar(typeof tel.workflow === "string" ? tel.workflow : null)],
    // null, not omitted: mergeRunMd keeps any frontmatter key the render stops writing.
    ["policy", scalar(typeof tel.policy === "string" && tel.policy && tel.policy !== "standard" ? tel.policy : null)],
    ["phases", scalar(Array.isArray(tel.phases) ? tel.phases.length : null)],
    ["cost_usd", scalar(typeof tel.total_cost_usd === "number" ? tel.total_cost_usd : null)],
    ["wall_clock_seconds", scalar(typeof tel.wall_clock_seconds === "number" ? tel.wall_clock_seconds : null)],
    ["pr_url", scalar(state?.pr?.url ?? null)],
    ["change_note", scalar(name ? `[[changes/${name}]]` : null)],
    ["started_at", scalar(typeof tel.started_at === "string" ? tel.started_at : null)],
  ];
  const text = String(note ?? "").trim();
  const links = [];
  if (name) links.push(`- Change note: [[changes/${name}]]`);
  const notes = docsPath ? docsNotes(tel, docsPath) : [];
  if (notes.length) links.push(`- Docs: ${notes.map((n) => `[[${n}]]`).join(", ")}`);
  const listed = artifactLines(artifacts);
  return [
    "---", ...fields.map(([k, v]) => `${k}: ${v}`), "---", "",
    BEGIN,
    `# Run ${name ?? "unknown"}`, "",
    text || "No session note.", "",
    ...(links.length ? ["## Links", "", ...links, ""] : []),
    ...(listed.length ? ["## Artifacts", "", ...listed, ""] : []),
    END, "",
  ].join("\n");
}

const FM = /^---\n([\s\S]*?)\n---\n/;
const lf = (s) => s.replace(/\r\n/g, "\n");

// Teammates' own frontmatter keys and anything outside the generated block survive a regeneration.
export function mergeRunMd(existingRaw, fresh) {
  const existing = existingRaw == null ? existingRaw : lf(existingRaw);
  const old = FM.exec(existing ?? "");
  if (!old) return fresh;
  const next = FM.exec(fresh);
  const generated = new Set(next[1].split("\n").map((l) => /^([A-Za-z0-9_-]+):/.exec(l)?.[1]).filter(Boolean));
  let keep = false;
  const extra = old[1].split("\n").filter((l) => {
    const key = /^([A-Za-z0-9_-]+):/.exec(l)?.[1];
    if (key) keep = !generated.has(key);
    return keep;
  });
  const head = `---\n${[next[1], ...extra].join("\n")}\n---\n`;
  const body = existing.slice(old[0].length);
  const freshBody = fresh.slice(next[0].length);
  const b = body.indexOf(BEGIN);
  const e = b < 0 ? -1 : body.indexOf(END, b);
  if (e < 0) return head + freshBody;
  const block = freshBody.slice(freshBody.indexOf(BEGIN), freshBody.indexOf(END) + END.length);
  return head + body.slice(0, b) + block + body.slice(e + END.length);
}

function journalNote(runsArchive) {
  return [
    "# SDLC run journal", "",
    "One row per archived pipeline run, newest first. Each run's `run.md` holds the data; nothing is appended here.", "",
    "```dataview",
    "TABLE WITHOUT ID link(file.path, slug) AS run, date, branch, status, workflow, policy, phases, cost_usd, wall_clock_seconds, pr_url",
    `FROM "${runsArchive}"`,
    'WHERE file.name = "run"',
    "SORT date DESC, slug ASC",
    "```", "",
  ].join("\n");
}

const startedOf = (v) => (typeof v === "string" && v ? v : null);
const lexists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const plainFile = (p) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};
const readPlain = (p) => (plainFile(p) ? readText(p) : null);
const readPlainJson = (p) => {
  const t = readPlain(p);
  try {
    return t === null ? null : JSON.parse(t);
  } catch {
    return null;
  }
};
const anchorIso = (dir) => {
  const n = Number(readText(join(dir, ".checkpoint", "_started_at"))?.trim());
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
};
const sourceId = (dir) => startedOf(readJson(join(dir, "_telemetry.json"))?.started_at) ?? anchorIso(dir);
const archivedId = (dir) => frontmatterOf(readPlain(join(dir, "run.md")))?.started_at ?? startedOf(readPlainJson(join(dir, "_telemetry.json"))?.started_at);

// An archived copy is the same run only when both carry the same started_at.
const sameArchivedRun = (dest, src) => {
  const a = archivedId(dest);
  return a !== null && a === sourceId(src);
};

// Unknown identity counts as a different run: a copy is never overwritten on a guess.
const sameRun = (a, b) => {
  const id = sourceId(a);
  return id !== null && id === sourceId(b);
};

function sweepLeftovers(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!/^\.(tmp|old)-/.test(n)) continue;
    try {
      if (Date.now() - statSync(join(dir, n)).mtimeMs > LEFTOVER_MS) rmSync(join(dir, n), { recursive: true, force: true });
    } catch {}
  }
}

// The same run copied twice replaces its copy; a different run with the same slug goes beside it (R58).
export function stashRun(commonDir, branch, name, src, warnings = []) {
  const dir = join(commonDir, "sdlc", "runs", stateKey(branch));
  const first = join(dir, name);
  let target = first;
  for (let n = 2; existsSync(target) && !sameRun(target, src); n += 1) target = `${first}.${n}`;
  if (target !== first) warnings.push(`run record ${name} already preserved at ${first}; not overwritten`);
  sweepLeftovers(dir);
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
    let runs = [];
    try {
      runs = readdirSync(join(root, k.name), { withFileTypes: true }).filter((d) => d.isDirectory() && SLUG_SAFE.test(d.name));
    } catch {
      continue;
    }
    for (const r of runs.sort((a, b) => a.name.localeCompare(b.name))) {
      const src = join(root, k.name, r.name);
      out.push({ src, name: r.name, slug: stashSlug(src, r.name), branch, state, interim: true, ino: inode(src) });
    }
  }
  return out;
}

export function ignoreRules(repo, paths) {
  const out = new Map();
  if (!paths.length) return out;
  const r = spawnSync("git", ["check-ignore", "--stdin", "-z", "-v"], { cwd: repo, input: `${paths.join("\0")}\0`, encoding: "utf8" });
  if (r.error || r.status !== 0) return out;
  const f = r.stdout.split("\0");
  for (let i = 0; i + 3 < f.length; i += 4) {
    const [source, line, pattern, path] = f.slice(i, i + 4);
    if (!pattern || pattern.startsWith("!")) continue;
    out.set(path, `${source}:${line}:${pattern}`);
  }
  return out;
}

const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// The archive's content comes from a shared remote: never write through a symlink it holds.
function unlinkIfLink(p) {
  if (isLink(p)) unlinkSync(p);
}

export const hasInterimRuns = (commonDir) => interimItems(commonDir).length > 0;

// A symlink committed on the shared docs remote would redirect every write below it.
export function guardPath(docs, rel) {
  const root = realpathSync(docs);
  const segs = rel.split("/").filter(Boolean);
  for (let i = 0; i < segs.length; i += 1) {
    const sub = segs.slice(0, i + 1).join("/");
    const cur = join(docs, sub);
    if (isLink(cur)) {
      let to = "?";
      try {
        to = readlinkSync(cur);
      } catch {}
      throw new ArchiveRefused(`${sub} in the docs checkout is a symlink (to ${to}); the run archive never writes through it: replace it with a directory on the docs main branch, then run land archive`);
    }
    if (!existsSync(cur)) return;
    const real = realpathSync(cur);
    if (real !== root && !real.startsWith(root + sep)) throw new ArchiveRefused(`${sub} resolves outside the docs checkout ${docs}`);
  }
}

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function placeRun(I, cfg, item, warnings) {
  const tel = readJson(join(item.src, "_telemetry.json")) ?? {};
  const date = runDate(item.src, tel);
  const base = posix.join(cfg.runsArchive, `${date}-${item.slug}`);
  const baseName = posix.basename(base);
  let siblings = [];
  try {
    siblings = readdirSync(join(I.docs, cfg.runsArchive)).filter((d) => d === baseName || (d.startsWith(`${baseName}.`) && /^\d+$/.test(d.slice(baseName.length + 1))));
  } catch {}
  const same = siblings.sort((x, y) => x.localeCompare(y, "en", { numeric: true }))
    .find((d) => !isLink(join(I.docs, cfg.runsArchive, d)) && sameArchivedRun(join(I.docs, cfg.runsArchive, d), item.src));
  let rel = same ? posix.join(cfg.runsArchive, same) : base;
  for (let n = 2; !same && lexists(join(I.docs, rel)); n += 1) rel = `${base}.${n}`;
  guardPath(I.docs, rel);
  const dest = join(I.docs, rel);
  const existed = existsSync(dest);
  const reconcileOnly = existed && item.interim;
  const prior = frontmatterOf(readPlain(join(dest, "run.md")))?.status;
  let status = statusFor(item.state);
  if (status === "sealed" && KEPT_STATUSES.includes(prior)) status = prior;
  const { files: found, links, hidden } = runFiles(item.src);
  for (const l of links) warnings.push(`${posix.join(rel, l)} not archived: it is a symlink in the run dir, and the archive never follows one`);
  const maxBytes = (cfg.runsArchiveMaxFileMb ?? 0) * 1024 * 1024;
  const oversized = [];
  const own = found.filter((n) => {
    if (n === "run.md") return false;
    if (!maxBytes || REQUIRED.includes(n)) return true;
    const size = statSync(join(item.src, n)).size;
    if (size <= maxBytes) return true;
    oversized.push(n);
    warnings.push(`${posix.join(rel, n)} not archived: ${mib(size)} is over runs_archive_max_file_mb (${cfg.runsArchiveMaxFileMb})`);
    return false;
  });
  const manifest = readJson(join(item.src, ".checkpoint", MANIFEST))?.files ?? null;
  const diverged = [];
  const wanted = own.filter((n) => {
    const there = join(dest, n);
    if (!existed || !lexists(there)) return true;
    if (manifest && typeof manifest === "object") return manifest[n] !== sha(join(item.src, n));
    if (!reconcileOnly || n === "_note.md") return true;
    if (!plainFile(there) || sha(there) !== sha(join(item.src, n))) diverged.push(n);
    return false;
  });
  const names = [...wanted, "run.md"];
  const ignored = ignoreRules(I.docs, names.map((n) => posix.join(rel, n)));
  const skipped = [];
  for (const [path, rule] of ignored) {
    if (REQUIRED.some((r) => path === posix.join(rel, r))) {
      throw new ArchiveIgnored(`the docs repo ignores ${path} (${rule}), so run ${item.slug} cannot be archived; remove that rule or change runs_archive in .sdlc/sdlc.local.yaml, then run land archive`);
    }
    skipped.push(path.slice(rel.length + 1));
    warnings.push(`${path} not archived: the docs repo ignores it (${rule})`);
  }
  const placed = names.filter((n) => !ignored.has(posix.join(rel, n)));
  const hashes = Object.fromEntries(own.filter((n) => !skipped.includes(n) && !diverged.includes(n)).map((n) => [n, sha(join(item.src, n))]));
  const kept = [
    ...skipped.map((name) => ({ name, why: "the docs repo ignores it, so it is not in the run archive" })),
    ...oversized.map((name) => ({ name, why: `it is over runs_archive_max_file_mb (${cfg.runsArchiveMaxFileMb}), so it is not in the run archive` })),
    ...diverged.map((name) => ({ name, why: `it differs from ${posix.join(rel, name)} and the run has no publish record, so neither copy was overwritten` })),
    ...hidden.map((name) => ({ name, why: "the run archive leaves out dot paths" })),
    ...links.map((name) => ({ name, why: "the run archive never follows a symlink" })),
  ];
  mkdirSync(dest, { recursive: true });
  for (const n of placed) {
    if (n === "run.md") {
      unlinkIfLink(join(dest, n));
      continue;
    }
    const sub = posix.dirname(n);
    if (sub !== ".") {
      guardPath(I.docs, posix.join(rel, sub));
      mkdirSync(join(dest, sub), { recursive: true });
    }
    unlinkIfLink(join(dest, n));
    copyFileSync(join(item.src, n), join(dest, n));
  }
  const note = readText(join(item.src, "_note.md")) ?? readPlain(join(dest, "_note.md")) ?? "";
  const shown = reconcileOnly ? (readPlainJson(join(dest, "_telemetry.json")) ?? tel) : tel;
  const id = startedOf(shown.started_at) ?? sourceId(item.src);
  const state = { ...(item.state ?? {}), branch: item.branch };
  const fresh = renderRunMd({ ...shown, started_at: id }, state, note, { slug: item.slug, date, status, docsPath: cfg.path, artifacts: runFiles(dest).files });
  writeFileSync(join(dest, "run.md"), mergeRunMd(readPlain(join(dest, "run.md")), fresh));
  return { rel, status, files: placed.map((n) => posix.join(rel, n)), kept, hashes };
}

const isRunDir = (src) => existsSync(join(src, "_telemetry.json")) || existsSync(join(src, ".checkpoint", "_started_at"));

function fileCount(dir) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? fileCount(join(dir, e.name)) : 1;
  return n;
}

// A dir with no telemetry and no start anchor (a report rollup, a leftover, a lone AAR) is not a run.
function setAsideNonRuns(commonDir, items, warnings) {
  const runs = [];
  for (const it of items) {
    if (!it.interim || (it.name !== "rollup" && isRunDir(it.src))) {
      runs.push(it);
      continue;
    }
    try {
      if (fileCount(it.src) === 0) {
        removeCopy(it.src);
        continue;
      }
      const base = join(commonDir, "sdlc", "runs-kept", stateKey(it.branch), it.name);
      let target = base;
      for (let k = 2; existsSync(target); k += 1) target = `${base}.${k}`;
      mkdirSync(dirname(target), { recursive: true });
      renameSync(it.src, target);
      warnings.push(`${target}: kept here, not archived: ${it.name} of ${it.branch} has no _telemetry.json and no .checkpoint/_started_at, so it is not a pipeline run`);
    } catch (e) {
      warnings.push(`${it.src} is not a pipeline run and could not be set aside (${e.message}); left in the interim store`);
    }
  }
  return runs;
}

// A relative link that leaves the run would dangle from runs-kept, so it is kept absolute.
function keptLink(src, from) {
  const link = readlinkSync(from);
  if (isAbsolute(link)) return link;
  const to = resolve(dirname(from), link);
  return to === src || to.startsWith(src + sep) ? link : to;
}

function keepFiles(commonDir, item, kept, warnings) {
  if (!kept.length) return true;
  const dir = join(commonDir, "sdlc", "runs-kept", stateKey(item.branch), item.name);
  try {
    mkdirSync(dir, { recursive: true });
    for (const { name, why } of kept) {
      let target = join(dir, name);
      for (let k = 2; lexists(target); k += 1) target = join(dir, `${name}.${k}`);
      mkdirSync(dirname(target), { recursive: true });
      const from = join(item.src, name);
      if (lstatSync(from).isSymbolicLink()) symlinkSync(keptLink(item.src, from), target);
      else cpSync(from, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      warnings.push(`${target}: kept here because ${why}`);
    }
    return true;
  } catch (e) {
    warnings.push(`run ${item.name} of ${item.branch} kept in the interim store: saving files to ${dir} failed (${e.message})`);
    return false;
  }
}

function writeManifest(src, hashes, warnings) {
  const file = join(src, ".checkpoint", MANIFEST);
  try {
    mkdirSync(join(src, ".checkpoint"), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ files: hashes }, null, 2)}\n`);
  } catch (e) {
    warnings.push(`could not record what was published in ${file} (${e.message}); a later drain of this run keeps its changed files under runs-kept instead of publishing them`);
  }
}

function recordInWorktree(item, hashes, warnings) {
  if (typeof item.state?.worktree !== "string") return;
  const wt = join(item.state.worktree, "docs", "plans", item.slug);
  const id = sourceId(item.src);
  if (id !== null && existsSync(join(wt, "_telemetry.json")) && sourceId(wt) === id) writeManifest(wt, hashes, warnings);
}

function removeCopy(src) {
  const trash = join(dirname(src), `.old-${basename(src)}-${process.pid}-${Date.now()}`);
  renameSync(src, trash);
  rmSync(trash, { recursive: true, force: true });
}

// Callers that rewrite the file must pass lf(md): the block offsets refer to LF text.
function frontmatterOf(raw) {
  const md = raw == null ? raw : lf(raw);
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
  return { block: fm[0], slug: field("slug"), branch: field("branch"), status: field("status"), started_at: startedOf(field("started_at")) };
}

function rewriteStatus(file, md, fm, status) {
  unlinkIfLink(file);
  writeFileSync(file, fm.block.replace(/^status: .*$/m, `status: ${status}`) + md.slice(fm.block.length));
}

// slug + branch alone also match another clone's run or an older run of a reused branch name.
function localIds(ctx, branch, state, slug) {
  const ids = new Set();
  const add = (dir) => {
    if (existsSync(join(dir, "_telemetry.json"))) ids.add(sourceId(dir));
  };
  if (typeof state?.worktree === "string") add(join(state.worktree, "docs", "plans", slug));
  const store = join(ctx.commonDir, "sdlc", "runs", stateKey(branch));
  let names = [];
  try {
    names = readdirSync(store);
  } catch {}
  for (const n of names) if (n === slug || n.startsWith(`${slug}.`)) add(join(store, n));
  return ids;
}

const isThisRun = (ctx, fm, state) => localIds(ctx, fm.branch, state, fm.slug).has(fm.started_at);

function pendingFlips(ctx, I, cfg, skip) {
  const root = join(I.docs, cfg.runsArchive);
  if (!existsSync(root)) return [];
  const out = [];
  for (const d of readdirSync(root).sort()) {
    const rel = posix.join(cfg.runsArchive, d);
    if (!DATED.test(d) || skip.has(rel) || isLink(join(root, d))) continue;
    const file = join(root, d, "run.md");
    const raw = readPlain(file);
    const md = raw == null ? raw : lf(raw);
    const fm = frontmatterOf(md);
    if (!fm || fm.status !== "sealed" || !fm.slug || !fm.branch) continue;
    const state = readStateSafe(ctx.commonDir, fm.branch);
    const status = statusFor(state);
    if (status === "sealed" || !(state.runs ?? []).includes(fm.slug) || !isThisRun(ctx, fm, state)) continue;
    rewriteStatus(file, md, fm, status);
    out.push({ rel: posix.join(rel, "run.md"), slug: fm.slug, status });
  }
  return out;
}

export function ensureJournal(I, cfg) {
  const dir = posix.dirname(cfg.runsArchive);
  const rel = dir === "." ? "_journal.md" : posix.join(dir, "_journal.md");
  const file = join(I.docs, rel);
  guardPath(I.docs, rel);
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

function commit(I, msg, timeoutMs) {
  const r = runGit(["commit", "-q", "-m", msg], { cwd: I.docs, ...(timeoutMs ? { timeout: timeoutMs } : {}) });
  if (r.code === 0) return;
  if (timeoutMs && r.code === -1) {
    const lockFile = runGit(["rev-parse", "--git-path", "index.lock"], { cwd: I.docs }).stdout;
    if (lockFile) rmSync(resolve(I.docs, lockFile), { force: true });
    throw new StepFailed("archive-commit", `git commit did not finish within ${timeoutMs / 1000} s (a commit hook or a signing prompt waiting for input?)`);
  }
  throw new StepFailed("archive-commit", r.stderr || r.stdout || "git commit failed");
}

export function commitAndPush(ctx, cfg, I, lockRaw, write, message, seams, { commitTimeoutMs = 0 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const paths = write();
    if (!paths.length) return { changed: false, commit: null };
    git("archive-commit", ["add", "-A", "--", ...paths], I.docs);
    const diff = runGit(["diff", "--cached", "--quiet"], { cwd: I.docs });
    if (diff.code === 0) return { changed: false, commit: git("archive-commit", ["rev-parse", "HEAD"], I.docs) };
    if (diff.code !== 1) throw new StepFailed("archive-commit", diff.stderr || "git diff --cached failed");
    commit(I, message(), commitTimeoutMs);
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

const lastErrorFile = (commonDir) => join(commonDir, "sdlc", "runs", ".last-error.json");
export const itemErrorFile = (commonDir, branch, name) => join(commonDir, "sdlc", "runs", stateKey(branch), `.${name}.error.json`);
const itemErrorPath = (it) => join(dirname(it.src), `.${it.name}.error.json`);

function recordItemError(it, error) {
  try {
    writeFileSync(itemErrorPath(it), `${JSON.stringify({ at: new Date().toISOString(), error })}\n`);
  } catch {}
}

function clearItemError(it) {
  rmSync(itemErrorPath(it), { force: true });
}

function recordError(commonDir, error) {
  try {
    mkdirSync(join(commonDir, "sdlc", "runs"), { recursive: true });
    writeFileSync(lastErrorFile(commonDir), `${JSON.stringify({ at: new Date().toISOString(), error })}\n`);
  } catch {}
}

export function readLastError(commonDir) {
  return readJson(lastErrorFile(commonDir));
}

// quick: finish, the Stop hook and the session-recorder run under ~120 s tool limits.
export function archiveRun({ cwd, slug = null, waitSec = ARCHIVE_WAIT_SEC, quick = false, lock: held = null }, seams = {}) {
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
    recordError(ctx.commonDir, why);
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
  const I = integrationOf(ctx, cfg, own?.branch ?? "archive");
  const lock = held ?? acquireLock(ctx.commonDir, { branch: own?.branch ?? "archive", waitSec: quick ? 0 : waitSec });
  if (!lock.ok) return defer(new LockBusy(lock.holder).message);
  try {
    prepareDocsIntegration(I, NON_INTERACTIVE_CLONE, { create: !quick });
    const items = setAsideNonRuns(ctx.commonDir, [...interimItems(ctx.commonDir), ...(own ? [own] : [])], warnings);
    const opts = { commitTimeoutMs: quick ? (seams.commitTimeoutMs ?? UNATTENDED_COMMIT_MS) : 0 };
    const note = (lines) => {
      for (const n of lines) if (!warnings.includes(n)) warnings.push(n);
    };
    const publish = (it) => {
      let placed = null;
      let notes = [];
      const out = commitAndPush(ctx, cfg, I, lock.raw, () => {
        guardPath(I.docs, cfg.runsArchive);
        notes = [];
        placed = placeRun(I, cfg, it, notes);
        const j = ensureJournal(I, cfg);
        return [...placed.files, ...(j ? [j] : [])];
      }, () => `docs(runs): archive ${it.slug}`, seams, opts);
      note(notes);
      if (out.changed) Object.assign(result, { changed: true, pushed: true, commit: out.commit });
      else result.commit ??= out.commit;
      return placed;
    };
    const ownItem = items.find((it) => !it.interim);
    if (ownItem) {
      const p = publish(ownItem);
      writeManifest(ownItem.src, p.hashes, warnings);
      result.path = p.rel;
      result.status = p.status;
    }
    const heldBack = [];
    const block = (it, why) => {
      const msg = `run ${it.name} of ${it.branch} waits in ${it.src}: ${why}`;
      warnings.push(msg);
      heldBack.push(msg);
      recordItemError(it, why);
    };
    for (const it of items.filter((x) => x.interim)) {
      let p;
      try {
        resetDocs(I);
        p = publish(it);
      } catch (e) {
        if (e instanceof StepFailed && e.message === LOCK_LOST) throw e;
        if (!stillHeld(ctx.commonDir, lock.raw)) throw new StepFailed("docs-push", LOCK_LOST);
        safeReset(I, e);
        block(it, e?.message ?? String(e));
        continue;
      }
      if (inode(it.src) !== it.ino) {
        block(it, "it was preserved again during the archive; kept for the next archive");
        continue;
      }
      if (!keepFiles(ctx.commonDir, it, p.kept, warnings)) {
        block(it, "its files could not be saved to runs-kept");
        continue;
      }
      recordInWorktree(it, p.hashes, warnings);
      if (inode(it.src) !== it.ino) {
        block(it, "it was preserved again during the archive");
        continue;
      }
      removeCopy(it.src);
      clearItemError(it);
      result.drained.push({ branch: it.branch, run: it.name, path: p.rel, status: p.status });
    }
    let flips = [];
    let journal = null;
    try {
      resetDocs(I);
      const out = commitAndPush(ctx, cfg, I, lock.raw, () => {
        guardPath(I.docs, cfg.runsArchive);
        flips = pendingFlips(ctx, I, cfg, new Set());
        journal = ensureJournal(I, cfg);
        return [...flips.map((f) => f.rel), ...(journal ? [journal] : [])];
      }, () => {
        const parts = [];
        if (flips.length) parts.push(`mark ${summary(flips.map((f) => `${f.slug} ${f.status}`))}`);
        if (journal) parts.push("add the run journal note");
        return `docs(runs): ${parts.join("; ")}`;
      }, seams, opts);
      if (out.changed) Object.assign(result, { changed: true, pushed: true, commit: out.commit });
    } catch (e) {
      if (e instanceof ArchiveRefused || (e instanceof StepFailed && e.message === LOCK_LOST) || (!ownItem && !result.drained.length && !heldBack.length)) throw e;
      safeReset(I, e);
      const msg = `run status flips and the journal note were not published: ${e?.message ?? e}`;
      warnings.push(msg);
      heldBack.push(msg);
    }
    if (slug !== null && result.path === null) {
      const hit = result.drained.find((d) => d.run === slug);
      if (hit) Object.assign(result, { path: hit.path, status: hit.status });
    }
    if (heldBack.length) recordError(ctx.commonDir, heldBack.join("; "));
    else rmSync(lastErrorFile(ctx.commonDir), { force: true });
    return result;
  } catch (e) {
    safeReset(I, e);
    if (e instanceof ArchiveRefused) {
      recordError(ctx.commonDir, e.message);
      throw e;
    }
    return defer(e?.message ?? String(e));
  } finally {
    if (!held) lock.release();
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
  return archiveRun({ cwd: root, slug: basename(abs), quick: true });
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
    prepareDocsIntegration(I, NON_INTERACTIVE_CLONE);
    let marked = [];
    const write = () => {
      guardPath(I.docs, cfg.runsArchive);
      marked = [];
      const root = join(I.docs, cfg.runsArchive);
      if (!existsSync(root)) return [];
      const paths = [];
      for (const d of readdirSync(root).sort()) {
        if (!DATED.test(d) || isLink(join(root, d))) continue;
        const file = join(root, d, "run.md");
        const raw = readPlain(file);
        const md = raw == null ? raw : lf(raw);
        const fm = frontmatterOf(md);
        if (!fm || !wanted.includes(fm.slug) || fm.status === status) continue;
        if (branch && fm.branch !== branch) continue;
        if (!fm.branch || !isThisRun(ctx, fm, readStateSafe(ctx.commonDir, fm.branch))) continue;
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
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { wait: { type: "string" }, quick: { type: "boolean" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const usage = "usage: archive [<slug>] [--wait <sec>] [--quick]  (no slug: archive only the runs preserved under the git common dir; --quick: never set up the integration checkout or wait for the lock, stash instead)";
  const { positionals, values } = parsed;
  const waitSec = values.wait === undefined ? ARCHIVE_WAIT_SEC : Number(values.wait);
  if (positionals.length > 1 || !Number.isFinite(waitSec) || waitSec < 0) return { code: 2, result: { error: usage }, text: usage };
  const slug = positionals[0] ?? null;
  try {
    const r = archiveRun({ cwd: ctx.cwd, slug, waitSec, quick: Boolean(values.quick) });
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
