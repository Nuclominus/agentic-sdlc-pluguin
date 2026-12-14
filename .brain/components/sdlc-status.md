---
plugin: sdlc-status
kind: mod
enriches_aspect: null
dependency: sdlc
---

# sdlc-status

## Responsibility

An opt-in Claude Code mod (function hooks, `hooks/hooks.json` → `hooks/register.tsx`) that draws one
row above the prompt for the `/sdlc:start` run of this session's folder, on every surface that has
the band (Claude Desktop, terminal, VS Code, mobile):

```
▶ /sdlc:start · feat/add-billing · development 2/5 · 12m 04s · ≈1.2M tok · ≈$3.41
```

It reads the run directory and writes nothing. It is not a stack provider: no `manifest.yaml`, no
agents, no skills. Decision: [[decisions/ADR-0050-sdlc-status-band-mod]].

## How it works

- `prompt.submit` (typed) or `tool.call` on `Skill` (run by the model) sees `/sdlc:start` (not
  `--dry-run`) and starts a 5 s `$.clock.every` poll.
- `session.start` attaches to a run already going (`findActiveRun`: unsealed, not aborted, changed in
  the last 15 minutes, own worktree only) as `/sdlc:start (attached)`; with no running band, an
  `sdlc:` subagent call or a tool call on a live run's `.checkpoint/` attaches the same way.
- `hooks/run.ts` finds the run (`findRun`: `docs/plans/*/` and `.worktrees/*/docs/plans/*/` of the session's
  folder and each folder above it up to the nearest `.git`, plus the main checkout of a worktree, own folders before siblings; a fresh
  run by `_started_at` written since the command, a resume by activity since the command, else the
  newest unsealed or aborted run, or the named slug) and reads it
  (`readRun`): `_started_at`, `_run.json`, the phase checkpoints, `_loops.json`, `_sealed`,
  `_telemetry.json`.
- The main turn's `turn.complete` (not a subagent's) without a seal pauses the band (`⏸`), even before the run directory exists (dropped
  10 minutes after the command with no run); the next prompt or run activity resumes it. The band's
  values live in `$.state` (`types/index.d.ts`), so a hot reload keeps them.

## Contract it depends on

The `.checkpoint/` layout of [[components/sdlc]]: `_started_at`, `_run.json` (`branch_name`,
`resolved_phases`), checkpoint token fields and `cost_usd`, `_loops.json` `rounds[].phase`,
`_sealed`, and `_telemetry.json`'s `total_*`, `orchestration_overhead.*.billed_tokens`,
`total_cost_usd`, `wall_clock_seconds` and `aborted_at_phase`. `run.ts` copies the "phase done" rule
of `run/reentry.mjs`; a change to either belongs in both.

## Develop

`claude plugin validate plugins/sdlc-status` and `claude plugin test plugins/sdlc-status` (tests in
`tests/`, fixtures in memory). Not run in CI yet (backlog M1-b).
