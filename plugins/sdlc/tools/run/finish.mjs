// Sealing a finished run: one call that does what Step 5's clock arithmetic and all of
// Step 5b used to ask the orchestrator to do in six prose sub-steps. Shipped inside the
// sdlc plugin; node builtins plus the two sibling tools it composes.
//
// Fail-open everywhere. The run has already succeeded by the time this executes — a
// failure to price it, or to render its report, must never turn a successful run into a
// failed one. Each stage records what happened and the next stage still runs.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sealRunClock, isoSeconds } from "./clock.mjs";
import { enrichTelemetry } from "../usage/usage.mjs";
import { renderReportFile } from "../report/report.mjs";
import { auditRunSkillScope } from "../usage/skill-scope.mjs";
import { resolveSkillScope } from "../resolve/plan.mjs";
import { archiveSealedRun } from "../land/archive.mjs";
import { readLoops } from "./loop.mjs";

/** `<project>/docs/plans/<slug>` → `<project>`; any other layout → the process cwd. */
function projectRootOf(runDir) {
  const abs = resolve(runDir);
  const plans = dirname(abs);
  return basename(plans) === "plans" && basename(dirname(plans)) === "docs" ? dirname(dirname(plans)) : process.cwd();
}

/**
 * Seal a run: machine clock, transcript-derived cost, HTML report.
 *
 * @param {string} runDir  docs/plans/<slug>/
 * @param {object} [opts]
 * @param {number} [opts.now]           epoch ms; injected by tests
 * @param {boolean} [opts.noReport]     skip the HTML render only
 * @param {string} [opts.registryPath]  models.json override
 * @param {string} [opts.projectsRoot]  transcript root override
 * @param {"orchestrator"|"stop-hook"} [opts.sealedBy]  who is sealing; default "orchestrator"
 * @param {Function} [opts.enrich]        TEST SEAM — replaces enrichTelemetry
 * @param {Function} [opts.renderReport]  TEST SEAM — replaces renderReportFile
 * @param {Function} [opts.skillScope]    TEST SEAM — `(runDir, tel) => scope | null`, replaces the
 *                                        read-only resolve of the project's skill-set matrix
 * @param {Function|false} [opts.archive] TEST SEAM — `(runDir) => result | null`, replaces the
 *                                        docs_repo run archive (ADR-0044 D32); false skips it
 *
 * There is deliberately no `session` option. The enricher recovers the orchestrator
 * session from a resolved phase transcript by itself, which is why the model no longer
 * globs for one — and why it can no longer supply the wrong one (the worktree trap).
 */
export function finishRun(runDir, opts = {}) {
  const telPath = join(runDir, "_telemetry.json");
  if (!existsSync(telPath)) throw new Error(`no _telemetry.json in ${runDir}`);

  const warnings = [];
  const enrichFn = opts.enrich || ((dir) => enrichTelemetry(dir, {
    registryPath: opts.registryPath, projectsRoot: opts.projectsRoot }));
  const renderFn = opts.renderReport || ((dir) => renderReportFile(dir));

  // 1. Clock — first, so enrichment's overhead window is right on the first pass
  //    rather than repaired afterwards by reconcileRunWindow.
  const clock = sealRunClock(runDir, { now: opts.now });
  if (clock.degraded === "no-anchor") {
    warnings.push("WARN: no .checkpoint/_started_at — kept the timestamps already in telemetry; " +
      "this run's clock is not machine-anchored");
  } else if (clock.degraded === "no-anchor-no-values") {
    warnings.push("WARN: no .checkpoint/_started_at and no timestamps in telemetry — started_at " +
      "and wall_clock_seconds recorded as null (unknown, not zero)");
  }

  // 2. Cost.
  let enrich;
  try {
    const r = enrichFn(runDir);
    enrich = { ok: true, ...r };
    if (r.timestamps_corrected) {
      const d = r.timestamps_corrected;
      warnings.push(`WARN: started_at was ${d.from} but the machine anchor says ${d.to}` +
        (d.drift_seconds != null ? ` (off by ${d.drift_seconds}s)` : "") + " — corrected");
    }
    if (r.overhead_window_fallback) {
      warnings.push("WARN: overhead window fell back to the full transcript — the run window looks " +
        "wrong; the orchestration overhead may include other runs' turns and subagents; verify it");
    }
    if (r.overhead_window_missing) {
      warnings.push("WARN: no complete run window — orchestration overhead priced over the whole " +
        "session on at least one side; it may include other runs' turns and subagents");
    }
    if (r.cap_breach_usd != null) {
      warnings.push(`WARN: phase spend exceeded the cost cap by $${r.cap_breach_usd.toFixed(2)} ` +
        `(cap_status: ${r.cap_status})` + (r.cap_status === "exceeded-undetected"
          ? " — the in-run gate did not catch this; check for cap_gate_blind phases" : ""));
    }
    // enrichTelemetry sets cost_basis:"transcript" on its success path only, so these
    // two fields are exactly the "not fully priced" condition — no re-read needed.
    if (r.skipped_all || (r.skipped && r.skipped.length)) {
      warnings.push("WARN: cost enrichment incomplete — cost may read as aggregate/$—" +
        (r.skipped && r.skipped.length ? ` (unresolved: ${r.skipped.join(", ")})` : ""));
    }
  } catch (e) {
    enrich = { ok: false, error: e.message };
    warnings.push(`WARN: cost enrichment failed — ${e.message}; the run stays unpriced`);
  }

  // 3. Report.
  let report;
  if (opts.noReport) {
    report = { skipped: "--no-report" };
  } else {
    try {
      const { htmlPath, cap_unverified } = renderFn(runDir);
      report = { ok: true, html_path: htmlPath, cap_unverified: !!cap_unverified };
      if (cap_unverified) {
        warnings.push("WARN: run is unpriced (cost_basis is not \"transcript\") — the cost cap " +
          "gated nothing and the report says \"unverified\"");
      }
    } catch (e) {
      report = { ok: false, error: e.message };
      warnings.push(`WARN: HTML report failed — ${e.message}`);
    }
  }

  // 3b. Off-matrix skill audit (ADR-0037). Advisory: it never fails a seal and never blocks —
  //     the run is over. It resolves the STATIC matrix itself rather than trusting a copy the
  //     orchestrator was asked to make (ADR-0015), and writes that matrix beside the verdict so
  //     `sdlc-lint compliance` can re-judge the run later, on another machine, from telemetry alone.
  let skillScope = null;
  let scopeAudit = null;
  try {
    const current = JSON.parse(readFileSync(telPath, "utf8"));
    // The run's own stack, not today's detection: see resolveSkillScope.
    skillScope = (opts.skillScope || ((dir, t) => resolveSkillScope({ cwd: projectRootOf(dir), stack: t.stack ?? null })))(runDir, current);
    if (skillScope) {
      scopeAudit = auditRunSkillScope(runDir, current, { scope: skillScope, projectsRoot: opts.projectsRoot });
      const leaks = scopeAudit ? scopeAudit.off_role.length + scopeAudit.unassigned.length : 0;
      if (leaks) {
        warnings.push(`WARN: ${leaks} skill call(s) outside the role skill matrix — ` +
          [...scopeAudit.off_role, ...scopeAudit.unassigned].slice(0, 4).map((x) => `${x.agent}→${x.skill}`).join(", ") +
          (leaks > 4 ? ", …" : "") + " (advisory; /sdlc:aar reports them)");
      }
    }
  } catch (e) {
    skillScope = null; scopeAudit = null;
    warnings.push(`WARN: skill-scope audit skipped — ${e.message}`);
  }

  // 4. The seal marker — LAST, and after enrich, which rewrites the whole telemetry
  //    file. Writing it earlier would let enrich erase `sealed_by`, and a run that
  //    reads as unsealed gets sealed twice: `wall_clock_seconds` is `now - anchor`, so
  //    the second pass inflates the duration and, through the overhead window, the cost
  //    (ADR-0014 measured 3522s -> 11144s, $12.81 -> $13.71 on a real run).
  //    Writing it last is also why an interrupted seal is safe: no marker, so retryable.
  const sealedBy = opts.sealedBy || "orchestrator";
  const sealedAt = isoSeconds(Number.isFinite(opts.now) ? opts.now : Date.now());
  let sealed = null;
  try {
    const tel = JSON.parse(readFileSync(telPath, "utf8"));
    tel.sealed_by = sealedBy;
    if (skillScope && scopeAudit) {
      tel.skill_scope = skillScope;
      tel.skill_scope_audit = scopeAudit;
    }
    // Same write, one more machine value: which recipe this run executed. It used to live only in
    // Step 5's prose, so whether a run recorded it was model discretion — one measured run wrote
    // `"workflow": "android-feature"`, the next omitted the key entirely, while both had resolved
    // it correctly. `.checkpoint/_run.json` is schema-required to carry it, and this function is
    // already rewriting the file (ADR-0015: a value the machine can compute is never left to
    // prose). Fill only — a run that already states its own workflow keeps what it said, and a
    // missing or unreadable `_run.json` leaves the key absent rather than failing the seal.
    let run = null;
    try { run = JSON.parse(readFileSync(join(runDir, ".checkpoint", "_run.json"), "utf8")); } catch { /* no resolved-run manifest */ }
    if (tel.workflow == null && typeof run?.workflow === "string" && run.workflow) tel.workflow = run.workflow;
    // Machine-owned (ADR-0045): whatever the orchestrator wrote under these keys is replaced or removed.
    if (typeof run?.policy === "string" && run.policy) tel.policy = run.policy;
    else delete tel.policy;
    const loops = readLoops(join(runDir, ".checkpoint"));
    if (loops.rounds.length) tel.loop_rounds = loops.rounds;
    else delete tel.loop_rounds;
    writeFileSync(telPath, JSON.stringify(tel, null, 2) + "\n");
    mkdirSync(join(runDir, ".checkpoint"), { recursive: true });
    writeFileSync(join(runDir, ".checkpoint", "_sealed"),
      JSON.stringify({ sealed_at: sealedAt, by: sealedBy,
        wall_clock_seconds: clock.wall_clock_seconds ?? null }, null, 2) + "\n");
    sealed = { by: sealedBy, at: sealedAt };
  } catch (e) {
    warnings.push(`WARN: could not record the seal marker — ${e.message}; ` +
      "this run may be sealed a second time and its duration inflated");
  }

  // 5. Run archive (ADR-0044 D32): best-effort and only after a recorded seal.
  let archive = null;
  if (sealed && opts.archive !== false) {
    try {
      archive = (typeof opts.archive === "function" ? opts.archive : archiveSealedRun)(runDir);
      for (const w of archive?.warnings ?? []) warnings.push(`WARN: run archive — ${w}`);
    } catch (e) {
      archive = { ok: false, error: e.message };
      warnings.push(`WARN: run archive failed — ${e.message}; the run stays sealed in ${runDir}`);
    }
  }

  return { runDir, telPath, clock, enrich, report, skill_scope_audit: scopeAudit, sealed, archive, warnings };
}
