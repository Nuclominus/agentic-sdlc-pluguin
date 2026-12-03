import { mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const fixtureEnv = (fx, date) => ({
  ...process.env,
  HOME: join(fx.root, "home"),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
});

function gitAt(fx, cwd, date, ...args) {
  const r = spawnSync("git", args, { cwd, env: fixtureEnv(fx, date), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${r.stderr || r.error}`);
  return r.stdout.trim();
}

const JOURNAL = [
  "# SDLC Run Journal", "",
  "One entry per pipeline run — newest first.", "",
  "## 2026-10-05 · add-billing",
  "Added billing: repository and paywall screen.",
  "⏱ 3m 07s · $0.20 · 2 phases", "",
  "---", "",
  "## 2026-09-12 · fix-crash",
  "Fixed the crash on launch.",
  "⏱ — · $— · — phases", "",
  "---", "",
].join("\n");

function writeRun(dir, { telemetry = null, files = {} } = {}) {
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  writeFileSync(join(dir, ".checkpoint", "_sealed"), "{}\n");
  if (telemetry) writeFileSync(join(dir, "_telemetry.json"), `${JSON.stringify(telemetry, null, 2)}\n`);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}

// Commits run dirs onto the docs remote's main branch with a fixed commit date.
export function publishLegacyRuns(fx, runs, date = "2026-09-12T08:00:00Z") {
  const seed = join(fx.root, "seed-docs");
  gitAt(fx, seed, null, "pull", "-q", "origin", "main");
  for (const [rel, spec] of Object.entries(runs)) {
    if (typeof spec === "string") {
      mkdirSync(join(seed, rel, ".."), { recursive: true });
      writeFileSync(join(seed, rel), spec);
    } else if (typeof spec?.symlink === "string") {
      mkdirSync(join(seed, rel, ".."), { recursive: true });
      symlinkSync(spec.symlink, join(seed, rel));
    } else {
      mkdirSync(join(seed, rel), { recursive: true });
      writeRun(join(seed, rel), spec);
    }
  }
  gitAt(fx, seed, date, "add", "-A");
  gitAt(fx, seed, date, "commit", "-q", "-m", "docs: legacy runs");
  gitAt(fx, seed, null, "push", "-q", "origin", "HEAD:main");
  return gitAt(fx, seed, null, "rev-parse", "HEAD");
}

export const LEGACY_RUNS = (src = "pipeline") => ({
  [`${src}/add-billing`]: {
    telemetry: {
      task_slug: "add-billing", workflow: "feature", stack: "generic", started_at: "2026-10-05T09:00:00Z",
      wall_clock_seconds: 187, total_cost_usd: 0.2, phases: [{ phase: "a" }, { phase: "b" }],
    },
    files: { "01-analysis.md": "facts of add-billing\n", "report.html": "<html>report</html>\n", "assets/flow.txt": "flow\n" },
  },
  [`${src}/fix-crash`]: { files: { "01-analysis.md": "facts of fix-crash\n", "02-dev.md": "dev of fix-crash\n" } },
  [`${src}/_journal.md`]: JOURNAL,
});

// The legacy layout: runs live in the docs repo, the code repo commits docs/plans -> ../<docs>/<src>,
// and older worktrees symlink the docs submodule to the main checkout's copy.
export function seedLegacyLayout(fx, docsPath, { src = "pipeline", symlink = true, worktrees = true, linkTarget = null } = {}) {
  const docsTip = publishLegacyRuns(fx, LEGACY_RUNS(src));
  const mainDocs = join(fx.clone, docsPath);
  gitAt(fx, mainDocs, null, "fetch", "-q", "origin");
  gitAt(fx, mainDocs, null, "checkout", "-q", "origin/main");
  gitAt(fx, fx.clone, null, "add", docsPath);
  if (symlink) {
    mkdirSync(join(fx.clone, "docs"), { recursive: true });
    symlinkSync(linkTarget ?? `../${docsPath}/${src}`, join(fx.clone, "docs", "plans"));
    gitAt(fx, fx.clone, null, "add", "docs/plans");
  }
  gitAt(fx, fx.clone, null, "commit", "-q", "-m", "legacy: run plans in the docs repo");
  gitAt(fx, fx.clone, null, "push", "-q", "origin", "HEAD:main");
  const out = { docsTip, mainDocs, src, wtLegacy: null, wtDirty: null };
  if (!worktrees) return out;
  for (const [key, name] of [["wtLegacy", "legacy"], ["wtDirty", "dirty"]]) {
    const wt = join(fx.clone, ".worktrees", `feat-${name}`);
    gitAt(fx, fx.clone, null, "worktree", "add", "-q", "-b", `feat/${name}`, wt);
    rmSync(join(wt, docsPath), { recursive: true, force: true });
    symlinkSync(mainDocs, join(wt, docsPath));
    out[key] = wt;
  }
  writeFileSync(join(out.wtDirty, "app.txt"), "uncommitted change\n");
  return out;
}
