import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

export function runGit(args, { cwd, env } = {}) {
  const r = spawnSync("git", args, { cwd, env: env ? { ...process.env, ...env } : process.env, encoding: "utf8" });
  if (r.error) return { code: -1, stdout: "", stderr: String(r.error.message) };
  return { code: r.status ?? -1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

export function gitCommonDir(cwd) {
  const r = runGit(["rev-parse", "--git-common-dir"], { cwd });
  if (r.code !== 0) return "";
  return isAbsolute(r.stdout) ? r.stdout : resolve(cwd, r.stdout);
}

export function mainWorktreeRoot(cwd) {
  const r = runGit(["worktree", "list", "--porcelain"], { cwd });
  if (r.code !== 0) return "";
  const first = r.stdout.split("\n").find((l) => l.startsWith("worktree "));
  return first ? first.slice("worktree ".length) : "";
}

export function isIgnored(repoRoot, relPath) {
  return runGit(["check-ignore", "-q", relPath], { cwd: repoRoot }).code === 0;
}

export function gitVersion() {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(runGit(["--version"], {}).stdout);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0];
}
