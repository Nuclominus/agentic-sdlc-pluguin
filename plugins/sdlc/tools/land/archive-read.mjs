import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { loadDocsRepoConfig } from "./config.mjs";
import { NON_INTERACTIVE, runGit } from "./git.mjs";

const DATED = /^\d{4}-\d{2}-\d{2}-(.+)$/;

function readText(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

// Main checkout by file reads only: a linked worktree's .git file points at <common>/worktrees/<name>.
function mainCheckout(cwd) {
  const dotgit = join(cwd, ".git");
  let st;
  try {
    st = statSync(dotgit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return cwd;
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readText(dotgit) ?? "")?.[1]?.trim();
  if (!gitdir) return null;
  const wtDir = resolve(cwd, gitdir);
  const common = readText(join(wtDir, "commondir"))?.trim();
  if (!common) return null;
  const commonDir = resolve(wtDir, common);
  return basename(commonDir) === ".git" ? dirname(commonDir) : null;
}

function mainRootFor(cwd) {
  const main = mainCheckout(cwd);
  if (!main || !/^docs_repo\s*:/m.test(readText(join(main, ".sdlc", "sdlc.local.yaml")) ?? "")) return null;
  return main;
}

function fmField(md, key) {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(md ?? "");
  const v = fm && new RegExp(`^${key}: (.*)$`, "m").exec(fm[1])?.[1];
  if (!v) return null;
  try {
    return v.startsWith('"') ? JSON.parse(v) : v;
  } catch {
    return null;
  }
}

// One spawn for every blob: <spec> lines in, "<sha> <type> <size>\n<bytes>\n" (or "<spec> missing\n") out.
function catBatch(repo, specs) {
  if (!specs.length) return [];
  const r = spawnSync("git", ["cat-file", "--batch"], { cwd: repo, input: specs.map((x) => `${x}\n`).join(""), maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) return specs.map(() => null);
  const buf = r.stdout;
  const out = [];
  let pos = 0;
  for (let i = 0; i < specs.length; i += 1) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) {
      out.push(null);
      continue;
    }
    const m = /^\S+ (\S+) (\d+)$/.exec(buf.toString("utf8", pos, nl));
    pos = nl + 1;
    if (!m) {
      out.push(null);
      continue;
    }
    const size = Number(m[2]);
    out.push(m[1] === "blob" ? buf.toString("utf8", pos, pos + size) : null);
    pos += size + 1;
  }
  return out;
}

// Read-only view of <remote>/<main_branch> of the main checkout's docs submodule; never throws.
export function listArchivedRuns(cwd, { warn = () => {} } = {}) {
  try {
    const mainRoot = mainRootFor(cwd);
    if (!mainRoot) return [];
    const cfg = loadDocsRepoConfig(mainRoot);
    if (!cfg.enabled) return [];
    const docs = join(mainRoot, cfg.path);
    if (!existsSync(join(docs, ".git"))) return [];
    const ref = `refs/remotes/${cfg.remote}/${cfg.mainBranch}`;
    const f = runGit(["fetch", "-q", cfg.remote, `+refs/heads/${cfg.mainBranch}:${ref}`], { cwd: docs, ...NON_INTERACTIVE });
    if (f.code !== 0) {
      if (runGit(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: docs }).code !== 0) {
        warn(`archived runs unavailable: fetch of ${cfg.remote}/${cfg.mainBranch} failed`);
        return [];
      }
      warn(`stale archive: fetch of ${cfg.remote}/${cfg.mainBranch} failed, using the last fetched copy`);
    }
    const ls = runGit(["ls-tree", "--name-only", ref, `${cfg.runsArchive}/`], { cwd: docs });
    if (ls.code !== 0 || !ls.stdout) return [];
    const dirs = ls.stdout.split("\n").sort((x, y) => x.localeCompare(y, "en", { numeric: true })).filter((p) => DATED.test(posix.basename(p)));
    const blobs = catBatch(docs, dirs.flatMap((p) => [`${ref}:${p}/_telemetry.json`, `${ref}:${p}/run.md`]));
    const out = [];
    for (const [i, p] of dirs.entries()) {
      const name = posix.basename(p);
      const dated = DATED.exec(name);
      let telemetry;
      try {
        telemetry = JSON.parse(blobs[2 * i]);
      } catch {
        continue;
      }
      if (!telemetry || typeof telemetry !== "object" || Array.isArray(telemetry)) continue;
      const md = blobs[2 * i + 1];
      const slug = fmField(md, "slug") ?? telemetry.task_slug ?? dated[1].replace(/\.\d+$/, "");
      out.push({ slug, name, branch: fmField(md, "branch"), telemetry, started_at: telemetry.started_at ?? fmField(md, "started_at") ?? null, dir: p, docs, ref });
    }
    return out;
  } catch {
    return [];
  }
}

function readJsonFile(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// Branches (and their local run starts) of this clone that list the slug, from the land state files.
function localRuns(cwd, slug) {
  const main = mainCheckout(cwd);
  const common = main ? join(main, ".git") : null;
  if (!common) return [];
  let files = [];
  try {
    files = readdirSync(join(common, "sdlc", "land")).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const s = readJsonFile(join(common, "sdlc", "land", f));
    if (!s || typeof s.branch !== "string" || !Array.isArray(s.runs) || !s.runs.includes(slug)) continue;
    const ids = new Set();
    const store = join(common, "sdlc", "runs", encodeURIComponent(s.branch));
    let names = [];
    try {
      names = readdirSync(store);
    } catch {}
    const dirs = names.filter((n) => n === slug || n.startsWith(`${slug}.`)).map((n) => join(store, n));
    if (typeof s.worktree === "string") dirs.push(join(s.worktree, "docs", "plans", slug));
    for (const d of dirs) {
      const t = readJsonFile(join(d, "_telemetry.json"));
      if (typeof t?.started_at === "string") ids.add(t.started_at);
    }
    out.push({ branch: s.branch, ids });
  }
  return out;
}

// Same slug, several archived runs: prefer this clone's branch (and its run start), else the latest.
export function pickArchivedRun(entries, slug, cwd) {
  const hits = entries.filter((e) => e.slug === slug);
  if (!hits.length) return null;
  const mine = localRuns(cwd, slug);
  const exact = hits.filter((e) => mine.some((m) => m.branch === e.branch && m.ids.has(e.started_at)));
  const byBranch = hits.filter((e) => mine.some((m) => m.branch === e.branch));
  const chosen = exact.at(-1) ?? byBranch.at(-1);
  if (chosen) return { entry: chosen, note: null };
  const e = hits.at(-1);
  const date = DATED.exec(e.name)?.[0]?.slice(0, 10) ?? "unknown date";
  const note = hits.length > 1
    ? `${hits.length} archived runs named ${slug} and none from this clone's branches; using the latest, ${e.name} (branch ${e.branch ?? "unknown"}, ${date})`
    : null;
  return { entry: e, note };
}

export function materializeArchivedRun(entry, destDir) {
  const base = resolve(destDir);
  const inside = (p) => resolve(p).startsWith(base + sep);
  const ls = runGit(["ls-tree", "--name-only", entry.ref, `${entry.dir}/`], { cwd: entry.docs });
  const paths = ls.stdout.split("\n").filter((p) => p && /^(_telemetry\.json|\d\d-.*\.md|run\.md)$/.test(posix.basename(p)));
  const blobs = catBatch(entry.docs, paths.map((p) => `${entry.ref}:${p}`));
  for (const [i, p] of paths.entries()) {
    const file = join(destDir, posix.basename(p));
    if (blobs[i] !== null && inside(file)) writeFileSync(file, blobs[i], { flag: "wx" });
  }
}
