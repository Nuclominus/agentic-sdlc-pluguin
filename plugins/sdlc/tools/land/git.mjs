import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

export function runGit(args, { cwd, env } = {}) {
  const r = spawnSync("git", args, { cwd, env: env ? { ...process.env, ...env } : process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { code: -1, stdout: "", stderr: String(r.error.message) };
  return { code: r.status ?? -1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

function climbToSuperproject(cwd) {
  let dir = cwd;
  for (;;) {
    const r = runGit(["rev-parse", "--show-superproject-working-tree"], { cwd: dir });
    if (r.code !== 0 || !r.stdout) return dir;
    dir = r.stdout;
  }
}

export function projectContext(cwd) {
  const empty = { worktreeRoot: "", mainRoot: "", commonDir: "" };
  const top = runGit(["rev-parse", "--show-toplevel"], { cwd: climbToSuperproject(cwd) });
  if (top.code !== 0) return empty;
  const worktreeRoot = top.stdout;
  const cd = runGit(["rev-parse", "--git-common-dir"], { cwd: worktreeRoot });
  const wl = runGit(["worktree", "list", "--porcelain"], { cwd: worktreeRoot });
  if (cd.code !== 0 || wl.code !== 0) return empty;
  const first = wl.stdout.split("\n").find((l) => l.startsWith("worktree "));
  return {
    worktreeRoot,
    mainRoot: first ? first.slice("worktree ".length) : "",
    commonDir: isAbsolute(cd.stdout) ? cd.stdout : resolve(worktreeRoot, cd.stdout),
  };
}

export const gitCommonDir = (cwd) => projectContext(cwd).commonDir;

export const mainWorktreeRoot = (cwd) => projectContext(cwd).mainRoot;

export function isIgnored(repoRoot, relPath) {
  return runGit(["check-ignore", "-q", relPath], { cwd: repoRoot }).code === 0;
}

export function isDirIgnored(repoRoot, relDir) {
  const d = relDir.replace(/\/+$/, "");
  return [`${d}/`, `${d}/x`].some((p) => isIgnored(repoRoot, p));
}

export function gitVersion() {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(runGit(["--version"], {}).stdout);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0];
}
