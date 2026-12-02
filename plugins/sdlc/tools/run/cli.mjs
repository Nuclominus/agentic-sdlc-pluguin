#!/usr/bin/env node
// Dependency-free entry for sealing a finished run and judging policy loops (ADR-0045), shipped inside the sdlc plugin.
// One command, invoked by pipeline-orchestrator Step 5b:
//   node ${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs finish <slug-or-dir> [--no-report] [--json]
// It replaces three separate invocations (the Step 5 `date` arithmetic, `usage/cli.mjs
// enrich`, `report/cli.mjs report`) with one, because H1 measured that compliance tracks
// the number of things an instruction asks for. Paths resolve against the CONSUMER's
// project cwd; only the script itself is loaded from the plugin root.
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { finishRun } from "./finish.mjs";
import { sealStale } from "./seal.mjs";
import { resumePreflight } from "./reentry.mjs";
import { recordRound, recordAnswer, prepareDelta } from "./loop.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const jsonOut = args.includes("--json");
const root = process.cwd();

function opt(name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
}
function usage() {
  console.error("usage: finish <slug-or-dir> [--no-report] [--registry <models.json>] [--projects-root <dir>] [--json]");
  console.error("       seal-stale [--max-age-hours <n>] [--plans-root <dir>] [--registry <models.json>] [--no-report] [--json]");
  console.error("       resume-check <slug-or-dir> --branch <name> [--max-age-hours <n>] [--json]");
  console.error("       loop <slug-or-dir> --phase <name> [--kind review|test|security|qa] [--max-rounds <n>] [--aspects <n>] [--pass <label>] --summary <count lines> [--blocked] [--json]");
  console.error("       loop <slug-or-dir> --phase <name> --answer <choice> [--pass <label>] [--note <text>] [--json]");
  console.error("       delta <slug-or-dir> --phase <name> --report <path> [--pass <label> | --from <phase>] [--json]");
  return 2;
}
function round2(n) { return Math.round(n * 100) / 100; }
const money = (n) => (n == null ? "$—" : `$${n.toFixed(2)}`);

let code = 0;
function runDirOf(target) {
  const direct = resolve(root, target);
  return existsSync(join(direct, ".checkpoint")) ? direct : join(root, "docs", "plans", target);
}

if (!["finish", "seal-stale", "resume-check", "loop", "delta"].includes(cmd)) {
  code = usage();
} else if (cmd === "loop" || cmd === "delta") {
  const target = args[1] && !args[1].startsWith("--") ? args[1] : null;
  const phase = opt("--phase");
  const summary = opt("--summary");
  const answer = opt("--answer");
  const report = opt("--report");
  const shapeOk = cmd === "delta" ? report : (summary != null) !== (answer != null);
  if (!target || !phase || !shapeOk) {
    code = usage();
  } else {
    const checkpointDir = join(runDirOf(target), ".checkpoint");
    const env = process.env.SDLC_NONINTERACTIVE;
    try {
      let r;
      const pass = opt("--pass");
      if (cmd === "delta") r = prepareDelta({ checkpointDir, phase, report: resolve(root, report), pass, from: opt("--from"), cwd: root });
      else if (answer != null) r = recordAnswer({ checkpointDir, phase, pass, answer, note: opt("--note") });
      else r = recordRound({ checkpointDir, phase, kind: opt("--kind") || phase, pass, summary, headless: env === "true" || env === "1", blocked: args.includes("--blocked"), maxRounds: opt("--max-rounds") == null ? null : Number(opt("--max-rounds")), aspects: opt("--aspects") == null ? 1 : Number(opt("--aspects")), cwd: root });
      if (jsonOut) {
        console.log(JSON.stringify({ command: cmd, ok: true, ...r }));
      } else if (cmd === "delta") {
        console.log(`delta: ${phase}${r.pass ? ` pass ${r.pass}` : ""} round ${r.round}  previous_findings=${r.previous_findings ?? "—"}  fix_diff=${r.fix_diff ?? "—"}`);
      } else if (answer != null) {
        console.log(`loop: ${phase} round ${r.round} answered ${r.answer}`);
      } else {
        console.log(`loop: ${phase}${r.pass ? ` pass ${r.pass}` : ""} round ${r.round}/${r.max_rounds}  blocking=${r.blocking ?? "?"}  decision=${r.decision}` +
          (r.action ? `  action=${r.action}` : "") + `  (${r.reason})`);
      }
      for (const w of r.warnings ?? []) console.error(w);
    } catch (e) {
      if (jsonOut) console.log(JSON.stringify({ command: cmd, ok: false, error: e.message }));
      else console.error(`✗ ${cmd}: ${e.message}`);
      code = 2;
    }
  }
} else if (cmd === "resume-check") {
  // Advisory query, not a gate itself — same split as `resolve/cli.mjs plan` only reporting:
  // SKILL.md's Resume-mode prose is what HALTs on branchOk===false or asks on stale===true.
  const target = args[1] && !args[1].startsWith("--") ? args[1] : null;
  if (!target) {
    code = usage();
  } else {
    const direct = resolve(root, target);
    const dir = existsSync(join(direct, ".checkpoint")) ? direct : join(root, "docs", "plans", target);
    const checkpointDir = join(dir, ".checkpoint");
    const runPath = join(checkpointDir, "_run.json");
    const branch = opt("--branch") || "";
    const hours = Number(opt("--max-age-hours"));
    const r = resumePreflight({
      runPath, checkpointDir, currentBranch: branch,
      maxAgeMs: Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : undefined,
    });
    if (jsonOut) {
      console.log(JSON.stringify({ command: "resume-check", ok: true, ...r }));
    } else {
      console.log(`resume-check: branchOk=${r.branchOk} runBranch=${r.runBranch ?? "—"} currentBranch=${r.currentBranch}`);
      console.log(`  stale=${r.stale}${r.ageHours != null ? ` (age ${r.ageHours}h)` : " (no checkpoints yet)"}`);
    }
  }
} else if (cmd === "seal-stale") {
  // The deterministic tail's net (H6). Invoked by hooks/seal-run.sh on `Stop`, and by
  // hand when a run was left unsealed. Sealing is idempotent through .checkpoint/_sealed,
  // so running this twice is a no-op rather than a second, inflated clock.
  const hours = Number(opt("--max-age-hours"));
  const plansRoot = opt("--plans-root") || join(root, "docs", "plans");
  const r = sealStale(plansRoot, {
    maxAgeMs: Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : undefined,
    registryPath: opt("--registry") || undefined,
    noReport: args.includes("--no-report"),
  });
  if (jsonOut) {
    console.log(JSON.stringify({ command: "seal-stale", ok: true, plans_root: plansRoot, ...r }));
  } else if (r.sealed.length === 0) {
    console.log(`seal-stale: nothing to seal (${r.skipped.length} skipped)`);
  } else {
    for (const s of r.sealed) {
      console.log(`seal-stale: ${s.run}` +
        `  (${s.wall_clock_seconds == null ? "—" : `${s.wall_clock_seconds}s`}, ` +
        `${s.total_cost_usd == null ? "$—" : `$${s.total_cost_usd.toFixed(2)}`})`);
    }
  }
  // Warnings to stderr on both paths: under --json they also ride inside the JSON, so a
  // headless consumer parses stdout while a human reads the log. Same split as `finish`.
  for (const s of r.sealed) for (const w of s.warnings) console.error(w);
  for (const f of r.failed) console.error(`WARN: could not seal ${f.run} — ${f.error}`);
} else {
  const target = args[1] && !args[1].startsWith("--") ? args[1] : null;
  if (!target) {
    code = usage();
  } else {
    const direct = resolve(root, target);
    const dir = existsSync(join(direct, "_telemetry.json")) ? direct : join(root, "docs", "plans", target);
    try {
      const r = finishRun(dir, {
        noReport: args.includes("--no-report"),
        registryPath: opt("--registry") || undefined,
        projectsRoot: opt("--projects-root") || undefined,
      });
      if (jsonOut) {
        console.log(JSON.stringify({ command: "finish", ok: true, run_dir: r.runDir,
          clock: r.clock, enrich: r.enrich, report: r.report, archive: r.archive, warnings: r.warnings }));
      } else {
        console.log(`finish: ${r.runDir}`);
        const c = r.clock;
        console.log(`  clock:   ${c.started_at ?? "—"} → ${c.completed_at ?? "—"}` +
          `  (${c.wall_clock_seconds == null ? "—" : `${c.wall_clock_seconds}s`}, ` +
          `${c.anchored ? "anchored" : "no anchor"})`);
        if (r.enrich.ok && !r.enrich.skipped_all) {
          const phases = (r.enrich.total_cost_usd ?? 0) - (r.enrich.overhead_cost_usd ?? 0);
          console.log(`  cost:    ${money(r.enrich.total_cost_usd)}  (phases ${money(round2(phases))}` +
            ` + overhead ${money(r.enrich.overhead_cost_usd)})   basis: transcript`);
          if (r.enrich.cap_status) {
            console.log(`  cap:     ${r.enrich.cap_status}` +
              (r.enrich.cap_breach_usd != null ? ` (breach ${money(r.enrich.cap_breach_usd)})` : ""));
          }
        } else {
          console.log(`  cost:    $— (unpriced — no phase transcript resolved)`);
        }
        if (r.report.ok) console.log(`  report:  ${r.report.html_path}`);
        else if (r.report.skipped) console.log(`  report:  skipped (${r.report.skipped})`);
        else console.log(`  report:  failed`);
        if (r.archive?.path && !r.archive.deferred) console.log(`  archive: ${r.archive.path} (${r.archive.status})`);
        else if (r.archive?.deferred) console.log(`  archive: deferred`);
      }
      // Warnings always go to stderr, including under --json where they also ride
      // inside the JSON: a headless consumer parses stdout, a human reads the log.
      for (const w of r.warnings) console.error(w);
    } catch (e) {
      if (jsonOut) console.log(JSON.stringify({ command: "finish", ok: false, error: e.message }));
      else console.error(`✗ finish: ${e.message}`);
      code = 2;
    }
  }
}
process.exit(code);
