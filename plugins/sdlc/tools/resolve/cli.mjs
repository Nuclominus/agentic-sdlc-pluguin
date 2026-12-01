#!/usr/bin/env node
// Dependency-free entry for resolving a run, shipped inside the sdlc plugin.
//
// Five commands:
//   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs plan [--json [--digest]] [--dry-run] [--workflow=NAME] …
//     invoked by pipeline-orchestrator Steps 0 → 1d. It replaces ~926 lines of prose that the
//     model executed as ~24 turns and 14 tool calls, for a measured median of $1.31 per run
//     (ADR-0019).
//   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs expertise --role <name> [--json] [--stack=NAME]
//     invoked by an ON-DEMAND agent (debugger, devops, cicd, aar-analyst, project-researcher) that runs outside the
//     orchestrator. It prints the same `Stack expertise for <role>` and `Skills for this role`
//     blocks a pipeline dispatch would have carried in its stable prefix (ADR-0021) — one
//     command, once per invocation, in place of "self-read rules/skills.md and sdlc.local.yaml".
//   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs block --from <plan_file> --agent <name> [--planning] [--part expertise|skills]
//     invoked by pipeline-orchestrator 3b-1a: one agent's pre-rendered blocks from Step 0's plan_file.
//   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs digest --from <saved output> [--section prints|context]
//     invoked by pipeline-orchestrator 0-blocks when the harness spilled Step 0's output to a file.
//   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs deps [--json] [--probe]
//     invoked by /sdlc:doctor. The run's own dependency preflight, read-only (no stamp, no
//     enforcement), plus the per-catalog report for `kind: skill-catalog` dependencies (ADR-0036).
//
// Paths resolve against the CONSUMER's project cwd; only the script itself is loaded from the
// plugin root.
//
// This is the ONLY unit here that prints. Everything it prints is composed upstream — the
// orchestrator echoes `prints[]` verbatim rather than filling a template, which is
// ADR-0015's machine-value invariant applied to prose instead of arithmetic.

import { resolvePlan, resolveExpertise, resolveDeps } from "./plan.mjs";
import { digestEnvelope, digestFrom, blocksFrom } from "./digest.mjs";
import { renderCatalogReport } from "./catalogs.mjs";
import { renderPreflightPrint } from "./deps.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1).join(" ");
const jsonOut = argv.includes("--json");

function usage() {
  console.error("usage: cli.mjs plan [--json [--digest]] [--dry-run] [--workflow=NAME] [--policy=NAME] [--no-auto-workflow]");
  console.error("                    [--brief=<path>] [--force-preflight] [--skills <csv>] [--no-skip-rules] [--force-ba]");
  console.error("                    [--base-ref <ref>] [--mode tree|installed]");
  console.error("       cli.mjs expertise --role <name> [--json] [--stack=NAME] [--mode tree|installed]");
  console.error("       cli.mjs block --from <plan_file> --agent <name> [--planning] [--part expertise|skills]");
  console.error("       cli.mjs digest --from <saved plan output> [--section prints|context]");
  console.error("       cli.mjs deps [--json] [--probe] [--mode tree|installed]");
  return 2;
}

/** `--name value` (a separate token), or null. */
function tokenOpt(name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}

/** `--name value` or `--name=value`; `undefined` when the flag is absent, `null` when it has no value. */
function valueOpt(name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq !== undefined) return eq.slice(name.length + 1) || null;
  return argv.includes(name) ? tokenOpt(name) : undefined;
}

if (!["plan", "expertise", "deps", "block", "digest"].includes(cmd)) process.exit(usage());

if (cmd === "digest") {
  const from = tokenOpt("--from");
  const section = valueOpt("--section");
  if (!from || section === null) process.exit(usage());
  const r = digestFrom(from, { section: section ?? null });
  if (!r.ok) {
    console.log(JSON.stringify({ ok: false, error: r.error }));
    process.exit(r.code);
  }
  console.log(JSON.stringify(r.envelope));
  process.exit(0);
}

if (cmd === "block") {
  const from = tokenOpt("--from");
  const agent = tokenOpt("--agent");
  const part = valueOpt("--part");
  if (!from || !agent || part === null) process.exit(usage());
  const r = blocksFrom(from, agent, { planning: argv.includes("--planning"), part: part ?? null });
  if (!r.ok) {
    console.error(`❌ block: ${r.error}`);
    process.exit(r.code);
  }
  if (r.text) console.log(r.text);
  process.exit(0);
}

const mode = tokenOpt("--mode") ?? "installed";

/** A crash stops the run, and the prose it replaced would have degraded instead. The trade is
 *  deliberate (ADR-0019), so the message has to be actionable rather than a stack. */
function crash(e) {
  if (jsonOut) console.log(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
  else console.error(`❌ resolve failed: ${e && e.message ? e.message : e}`);
  process.exit(1);
}

if (cmd === "expertise") {
  const role = tokenOpt("--role");
  if (!role) process.exit(usage());
  let r;
  try { r = resolveExpertise({ cwd: process.cwd(), args: rest, env: process.env, mode, role }); } catch (e) { crash(e); }

  if (jsonOut) {
    console.log(JSON.stringify(r));
  } else if (!r.ok) {
    for (const p of r.prints) console.log(p);
    console.error(`❌ expertise: ${r.error}`);
  } else {
    // stdout is the block the agent pastes into its own context, so it carries nothing else.
    // Diagnostics still have to reach a human: a stale agent name in the project's config is
    // reported here or nowhere, which is how the same class of warning went unseen before.
    for (const w of r.warnings) console.error(w);
    if (r.block == null && r.skills_block == null) {
      console.log(`no stack expertise for ${r.role} (stack: ${r.stack})`);
    } else {
      if (r.block) console.log(r.block);
      if (r.block && r.skills_block) console.log("");
      if (r.skills_block) console.log(r.skills_block);
    }
  }
  // Unknown role is a caller error (2); a halt in resolution is the same "cannot proceed" as plan (1).
  process.exit(r.ok ? 0 : /^unknown role/.test(String(r.error)) ? 2 : 1);
}

if (cmd === "deps") {
  let r;
  try { r = resolveDeps({ cwd: process.cwd(), args: rest, env: process.env, mode, probe: argv.includes("--probe") }); } catch (e) { crash(e); }
  if (jsonOut) {
    const { prints, ...body } = r;
    console.log(JSON.stringify(body));
  } else if (!r.ok) {
    console.error(`❌ deps: ${r.error}`);
  } else {
    for (const w of r.warnings) console.error(w);
    console.log(renderPreflightPrint(r.deps_preflight, { versions: r.installed_versions }));
    console.log("");
    console.log(renderCatalogReport(r.skill_catalogs));
    if (r.would_abort_pipeline) console.log("\n❌ A blocking dependency is missing — a pipeline run would abort.");
  }
  // Diagnosis, not a gate: a missing dependency is data (exit 0). Only "could not diagnose" fails.
  process.exit(r.ok ? 0 : 1);
}

let result;
try {
  result = resolvePlan({ cwd: process.cwd(), args: rest, env: process.env, mode });
} catch (e) {
  crash(e);
}

const { plan, prints, warnings, halt, deps_abort: depsAbort } = result;

const envelope = { ok: !halt, plan, prints, warnings, halt: halt ?? null };
if (jsonOut && argv.includes("--digest")) {
  console.log(JSON.stringify(digestEnvelope(envelope, { cwd: process.cwd(), dryRun: /(^|\s)--dry-run(\s|=|$)/.test(rest) })));
} else if (jsonOut) {
  console.log(JSON.stringify(envelope));
} else {
  // `warnings` is a subset of `prints` (see resolvePlan) — echoing it here too would print
  // every diagnostic twice. It stays in the JSON envelope for machine consumers only.
  for (const p of prints) console.log(p);
  if (halt) console.error(halt);
}

// A blocking dependency and an unresolvable workflow are both "the run cannot proceed", but
// only the first has a machine-readable stdout contract that predates this command (Step 0a-4),
// and that contract is preserved above by `prints`/`halt` rather than replaced by the exit code.
// The exit code is the addition: unlike a skill prompt, a process CAN report failure as status.
process.exit(halt || depsAbort ? 1 : 0);
