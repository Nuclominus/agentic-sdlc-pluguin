---
description: Land, abandon or clean up a feature branch that keeps its docs in the docs repo submodule worktree; show per-branch status and handoff. Deterministic script, no LLM tokens.
argument-hint: "[setup <branch>|status [<branch>]|abandon <branch>|cleanup <branch>|<branch>] [--json]"
---

# /sdlc:land

Thin wrapper over the deterministic land CLI (ADR-0044). Run from the project root. Every verb
takes `--json` (one object); relay the script output, do not paraphrase it away.

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" <verb> …
```

## Verbs

| Invocation | Runs |
|---|---|
| `/sdlc:land <branch> [--docs-only] [--keep] [--wait <sec>]` | `status <branch> --handoff`, confirm, then `land <branch> [flags]`, then `status <branch> --handoff` |
| `/sdlc:land setup <branch> [--from <ref>]` or `setup --adopt <path>` | `setup …` |
| `/sdlc:land status [<branch>] [--all] [--handoff]` | `status …` |
| `/sdlc:land abandon <branch> [--keep-worktree] [--discard-docs] [--discard-changes]` | `abandon …`, then `status <branch> --handoff` |
| `/sdlc:land cleanup <branch>` | `cleanup <branch>` after confirmation |
| `/sdlc:land` (no arguments) | `status` (list form), then ask which branch |

`mark` and `doctor` are not exposed here (the orchestrator and `/sdlc:doctor` own them). Pass only
flags the user typed; never invent flags.

## Landing a branch

1. Run `status <branch> --handoff` and show it.
2. Ask the user to confirm landing. Do not run `land` without a yes.
3. Run `land <branch>` with the flags the user passed.
4. Show `status <branch> --handoff` again, whether `land` succeeded or failed.

## Abandon and cleanup

- `--discard-docs` and `--discard-changes` permanently discard work. When the user passed either,
  state exactly what will be discarded (the docs branch commits and/or uncommitted worktree
  changes of `<branch>`) and require an explicit yes in the same turn before running. Never add
  these flags yourself; if `abandon` is refused for unmerged work, show the reason and let the user
  decide.
- After `abandon`, success or failure, show `status <branch> --handoff` again.
- `cleanup` deletes branches: in an interactive session, confirm before running it.

## Exit codes

- `0` ok: show the output.
- `1` refused or failed: show `error`, and `next_action` when present.
- `2` usage error: show the usage line the script printed.
- `3` lock busy: show the holder (branch, pid, host, started_at) and suggest `--wait <sec>`.

## Non-interactive sessions

In a headless run or a subagent never block on a question. Print the exact commands this command
would run, in order, and stop. Never pass `--discard-docs` or `--discard-changes`.
