---
adr: 50
status: accepted
date: 2026-12-05
supersedes: null
---

# ADR-0050 — The run status band is an opt-in mod that only reads the run directory

## Context

A `/sdlc:start` run takes tens of minutes, and the only progress signal in the session is the
orchestrator's `▶ Phase N/M` prints, which scroll away. Cost and tokens appear only in the final
summary. Claude Code mods (function hooks) can draw a row above the prompt (`ui.render` on
`AbovePrompt`) on every surface: Claude Desktop, terminal, VS Code and mobile.

The data a band needs is not where one would look first:

- `_telemetry.json` exists only from Step 5 on (written once at the end, then rewritten by
  `run/cli.mjs finish`). It is not live
  ([[decisions/ADR-0014-the-run-tail-is-one-command]]).
- Live state is in `docs/plans/<slug>/.checkpoint/`: `_started_at` (Step 2), `_run.json` (Step 3:
  `branch_name`, `resolved_phases`), one `{phase}[-aspect].json` per finished unit with its
  transcript-priced tokens and `cost_usd`
  ([[decisions/ADR-0011-in-run-transcript-pricing-for-the-cost-cap]]), `_loops.json`, and `_sealed`.
- Orchestration overhead (main loop plus nested subagents) is priced only at `finish`
  ([[decisions/ADR-0007-overhead-window-authoritative-anchor]],
  [[decisions/ADR-0041-nested-subagents-share-the-run-window]]), and is often larger than the
  phase spend.
- Nothing records which command started a run, and no pointer names the active run. In docs_repo
  mode the run directory is in a task worktree, not the session's cwd
  ([[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]).

## Decision

**Ship the band as a separate opt-in plugin, `plugins/sdlc-status`, a mod that reads the run
directory and writes nothing.** The pipeline does not change.

- **D1 Packaging.** A plugin of its own (`dependencies: ["sdlc"]`), not a module inside `sdlc`:
  the band is UI some users do not want, and it can be disabled without touching the core.
- **D2 Scope.** Only `/sdlc:start` (fresh, `--resume[=slug]`, `--brief`) typed in this session, seen
  at `prompt.submit`. `--dry-run` writes no run, so it gets no band. The other `/sdlc:*` commands
  write no run either.
- **D3 Discovery.** After the command, poll every 5 s for a run directory under `docs/plans/*/` or
  `.worktrees/*/docs/plans/*/` of the session's folder and of every folder above it, up to the first
  that has `.git` (at most 32 levels). When that `.git` is a worktree's pointer file
  (`gitdir: <main>/.git/worktrees/<name>`, absolute or relative), the main checkout is scanned too, so a
  session in one task worktree sees a run in a sibling one; a session in a project subfolder sees the
  root. A run under the session's own folders wins over a sibling's, which may belong to another
  session; a bare resume takes a sibling's run only if it has activity since the command, and an older
  one only by its slug. Two sessions whose fresh runs start in the same few seconds can still swap
  runs: no session id is recorded. With no
  `.git` found, only the session's folder is scanned, never a shared folder above it (#324; 5 s
  slack on every time comparison). A fresh run is the newest whose
  `.checkpoint/_started_at` was written since the command; any other activity, such as the `Stop`
  hook sealing an old run, does not count. A resume takes the run (or the named slug) with
  checkpoint activity since the command, else the newest run that is unsealed or aborted: `finish`
  seals an aborted run too, and that is the run a resume continues. Once found, the directory is
  kept for the run. A `_sealed` or `_telemetry.json` older than the command belongs to the attempt
  a resume continues and is ignored.
- **D4 Figures.** While running: tokens and cost are the sum of the phase checkpoints
  (`billed_tokens`, else the four token fields, else `subagent_tokens`), shown with `≈` because the
  overhead is missing. Once `_sealed` exists: `_telemetry.json` totals plus the overhead's
  `billed_tokens`, and `total_cost_usd`, without `≈`. Time counts from `_started_at` (also on
  resume, as `wall_clock_seconds` does); the final value is `wall_clock_seconds`.
- **D5 Phase.** The first `resolved_phases` entry that is not done, by the same rule as
  `run/reentry.mjs` (a loop is done by its own checkpoint, a parallel group when every member is),
  as `name n/N`; a loop round from `_loops.json` as `⟳n`; a parallel group as `a‖b`. Branch from
  `_run.json`, `…` before Step 3.
- **D6 States.** `▶` running; `⏸ paused at <phase>` when the turn ends before the seal (the timer
  stops; the next prompt resumes polling); `✔ done` once sealed; `✖ aborted at <phase>` from
  `aborted_at_phase`. After the turn the mod looks once more 4 s later, because the `Stop` hook may
  seal the run. A turn that ends with no run directory found (Step 0 halted before Step 2) removes
  the band. A finished band stays until the next `/sdlc:start`, with a Hide button.
- **D7 Robustness.** Every read is defensive: a missing, unparseable or unknown field shows as `…`
  or is left out, and never throws. Control characters are stripped from the branch and phase text
  before it is drawn.

## Consequences

- `.checkpoint/` now has a reader outside the `sdlc` plugin. Renaming `_started_at`, `_run.json`
  fields, the checkpoint token fields, `_loops.json`'s `rounds[].phase` or `_sealed` needs a matching
  change in `plugins/sdlc-status/hooks/run.ts`. D7 keeps such a drift visible as `…` instead of a
  broken band.
- `run.ts` holds a second copy of the "phase done" rule from `run/reentry.mjs`. The mod runs in a
  sandbox without Node, so it cannot import the shipped module.
- The heuristic can pick the wrong run when two runs start in one project within the same polling
  window. A pointer file written by the orchestrator would fix that; it is a pipeline contract
  change, so it is in the backlog, not in this decision.
- Live figures undercount by the overhead until the seal. The `≈` says so.
- The mod's tests (`claude plugin test`) run locally only; CI has no `claude` CLI step yet.

## Related
- Implemented by: #322, #324
- Relates to: [[decisions/ADR-0014-the-run-tail-is-one-command]],
  [[decisions/ADR-0011-in-run-transcript-pricing-for-the-cost-cap]],
  [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]], [[components/sdlc-status]].
