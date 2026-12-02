import { mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

// Writes a sealed run into a task worktree so `land archive` can publish it to docs main.
export function writeSealedRun(wt, slug, { cost = 0.2, started = "2026-11-30T10:00:00Z" } = {}) {
  const dir = join(wt, "docs", "plans", slug);
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  writeFileSync(join(dir, ".checkpoint", "_sealed"), "{}\n");
  writeFileSync(join(dir, "_telemetry.json"), `${JSON.stringify({
    task_slug: slug, workflow: "feature", stack: "generic", started_at: started,
    wall_clock_seconds: 187, total_cost_usd: cost, phases: [{ phase: "a" }],
  }, null, 2)}\n`);
  writeFileSync(join(dir, "01-analysis.md"), `facts of ${slug}\n`);
  return dir;
}

// Puts a fake `git` first on PATH that logs "<prompt>|<ssh>|<argv>" per call, then runs the real one.
export function spyGit(root) {
  const dir = join(root, "spy-bin");
  const log = join(root, "git-spy.log");
  mkdirSync(dir, { recursive: true });
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = join(dir, "git");
  writeFileSync(bin, `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT|$GIT_SSH_COMMAND|$*" >> "${log}"\nexec "${real}" "$@"\n`);
  chmodSync(bin, 0o755);
  const saved = process.env.PATH;
  writeFileSync(log, "");
  process.env.PATH = `${dir}:${saved}`;
  return {
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    restore: () => { process.env.PATH = saved; },
  };
}

// Commits dated run dirs straight onto the docs remote's main branch.
export function publishArchiveDirs(fx, dirs, archive = "sdlc/runs") {
  const work = join(fx.root, "docs-publisher");
  execFileSync("git", ["clone", "-q", fx.docsRemote, work]);
  for (const [name, { slug, started, branch, cost = 1 }] of Object.entries(dirs)) {
    const d = join(work, archive, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "_telemetry.json"), JSON.stringify({ task_slug: slug, started_at: started, total_cost_usd: cost, phases: [{ phase: "a" }] }));
    writeFileSync(join(d, "run.md"), `---\nslug: ${JSON.stringify(slug)}\n${branch ? `branch: ${JSON.stringify(branch)}\n` : ""}status: landed\n---\n`);
  }
  fx.git(work, "add", "-A");
  fx.git(work, "commit", "-q", "-m", "runs");
  fx.git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
}
