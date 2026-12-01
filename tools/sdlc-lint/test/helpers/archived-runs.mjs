import { mkdirSync, writeFileSync } from "node:fs";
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
