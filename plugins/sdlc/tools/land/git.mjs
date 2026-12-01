import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const BATCH = " -o BatchMode=yes";

// The user's own ssh command (multi-identity setups) is kept and only made non-interactive.
// plink rejects OpenSSH's -o, so a plink-style command is left exactly as the user set it.
function plinkStyle(cmd, cwd, env) {
  const exe = String(cmd).trim().split(/\s+/)[0].split(/[\\/]/).pop().replace(/\.exe$/i, "");
  if (/^(tortoise)?plink$/i.test(exe)) return true;
  return /^(tortoise)?plink$/i.test(env.GIT_SSH_VARIANT || runGit(["config", "--get", "ssh.variant"], { cwd }).stdout);
}

export function unattendedEnv(cwd, env = process.env) {
  const out = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" };
  if (env.GIT_SSH_COMMAND) {
    return { ...out, GIT_SSH_COMMAND: plinkStyle(env.GIT_SSH_COMMAND, cwd, env) ? env.GIT_SSH_COMMAND : `${env.GIT_SSH_COMMAND}${BATCH}` };
  }
  const own = runGit(["config", "--get", "core.sshCommand"], { cwd });
  if (own.code === 0 && own.stdout) return plinkStyle(own.stdout, cwd, env) ? out : { ...out, GIT_SSH_COMMAND: `${own.stdout}${BATCH}` };
  if (env.GIT_SSH) return out;
  return { ...out, GIT_SSH_COMMAND: `ssh${BATCH}` };
}

export const NON_INTERACTIVE = { unattended: true, timeout: 20000 };
// A kill mid-clone leaves a half-initialised submodule, so clone-like calls get a long leash.
export const NON_INTERACTIVE_CLONE = { unattended: true, timeout: 300000 };

export function runGit(args, { cwd, env, timeout, unattended = false } = {}) {
  const extra = unattended ? { ...unattendedEnv(cwd), ...(env ?? {}) } : env;
  const r = spawnSync("git", args, { cwd, env: extra ? { ...process.env, ...extra } : process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(timeout ? { timeout, killSignal: "SIGKILL" } : {}) });
  if (r.error) return { code: -1, stdout: "", stderr: String(r.error.message) };
  return { code: r.status ?? -1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

function mainRootOf(top) {
  const wl = runGit(["worktree", "list", "--porcelain"], { cwd: top });
  const first = wl.code === 0 ? wl.stdout.split("\n").find((l) => l.startsWith("worktree ")) : null;
  return first ? first.slice("worktree ".length) : "";
}

const hasSdlc = (top) => existsSync(join(top, ".sdlc")) || (() => {
  const main = mainRootOf(top);
  return main !== "" && existsSync(join(main, ".sdlc"));
})();

function findProjectTop(cwd) {
  const own = runGit(["rev-parse", "--show-toplevel"], { cwd });
  if (own.code !== 0) return "";
  let top = own.stdout;
  for (;;) {
    if (hasSdlc(top)) return top;
    const up = runGit(["rev-parse", "--show-superproject-working-tree"], { cwd: top });
    if (up.code !== 0 || !up.stdout) return own.stdout;
    top = up.stdout;
  }
}

export function projectContext(cwd) {
  const empty = { worktreeRoot: "", mainRoot: "", commonDir: "" };
  const worktreeRoot = findProjectTop(cwd);
  if (!worktreeRoot) return empty;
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
