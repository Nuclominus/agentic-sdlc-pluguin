import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

function fmSlug(md) {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(md ?? "");
  const v = fm && /^slug: (.*)$/m.exec(fm[1])?.[1];
  if (!v) return null;
  try {
    return v.startsWith('"') ? JSON.parse(v) : v;
  } catch {
    return null;
  }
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
    const show = (path) => {
      const r = runGit(["show", `${ref}:${path}`], { cwd: docs });
      return r.code === 0 ? r.stdout : null;
    };
    const out = [];
    for (const p of ls.stdout.split("\n").sort((x, y) => x.localeCompare(y, "en", { numeric: true }))) {
      const name = posix.basename(p);
      const dated = DATED.exec(name);
      if (!dated) continue;
      let telemetry;
      try {
        telemetry = JSON.parse(show(`${p}/_telemetry.json`));
      } catch {
        continue;
      }
      if (!telemetry || typeof telemetry !== "object" || Array.isArray(telemetry)) continue;
      const slug = fmSlug(show(`${p}/run.md`)) ?? telemetry.task_slug ?? dated[1].replace(/\.\d+$/, "");
      out.push({ slug, name, telemetry, started_at: telemetry.started_at ?? null, dir: p, docs, ref });
    }
    return out;
  } catch {
    return [];
  }
}

export function materializeArchivedRun(entry, destDir) {
  const base = resolve(destDir);
  const inside = (p) => resolve(p).startsWith(base + sep);
  const ls = runGit(["ls-tree", "--name-only", entry.ref, `${entry.dir}/`], { cwd: entry.docs });
  for (const p of ls.stdout.split("\n").filter(Boolean)) {
    const name = posix.basename(p);
    if (!/^(_telemetry\.json|\d\d-.*\.md|run\.md)$/.test(name)) continue;
    const r = runGit(["show", `${entry.ref}:${p}`], { cwd: entry.docs });
    if (r.code === 0 && inside(join(destDir, name))) writeFileSync(join(destDir, name), r.stdout + "\n");
  }
}
