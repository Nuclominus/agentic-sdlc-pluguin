import { existsSync, readFileSync } from "node:fs";
import { join, posix, isAbsolute } from "node:path";
import { parseYaml } from "../resolve/yaml.mjs";
import { runGit } from "./git.mjs";

const norm = (p) => posix.normalize(String(p).trim().replaceAll("\\", "/")).replace(/^(\.\/)+/, "").replace(/\/+$/, "");

export function overlapsPlans(p) {
  const n = norm(p);
  return n === "" || n === "." || n === "docs" || n === "docs/plans" || n.startsWith("docs/plans/");
}

function submoduleNameFor(repoRoot, path) {
  const r = runGit(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: repoRoot });
  if (r.code !== 0) return null;
  for (const line of r.stdout.split("\n")) {
    const m = /^submodule\.(.+)\.path\s+(.*)$/.exec(line.trim());
    if (m && norm(m[2]) === path) return m[1];
  }
  return null;
}

export const DEFAULT_MAX_FILE_MB = 10;

export const LANDING_MODES = Object.freeze(["local", "pr", "pr-docs-first"]);
export const PR_MODES = Object.freeze(["pr", "pr-docs-first"]);
export const MERGE_METHODS = Object.freeze(["merge", "squash", "rebase"]);

function landingOf(raw, warnings) {
  const local = { mode: "local", mergeMethod: "merge" };
  if (raw == null) return local;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("landing in .sdlc/sdlc.local.yaml must be a mapping; using mode local");
    return local;
  }
  const mode = raw.mode ?? "local";
  if (!LANDING_MODES.includes(mode)) {
    warnings.push(`landing.mode '${mode}' must be one of ${LANDING_MODES.join(", ")}; using local`);
    return local;
  }
  const mergeMethod = raw.merge_method ?? "merge";
  if (!MERGE_METHODS.includes(mergeMethod)) {
    warnings.push(`landing.merge_method '${mergeMethod}' must be one of ${MERGE_METHODS.join(", ")}; using merge`);
    return { mode, mergeMethod: "merge" };
  }
  return { mode, mergeMethod };
}

const DOCS_REPO_KEYS = Object.freeze(["path", "main_branch", "remote"]);
const TOP_LEVEL_KEYS = Object.freeze(["landing", "worktrees_dir", "base_branch", "runs_archive", "runs_archive_max_file_mb"]);

function misplacedKeyWarnings(d) {
  return Object.keys(d).filter((k) => !DOCS_REPO_KEYS.includes(k)).map((k) => TOP_LEVEL_KEYS.includes(k)
    ? `docs_repo.${k} is ignored: ${k} is a top-level key of .sdlc/sdlc.local.yaml, a sibling of docs_repo — move it out of docs_repo`
    : `docs_repo.${k} is not a docs_repo key (known: ${DOCS_REPO_KEYS.join(", ")}); ignored`);
}

const landingInEffect = (mode) =>
  `; landing mode in effect: ${mode}${mode === "local" ? " (land merges and pushes straight to the base branches, with no pull requests)" : ""}`;

const dashSegment = (p) => p.split("/").some((seg) => seg.startsWith("-"));

const REF_SAFE = /^(?!-)[A-Za-z0-9._/-]+$/;
const refSafe = (v) => typeof v === "string" && REF_SAFE.test(v) && !v.includes("..") && !v.endsWith("/") && !v.endsWith(".lock");

export function loadDocsRepoConfig(repoRoot) {
  const warnings = [];
  const off = () => ({ enabled: false, warnings });
  const file = join(repoRoot, ".sdlc", "sdlc.local.yaml");
  if (!existsSync(file)) return off();
  let doc;
  try {
    doc = parseYaml(readFileSync(file, "utf8"));
  } catch (e) {
    warnings.push(`.sdlc/sdlc.local.yaml could not be parsed (${e.message}) — docs_repo disabled`);
    return off();
  }
  if (!doc || typeof doc !== "object" || !("docs_repo" in doc) || doc.docs_repo == null) return off();
  const d = doc.docs_repo;
  if (typeof d !== "object" || Array.isArray(d)) {
    warnings.push("docs_repo in .sdlc/sdlc.local.yaml must be a mapping — docs_repo disabled");
    return off();
  }
  warnings.push(...misplacedKeyWarnings(d));
  const nestedLanding = warnings.findIndex((w) => w.startsWith("docs_repo.landing is ignored"));
  if (typeof d.path !== "string" || !d.path.trim()) {
    warnings.push("docs_repo.path is missing — docs_repo disabled");
    return off();
  }
  const path = norm(d.path);
  if (overlapsPlans(path)) {
    warnings.push(`docs_repo.path '${d.path}' overlaps docs/plans, which is a git-ignored directory in the task worktree and must not sit inside the submodule — docs_repo disabled`);
    return off();
  }
  if (dashSegment(path)) {
    warnings.push(`docs_repo.path '${path}' must not have a path segment starting with '-' — docs_repo disabled`);
    return off();
  }
  const worktreesDir = norm(doc.worktrees_dir ?? ".worktrees");
  if (typeof (doc.worktrees_dir ?? ".worktrees") !== "string" || isAbsolute(worktreesDir) || worktreesDir === "" ||
      worktreesDir === "." || worktreesDir === ".." || worktreesDir.startsWith("../")) {
    warnings.push(`worktrees_dir '${doc.worktrees_dir}' must be a relative path inside the repository — docs_repo disabled`);
    return off();
  }
  if (dashSegment(worktreesDir)) {
    warnings.push(`worktrees_dir '${worktreesDir}' must not have a path segment starting with '-' — docs_repo disabled`);
    return off();
  }
  const rawArchive = doc.runs_archive ?? "sdlc/runs";
  const runsArchive = typeof rawArchive === "string" ? norm(rawArchive) : "";
  if (typeof rawArchive !== "string" || isAbsolute(runsArchive) || runsArchive === "" || runsArchive === "." ||
      rawArchive.split(/[\\/]/).includes("..") || !refSafe(runsArchive) || dashSegment(runsArchive)) {
    warnings.push(`runs_archive '${rawArchive}' must be a relative, ref-safe path inside the docs repo — docs_repo disabled`);
    return off();
  }
  const rawMax = doc.runs_archive_max_file_mb ?? DEFAULT_MAX_FILE_MB;
  let runsArchiveMaxFileMb = rawMax;
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax < 0) {
    warnings.push(`runs_archive_max_file_mb '${JSON.stringify(rawMax)}' must be a number of MiB >= 0 (0: no limit); using ${DEFAULT_MAX_FILE_MB}`);
    runsArchiveMaxFileMb = DEFAULT_MAX_FILE_MB;
  }
  const submoduleName = submoduleNameFor(repoRoot, path);
  if (!submoduleName) {
    warnings.push(`docs_repo.path '${path}' is not a submodule path in .gitmodules — docs_repo disabled`);
    return off();
  }
  const mainBranch = "main_branch" in d ? d.main_branch : "main";
  const remote = "remote" in d ? d.remote : "origin";
  for (const [key, v] of [["docs_repo.main_branch", mainBranch], ["docs_repo.remote", remote]]) {
    if (!refSafe(v)) {
      warnings.push(`${key} must be a non-empty ref-safe string without a leading '-' — docs_repo disabled`);
      return off();
    }
  }
  let baseBranch = doc.base_branch;
  if (baseBranch === undefined || baseBranch === null) {
    const r = runGit(["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], { cwd: repoRoot });
    const derived = r.code === 0 && r.stdout.startsWith(`${remote}/`) ? r.stdout.slice(remote.length + 1) : null;
    if (derived !== null && refSafe(derived)) baseBranch = derived;
    else {
      baseBranch = "main";
      warnings.push(`could not derive a usable base branch from refs/remotes/${remote}/HEAD; defaulted to main — set base_branch in .sdlc/sdlc.local.yaml`);
    }
  } else if (!refSafe(baseBranch)) {
    warnings.push("base_branch must be a non-empty ref-safe string without a leading '-' — docs_repo disabled");
    return off();
  }
  const landing = landingOf(doc.landing, warnings);
  if (nestedLanding >= 0) warnings[nestedLanding] += landingInEffect(landing.mode);
  return { enabled: true, path, mainBranch, remote, worktreesDir, baseBranch, submoduleName, runsArchive, runsArchiveMaxFileMb, landing, warnings };
}
