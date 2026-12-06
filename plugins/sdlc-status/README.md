# sdlc-status

A Claude Code mod that adds one row above the prompt while an SDLC pipeline run of this session's
folder is going, and a summary once it ends:

```
▶ /sdlc:start · feat/add-billing · development 2/5 · 12m 04s · ≈1.2M tok · ≈$3.41
✔ /sdlc:start · feat/add-billing · done · 23m 10s · 2.1M tok · $3.95          [ Hide ]
```

It draws on every surface that has the band (Claude Desktop, terminal, VS Code, mobile).

## What it shows

| Field | Source |
|---|---|
| Command | `/sdlc:start` as typed or run through the Skill tool (`--dry-run` shows nothing); `/sdlc:start (attached)` when the band joined a run already going |
| Branch | `.checkpoint/_run.json` `branch_name`; `…` until Step 3 writes it |
| Phase | first unfinished entry of `resolved_phases`; `⟳n` loop round from `_loops.json`; `a‖b` parallel group |
| Time | from `.checkpoint/_started_at` (the original start, also on `--resume`); final value is `wall_clock_seconds` |
| Tokens, cost | while running: sum of the phase checkpoints, marked `≈` (no orchestration overhead yet); once sealed: `_telemetry.json` totals plus overhead |

States: `▶` running, `⏸` the turn ended before the run was sealed, `✔` sealed, `✖` aborted
(`aborted_at_phase`).

## How it finds the run

The band arms in three ways:

- **`/sdlc:start`**, typed at the prompt or run by the model through the Skill tool (as a session
  started by an orchestrating session does). `--dry-run` and `--resume[=slug]` behave the same
  both ways.
- **Attaching on start or reload.** When the mod loads into a session (a new session, a desktop
  restart, `--resume`, `/reload-plugins`), it looks for an unsealed, non-aborted run under
  `docs/plans/*/` of the session's own worktree whose checkpoints changed in the last 15 minutes,
  and shows it as `/sdlc:start (attached)`. Older runs count as abandoned and stay dark. Sibling
  worktrees are never read for this, since their runs may belong to other sessions.
- **Attaching on run activity.** With no running band (none, paused, finished, or still looking
  for its run), a call to an `sdlc:` subagent attaches to the active run the same way, and a write,
  edit or shell command that touches `docs/plans/<slug>/.checkpoint/` attaches to that run if it is
  live by the same rule (unsealed, not aborted, changed in the last 15 minutes). Reading an old
  run's checkpoints lights nothing.

A subagent's turn ending does not pause the band. If the first turn ends before the run directory exists, the band pauses rather than disappearing,
and is dropped only if no run turns up within 10 minutes of the command.

No pointer file exists, so after `/sdlc:start` it polls every 5 s for a run directory under
`docs/plans/*/` or `.worktrees/*/docs/plans/*/` of the session's folder and every folder above it up
to the nearest `.git`, plus the main checkout when that `.git` is a worktree pointer (so a sibling
task worktree or a project subfolder works; outside a repository only the session's folder). A fresh
run is the one whose `.checkpoint/_started_at` appeared after the command; `--resume[=slug]` takes
the run with new checkpoint activity, else the newest unsealed or aborted run (or that slug), and
ignores the seal of the attempt it continues. A run under the session's own folders wins over a
sibling worktree's, and a bare `--resume` takes another worktree's run only if it moved since the
command: name an older one with `--resume=<slug>`.
It only reads files.

## Install

```
/plugin install sdlc-status@agentic-sdlc
```

## Upgrading a running session

```
claude plugin update sdlc-status@agentic-sdlc
```

Then run `/reload-plugins` in the session. The new version attaches to a run that is already going.

Requires the `sdlc` plugin. Decision record: `.brain/decisions/ADR-0050-sdlc-status-band-mod.md`.

## Develop

```
claude plugin validate plugins/sdlc-status
claude plugin test plugins/sdlc-status
```
