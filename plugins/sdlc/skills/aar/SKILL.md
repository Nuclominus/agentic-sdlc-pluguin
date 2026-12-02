---
name: aar
description: "Run an After Action Review of the last SDLC pipeline run — analyze token cost and agent cooperation, then apply approved workflow improvements and persist lessons. User-triggered, never automatic. Trigger words: after action review, AAR, retrospective, review the workflow, analyze the run, post-mortem, what went well, what to improve."
---

# SDLC After Action Review (`sdlc:aar`)

Closes the learning loop for one pipeline run: **gather → report → apply →
persist**. You (the main session) orchestrate; a READ-ONLY analyst subagent does
the measurement; you apply only what the user approves.

## Step 1 — Resolve the target run

1. If a slug argument was given, use `docs/plans/{slug}/`. Else pick the most
   recently modified `docs/plans/*/` directory (by mtime). If none exists, STOP:
   `⛔ No pipeline run found under docs/plans/. Run /sdlc:start first.` (in a docs_repo
   project, add: `pass the slug of an archived run: /sdlc:aar <slug>`).
2. If `docs/plans/{slug}/_telemetry.json` exists, the run is local. If it does not, run
   Step 3's command now: `node ${CLAUDE_PLUGIN_ROOT}/tools/aar/metrics.mjs {slug}`. In a
   docs_repo project (ADR-0044) a sealed run is archived on the docs repo and the local copy may
   be gone; the metrics tool then reads the archived `_telemetry.json` itself. If it prints a
   dashboard, continue with the **archived run** (reuse that JSON in Step 3; the analyst works
   from it and the transcript, there are no local phase files). If it prints `"ok": false`,
   STOP: `⛔ {slug} has no _telemetry.json, locally or in the run archive — nothing to review.`
3. Set `RUN_DIR` (an absolute path): for a local run, `docs/plans/{slug}` under the project root
   (the directory this command runs in), e.g. `$(pwd)/docs/plans/{slug}`. For an archived run
   there is no local copy: use `docs/plans/{slug}` under the **main checkout**, the first
   `worktree` line of `git worktree list --porcelain`, so landing a task worktree never stashes
   it, and create it with `mkdir -p "{RUN_DIR}"`. Step 5 writes the review there, and the report
   states that absolute path. (In docs_repo mode `docs/plans` is git-ignored, so git never commits
   it; for a local run the run archive publishes `_aar.md` with the run's other files on its next
   archive, at the latest when its branch is landed or abandoned. The review of an archived run
   stays local in the main checkout.)

## Step 2 — Resolve the transcript

The current session transcript is the only durable record of cooperation
(handoff envelopes are not persisted). Locate it at
`${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<encoded-cwd>/<session>.jsonl`, where `<encoded-cwd>` is the
project cwd with `/` replaced by `-`. If it cannot be found, continue in
**telemetry-only** mode and state that degradation in the report (cooperation
findings will be limited).

## Step 3 — Compute deterministic metrics

Run: `node ${CLAUDE_PLUGIN_ROOT}/tools/aar/metrics.mjs {slug}`

Capture the JSON dashboard (for an archived run, the one Step 1 already printed). These
numbers are authoritative — never recompute costs by hand.

## Step 4 — Resolve and dispatch the analyst

1. Get the analyst's stack expertise for the active profile with ONE command:

   ```
   node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs expertise --role aar-analyst --json
   ```

   Capture the top-level `block` (the `Stack expertise for aar-analyst` text) and `skills_block`.
   Either may be `null` — a stack that declares no `role_expertise.aar-analyst` contributes nothing
   here, and the command still exits 0.
2. Dispatch **`aar-analyst`** — always. There is no per-stack analyst any more: ADR-0021 moved every
   agent to the core, and a foundation contributes expertise instead of a substitute agent.
3. One `Task` call, passing: `slug`, `transcript_path` (or a note that it's unavailable), the
   `metrics_json` from Step 3, and `block` / `skills_block` from step 1 verbatim (omit either when
   it is `null`). Instruct the analyst to follow this skill's `gather.md` and return exactly the
   `report.md` shape. The analyst is READ-ONLY.

## Step 5 — Present, persist, approve, apply

Render the analyst's report to the user. Then:

- **Persist the report.** Write the analyst's rendered report (the `report.md`
  shape) verbatim to `{RUN_DIR}/_aar.md` (the absolute path from Step 1), under a `# AAR — {slug}` heading
  with the run date, so the review is durable and discoverable alongside the run.
  The analyst is READ-ONLY — **you** (the main session) write this file. Overwrite any
  prior `_aar.md` for this run. This is the AAR's only run-folder artifact; the run's
  `_telemetry.json` is machine-owned and stays untouched.

Then run the approval + apply loop defined in `apply.md`:

- The user multi-selects which findings to apply.
- For each approved finding, follow the tiered gate in `apply.md`.
- Lessons the user approves are appended to `.sdlc/sdlc-lessons.md`.

## Contracts

- `gather.md` — what the analyst extracts and from where.
- `report.md` — the exact report format the analyst returns.
- `apply.md` — the approval tiers and how you apply each finding.

## Non-negotiable

- The analyst never edits files; YOU apply, only after explicit approval.
- No auto-apply. `settings.json` edits require an extra explicit confirm.
- Workflow scope only — never edit product code or code-derived docs.
- Evidence before completion (`superpowers:verification-before-completion`)
  before you claim anything was applied.
