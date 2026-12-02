#!/usr/bin/env node
// Dependency-free entry for the HTML run-report, shipped inside the sdlc plugin.
// Invoked by pipeline-orchestrator Step 5b as:
//   node ${CLAUDE_PLUGIN_ROOT}/tools/report/cli.mjs report <slug-or-dir> [--json]
// Paths resolve against the CONSUMER's project cwd (where docs/plans/<slug>/ lives);
// only the script itself is loaded from the plugin root. Imports node builtins +
// the sibling renderer only — no ajv/yaml, so no node_modules on a consumer install.
import { resolve, join, sep } from "node:path";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { listArchivedRuns, materializeArchivedRun, pickArchivedRun } from "../land/archive-read.mjs";
import { renderReportFile } from "./report.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const jsonOut = args.includes("--json");
const root = process.cwd();

function usage() {
  console.error("usage: report <slug-or-dir> [--json]");
  return 2;
}

// /tmp is shared: a base another user created or can write into could redirect the rmSync below.
function privateBase(base) {
  const fresh = () => mkdtempSync(join(tmpdir(), "sdlc-archived-run-"));
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const st = lstatSync(base);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) return fresh();
    if (uid === null) return base;
    if ((st.mode & 0o022) === 0 && (st.mode & 0o077) !== 0) chmodSync(base, 0o700);
    return (lstatSync(base).mode & 0o077) === 0 ? base : fresh();
  } catch {
    return fresh();
  }
}

let code = 0;
let note = null;
if (cmd !== "report") {
  code = usage();
} else {
  const target = args[1] && !args[1].startsWith("--") ? args[1] : null;
  if (!target) {
    code = usage();
  } else {
    const direct = resolve(root, target);
    let dir = existsSync(join(direct, "_telemetry.json")) ? direct : join(root, "docs", "plans", target);
    try {
      if (!existsSync(join(dir, "_telemetry.json"))) {
        const pick = pickArchivedRun(listArchivedRuns(root), target, root);
        const archived = pick?.entry;
        note = pick?.note ?? null;
        if (note) console.error(`note: ${note}`);
        if (archived) {
          const base = privateBase(resolve(tmpdir(), "sdlc-archived-run"));
          dir = join(base, createHash("sha256").update(archived.name).digest("hex").slice(0, 16));
          if (!resolve(dir).startsWith(base + sep)) throw new Error("refusing to render outside the archived-run temp dir");
          rmSync(dir, { recursive: true, force: true });
          mkdirSync(dir, { recursive: true });
          materializeArchivedRun(archived, dir);
        }
      }
      const { htmlPath, cap_unverified } = renderReportFile(dir);
      if (jsonOut) console.log(JSON.stringify({ command: "report", ok: true, html_path: htmlPath, cap_unverified, ...(note ? { note } : {}) }));
      else console.log(`report: wrote ${htmlPath}`);
      if (cap_unverified) {
        // Non-fatal: the report is still worth having. But a silently-skipped Step 5b
        // enrichment must not reach the run log looking like a priced run.
        console.error(`WARN: run is unpriced (cost_basis is not "transcript") — the cost cap gated nothing and the report says "unverified"; run \`usage/cli.mjs enrich\` for this run`);
      }
    } catch (e) {
      if (jsonOut) console.log(JSON.stringify({ command: "report", ok: false, error: e.message }));
      else console.error(`✗ report: ${e.message}`);
      code = 2;
    }
  }
}
process.exit(code);
