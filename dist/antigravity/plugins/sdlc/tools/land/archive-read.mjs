import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { loadDocsRepoConfig } from "./config.mjs";
import { projectContext, runGit } from "./git.mjs";

const DATED = /^\d{4}-\d{2}-\d{2}-(.+)$/;

function mainRootFor(cwd) {
  const own = join(cwd, ".sdlc", "sdlc.local.yaml");
  if (existsSync(own)) {
    try {
      if (!/docs_repo/.test(readFileSync(own, "utf8"))) return null;
    } catch {
      return null;
    }
    return projectContext(cwd).mainRoot || null;
  }
  return existsSync(join(cwd, ".git", "HEAD")) ? null : projectContext(cwd).mainRoot || null;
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
    const f = runGit(["fetch", "-q", cfg.remote, `+refs/heads/${cfg.mainBranch}:${ref}`], { cwd: docs });
    if (f.code !== 0) {
      warn(`archived runs unavailable: fetch of ${cfg.remote}/${cfg.mainBranch} failed`);
      return [];
    }
    const ls = runGit(["ls-tree", "--name-only", ref, `${cfg.runsArchive}/`], { cwd: docs });
    if (ls.code !== 0 || !ls.stdout) return [];
    const show = (path) => {
      const r = runGit(["show", `${ref}:${path}`], { cwd: docs });
      return r.code === 0 ? r.stdout : null;
    };
    const bySlug = new Map();
    for (const p of ls.stdout.split("\n").sort()) {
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
      bySlug.set(slug, { slug, name, telemetry, dir: p, docs, ref });
    }
    return [...bySlug.values()];
  } catch {
    return [];
  }
}

export function materializeArchivedRun(entry, destDir) {
  const ls = runGit(["ls-tree", "--name-only", entry.ref, `${entry.dir}/`], { cwd: entry.docs });
  for (const p of ls.stdout.split("\n").filter(Boolean)) {
    const name = posix.basename(p);
    if (!/^(_telemetry\.json|\d\d-.*\.md|run\.md)$/.test(name)) continue;
    const r = runGit(["show", `${entry.ref}:${p}`], { cwd: entry.docs });
    if (r.code === 0) writeFileSync(join(destDir, name), r.stdout + "\n");
  }
}
