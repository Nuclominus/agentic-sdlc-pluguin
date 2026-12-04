---
description: Land, abandon or clean up a feature branch that keeps its docs in the docs repo submodule worktree; show per-branch status and handoff. Deterministic script, no LLM tokens.
argument-hint: "[setup <branch>|status [<branch>]|abandon <branch>|cleanup <branch>|archive [<slug>]|migrate-runs [--from <dir>] [--apply]|<branch>] [--json]"
---

# /sdlc:land

Thin wrapper over the deterministic land CLI (ADR-0044). Run from the project root. Every verb
takes `--json` (one object). Run `land`, `abandon`, `cleanup` and `setup` with `--json` so the
`error` and `holder` fields can be read; run `status` (list form and `--handoff`) in text mode and
show its output as-is.

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" <verb> …
```

## Verbs

| Invocation | Runs |
|---|---|
| `/sdlc:land <branch> [--docs-only] [--accept-docs-rewrite] [--keep] [--wait <sec>]` | `status <branch> --handoff`, confirm, then `land <branch> [flags]`, then `status <branch> --handoff` |
| `/sdlc:land setup <branch> [--from <ref>]` or `setup --adopt <path>` | `setup …` |
| `/sdlc:land status [<branch>] [--all] [--handoff]` | `status …` |
| `/sdlc:land abandon <branch> [--keep-worktree] [--discard-docs] [--discard-changes]` | `abandon …`, then `status <branch> --handoff` |
| `/sdlc:land cleanup <branch>` | `cleanup <branch>` after confirmation |
| `/sdlc:land archive [<slug>] [--wait <sec>]` | `archive [<slug>] [--wait <sec>] --json` |
| `/sdlc:land migrate-runs [--from <dir>] [--apply]` | `migrate-runs [--from <dir>]` (dry run), then `migrate-runs [--from <dir>] --apply --json` only after confirmation |
| `/sdlc:land` (no arguments) | `status` (list form), then ask which branch |

`mark` and `doctor` are not exposed as verbs (the orchestrator and `/sdlc:doctor` own them); the
one `mark` this command runs is the step before landing below. Pass only flags the user typed;
never invent flags. The exceptions: add `--docs-only` to `land` when the handoff's next step names
it, and `--accept-docs-rewrite` when the next step names it and the user gave its own yes (see PR
landing mode).

## Landing a branch

1. Run `status <branch> --handoff` and show it. The first line under `## Where it stands`
   (``Branch `<branch>` is at `<stage>`.``) names the stage. If it exits 1, show its error and stop.
2. Do not offer landing, and never run `mark`, when the stage is `setup`, `in-progress`, `landed`,
   `cleaned` or `abandoned`, or when the handoff lists `Open run(s)` (`land` refuses an unsealed
   run, and a `mark` would leave the run's own stage updates illegal). Point at the handoff's next
   step and stop. If the next step reads `finish /sdlc:land <other> first`, `land` will refuse:
   say so and offer to land `<other>` instead. If it reads `likely blocked: finish /sdlc:land
   <other> first`, say `land` will likely refuse, offer to land `<other>` first, and continue with
   the handoff's `If you insist:` command only when the user insists.
3. Otherwise ask the user to confirm landing. Do not run `land` (or the `mark` below) without a yes.
   In PR landing mode (`Landing mode: pr (…)` in the handoff, see below) say what the yes does: it
   pushes the feature branches, opens the docs PR and merges the code PR, at once if GitHub allows
   it, otherwise through auto-merge once the required reviews and checks pass. Without branch
   protection nothing waits for review, and all three PRs may merge in this one call. With
   `Landing mode: pr-docs-first` say that the yes pushes the feature branches and merges the docs
   PR first (the same way), and only after it merged pins the docs submodule with one commit on
   the code PR and merges that PR; a code PR that is later rejected leaves its docs on the docs
   main branch. In local landing mode (`Landing mode: local` in the
   handoff) say that the yes merges and pushes straight to the code base branch and the docs main
   branch, with no pull requests. When the handoff lists `Config warning:` lines, name each one in
   the question. Only one about `docs_repo.landing` changes the recommendation: the configured
   landing mode is not in effect, so recommend fixing `.sdlc/sdlc.local.yaml` before landing.
4. If the stage is `docs-committed` or `pr-open`, first run
   `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> awaiting-decision --json`; `land`
   accepts only `awaiting-decision` and the landing stages. If `mark` exits non-zero, show its
   `error` and stop.
5. Run `land <branch>` with the flags the user passed, plus `--docs-only` when the handoff's next
   step names it, and `--accept-docs-rewrite` only after its own yes (see PR landing mode).
6. Show `status <branch> --handoff` again, whether `land` succeeded or failed.

## PR landing mode

With `landing.mode: pr` in `.sdlc/sdlc.local.yaml` (ADR-0048), `land` never pushes to the code base
branch or the docs main branch. It lands through three pull requests, code first: the code PR (the
pipeline opened it), then a docs PR into the docs main branch, then a small bump PR that points the
docs submodule at the docs main tip. The stages are `pr:code-merging`, `pr:docs-merging` and
`pr:bump-merging`.

- Each `land` call advances as far as merged PRs allow and exits `0` while a PR waits for review or
  checks. The JSON `waiting` field names that PR (`kind`, `number`, `url`). Tell the user which PR
  it waits on and that they run `/sdlc:land <branch>` again after it merges; never poll, and never
  merge a PR yourself.
- On a branch already at a `pr:*` stage, the confirmation in step 3 covers continuing the land.
  When the handoff's next step reads `wait for … PR #<n> to merge …`, show it and stop: running
  `land` now only reports the same wait.
- `--docs-only` is refused in this mode. `--accept-docs-rewrite` is for when the handoff's next step
  names it (the docs branch was rewritten after a closed docs PR). Show that next step in full and
  ask a separate yes ("accept the rewritten docs branch? land then follows it, and commits it no
  longer has are dropped") before adding the flag. `land` then lists the dropped docs commits, which
  you show verbatim.
- `abandon` works only while the code PR is not merged (`pr:code-merging`) and the docs PR is not
  merged either; it turns off auto-merge and closes the docs PR, and leaves the code PR open with a
  warning. From `pr:docs-merging` on, only `land` continues.
- `gh` must be installed and authenticated; `/sdlc:doctor` checks it (`gh-auth`).

## PR docs-first landing mode

With `landing.mode: pr-docs-first` (ADR-0049), `land` lands through two pull requests, docs first:
the docs PR into the docs main branch, then one commit `chore: pin docs submodule at <sha>` pushed
onto the existing code PR's branch, which moves the gitlink to the docs merge; then the code PR
merges carrying the code and the pin. There is no bump PR. The stages are
`docs-first:docs-merging`, `docs-first:pin-pushed` and `docs-first:code-merging`.

- The waiting, `--docs-only`, `--accept-docs-rewrite` and `gh` rules of PR landing mode apply. The
  `waiting` field's `kind` is `docs` or `code`.
- `land` refuses before it pushes anything when the code PR is missing, closed or targets another
  branch, and when that happens later it fails before merging the docs PR and turns off its
  auto-merge. That check runs only when `land` runs: once auto-merge is on, GitHub may still merge
  the docs PR after the code PR is closed (`/sdlc:doctor` reports it as `landing-pr-closed`, and
  `status` tells you to reopen or retarget the code PR).
- `land` also refuses to merge the docs PR when the base branch points the docs submodule off the
  docs main branch: the pin could not follow. Point it at a docs main commit first.
- The pin is built on the code PR's head. Local commits the PR does not carry are refused, never
  pushed with the pin: push them yourself so they are reviewed, or drop them.
- Pushing the pin re-runs the code PR's checks. If the base branch moved the gitlink meanwhile,
  `land` rebuilds the pin (merging the base into the branch when it must) on its next call.
- With `merge_method: squash` the pin is squashed into the code commit; that is expected.
- A code PR merged into a branch other than the base branch does not land the branch: open a new
  pull request from the branch into the base branch and run `land` again (it follows the new PR,
  open or already merged), or abandon. A closed code PR with a newer one from the same branch is
  followed the same way. Both hold in `pr` mode too, and `abandon` is refused once any code PR from
  the branch merged into the base branch.
- `abandon` works at every docs-first stage while the code PR is not merged. It cannot un-merge a
  docs PR that already merged: show its warning, which points at a revert on the docs main branch.

## Abandon and cleanup

- `--discard-docs` and `--discard-changes` permanently discard work. When the user passed either,
  state exactly what will be discarded (the docs branch commits and/or uncommitted worktree
  changes of `<branch>`) and require an explicit yes in the same turn before running. Never add
  these flags yourself; if `abandon` is refused for unmerged work, show the reason and let the user
  decide.
- After `abandon`, success or failure, show `status <branch> --handoff` again.
- `cleanup` deletes branches: in an interactive session, confirm before running it.

## Retrying the run archive

A sealed run is archived on the docs repo's main branch by `finish` (ADR-0044 D32). When that
cannot happen at once (the integration checkout is not set up yet, the merge lock is busy, the
docs remote is unreachable), the run is stashed in the interim store under the git common dir and
`/sdlc:doctor` reports it as `archive-pending`, with the last error. `archive` with no slug
publishes every stashed run; `archive <slug>` also archives that sealed run of the current
worktree. Both create the integration checkout when it is missing and wait up to `--wait` seconds
(default 30) for the lock. Summarise the JSON: `path`, `drained`, `deferred` and every `warnings`
entry. A refusal naming a `.gitignore` rule means the docs repo ignores the run archive: retrying
cannot help until that rule is changed. The whole run directory is archived (ADR-0047); a warning
naming a symlink or `runs_archive_max_file_mb` says which file stayed out.

## Migrating the legacy run layout

`migrate-runs` moves run records kept inside the docs repo behind a committed `docs/plans` symlink
into the run archive (ADR-0044 D36). Without `--apply` it is a dry run that lists every move and
changes nothing: always run it first and show its output as-is. Then ask for confirmation, naming
the three changes `--apply` makes: one pushed commit on the docs main branch (each run directory moved whole, plus its `run.md`; the rest of the source directory moved beside the archive; the links into it rewritten),
a local unpushed commit on the main checkout's current branch removing the `docs/plans` symlink, and
a submodule checkout in place of each symlinked submodule in clean worktrees. Run `--apply` only on
a yes; add `--apply` yourself only then, and pass `--from` only when the user typed it.

## Exit codes

- `0` ok: for `land`, `abandon`, `cleanup` and `setup`, summarise the JSON for the user (`land`:
  its `steps` and final `stage`; `setup`: `worktree`, `docsPath`, `stage`; `abandon` and `cleanup`:
  `stage`; `archive`: `path`, `drained`, `deferred`; `migrate-runs --apply`: `moves`, `relocations`, `links`, `commit`, `code_commit`, `worktrees.replaced` and
  `worktrees.skipped`, plus every `errors` entry) and list every entry of `warnings` verbatim (a `cleanup refused:` warning from `land`
  appears only there). For `status`, show the output. In PR landing mode a `land` that exits `0`
  with a `waiting` field has not landed yet: say which PR it waits on.
- `1` refused or failed: show `error`. A land failure ends `error` with a `next:` line (if present,
  it is the next step); a refusal has none. The handoff shown afterwards carries the last failure
  and its next step.
- `2` usage error: show the usage line (under `--json` it comes back in `error`).
- `3` lock busy: read `holder.branch`, `holder.pid`, `holder.host`, `holder.started_at` from the
  JSON and show them. For `land` and `migrate-runs`, suggest `--wait <sec>`; `abandon` and
  `cleanup` take no `--wait`, so suggest running them again once the holder is done.

## Non-interactive sessions

In a headless run or a subagent never block on a question. Print the exact commands this command
would run, in order, and stop. Never pass `--discard-docs`, `--discard-changes` or `migrate-runs --apply`.
