---
source: ADR-0044
---

# Docs repo in parallel worktrees

> Mechanics of the capability decided in
> [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] (decision numbers D1-D36 refer to
> it). The run itself is described in [[architecture/pipeline-orchestrator]]. Opt-in: nothing here
> applies unless `docs_repo` is set in `.sdlc/sdlc.local.yaml`.

## Layout

```
<project>/                      main checkout, never touched by land (D3)
  .worktrees/                   worktrees_dir, git-ignored (D6)
    <branch-dir>/               task worktree, one per branch; feat/login -> feat-login
      <docs path>/              real submodule checkout, own docs branch
      docs/plans/<slug>/        plain git-ignored run directory (D31)
    _integration/               detached at <remote>/<base_branch>, used only by land (D3)
  <git-common-dir>/
    sdlc-merge.lock             global lock (D8)
    sdlc/land/<encodeURIComponent(branch)>.json  machine state, SSOT (D17)
    sdlc/land/<encodeURIComponent(branch)>.md    handoff render (D16)
```

The tool is `plugins/sdlc/tools/land/cli.mjs` with verbs `setup | mark | land | status | abandon |
cleanup | doctor | archive | migrate-runs`. `/sdlc:land` fronts the user-facing ones (D25).

## Setup and adopt

- `setup` sets `extensions.worktreeConfig=true` in the repository config (persistent, shared by all
  worktrees) so each worktree keeps its own `submodule.<name>.ignore`. Config is read from the main
  checkout only.
- Refused, on create and on `--adopt`: a branch equal to the docs main branch, to `base_branch`, or
  named `_integration` (the integration worktree directory). `--from` must not start with `-`.
- New branches are created with `--no-track`: a bare `git push` must never target the base branch.
- Re-setup of a branch is allowed only once its state is `cleaned` or `abandoned` (R11). The new
  state keeps the replaced one in `previous_attempts` (stage, runs, pr, history, created_at,
  updated_at), so `status --all` history survives; no extra `.json` is written.
- When the branch of a `cleaned`/`abandoned` state still exists locally (abandon keeps it), re-setup
  reuses it (`worktree add <wt> <branch>`, commits kept) with a warning; `--from` then is refused.
  A failed setup deletes only a branch that setup itself created.
- `--adopt` unsets an upstream that is `<remote>/<base_branch>` or `<remote>/<docs main>` and warns, after the state is written (a failed unset is only a warning);
  other upstreams are kept. `setup` fetches only for the default base or a `--from <remote>/...`,
  so a local `--from` skips the code-repo fetch. The docs submodule is still cloned from its URL,
  so setup still needs that remote.
- Doctor reports a `.stale` file whose recorded holder is a live process as `parked-live-lock` (only when the parking pid in the file name is dead on this host; a live one is an in-flight claim and is left alone)
  (error, never swept), and never offers an overlapping submodule path as `docs_repo.path`.
- The state records `pr: null` and `docs_branch_pushed: false` up front. `docs_path` is stored
  relative to `worktree`; the CLI prints it absolute.
- `mark <branch> in-progress` from a local `failed` goes `failed -> awaiting-decision ->
  in-progress` (two history entries); re-marking the current stage is a no-op success.
- Doctor lock findings: `lock-held` (ok, live holder), `stale-lock` (dead pid on this host, with a
  release fix), `lock-unreadable` (warn, manual removal).

## Stage machine (D18, D21)

```
setup -> in-progress -> docs-committed -> pr-open -> awaiting-decision
   awaiting-decision -> landing:docs-merged-local
                        -> landing:code-merged-local
                        -> landing:gitlink-bumped
                        -> docs-pushed -> code-pushed -> landed -> cleaned

entry edges:
  awaiting-decision          ->  landing:code-merged-local  (no docs changes: skip the docs merge)
  in-progress                ->  awaiting-decision | pr-open (runs that commit no docs)

skip edges:
  landing:docs-merged-local  ->  landing:gitlink-bumped   (docs-only: no code to merge)
  landing:code-merged-local  ->  code-pushed              (no docs changes: no bump, no docs push)

abandon:
  setup, in-progress, docs-committed, pr-open, awaiting-decision,
  landing:docs-merged-local, landing:code-merged-local, landing:gitlink-bumped  ->  abandoned
                              (nothing is pushed before docs-pushed, so a crashed land can be abandoned)
  failed -> abandoned only when failed_at is a local landing stage

side states:
  failed      (failed_at, reason, next_action)   local failed -> awaiting-decision
  abandoned
```

New runs are allowed while the stage is in `setup .. awaiting-decision`, or `failed` with a local
`failed_at`. From `docs-pushed` on only `land` continues; after `landed` the branch is closed.

`failed` is entered only from stages whose edges allow it, and `failed_at` must equal the stage
being left; an explicit different value throws. Leaving `failed` is constrained by `failed_at`. Resume is allowed only
to `failed_at` itself or to one of its successors in the machine; a local `failed_at` may also
restart at `landing:docs-merged-local` or `landing:code-merged-local`. Anything else (for example
`failed@landing:docs-merged-local -> code-pushed`) is rejected, so docs always push first (D9).
`failed -> awaiting-decision` and `failed -> abandoned` are allowed only from a local `failed_at`.

Project context (state directory, lock, main root) climbs from the cwd's toplevel through
superprojects and stops at the first toplevel whose own or main-worktree root contains `.sdlc/`; with
none found it uses the cwd's own toplevel. A docs repo that commits its own `.sdlc/` therefore stops the climb at the submodule. It therefore resolves from the superproject when a verb
runs inside the docs submodule, but never escapes into an outer repo that merely embeds the project, and `list` of state files reports unreadable files as
`corrupt` entries instead of failing.

## Abandon and cleanup (D7, D14, R33, R35-R37)

- `abandon` is allowed wherever the stage machine permits `-> abandoned` (R35); the transition
  check runs before any side effect. Both verbs hold the merge lock for their whole run (busy exits
  3 with the holder); `land` calls the lock-free forms (`cleanupBranch(..., {locked: true})`).
- Before removing the worktree, `abandon` fetches the docs remote in `<wt>/<docs path>` and, if the
  docs branch has commits on no `<remote>/*` ref, runs `push -u` and sets `docs_branch_pushed`.
  A failed push refuses with worktree and state untouched unless `--discard-docs` (warning). A
  missing worktree or docs checkout skips the push with a warning. The code branch is never deleted.
- Before removing, `abandon` also refuses (listing the paths) uncommitted changes in the docs
  checkout or the code worktree, and docs HEAD commits that are detached or off `<branch>` and on no
  remote ref; `--discard-docs` overrides each with a warning. `--keep-worktree` skips these guards.
  A missing docs branch ref warns. The ahead-check runs even if `docs_branch_pushed` is already true.
- An adopted worktree is never removed by either verb (R36): a warning names it, and `cleanup`
  keeps the code branch while it is still checked out there.
- `cleanup` needs `landed`, fetches, and refuses unless the branch is an ancestor of
  `<remote>/<base>` (nothing removed). It then removes the worktree and branch, deletes
  `refs/sdlc/land/<key>` in the integration docs repo if present, and deletes the remote docs
  branch only when `docs_branch_pushed` (failure is a warning), ending in `cleaned`.
- Re-setup (R33): a reused kept code branch loses an upstream that points at base or docs main; when
  the replaced state had `docs_branch_pushed`, the docs branch is recreated from `<remote>/<branch>`.

## Landing sequence (D3, D7, D9, D4)

1. **Preconditions.** No unsealed run in the worktree (D23). Take the lock (D8).
2. **Docs merge, local.** In `_integration`, fetch the docs branch from `<wt>/<docs path>` (D7) and
   merge it into the docs `main_branch` of the integration worktree's submodule. Stage
   `landing:docs-merged-local`. Zero commits ahead means skip this and the bump.
3. **Code merge, local.** Merge the code branch into the detached integration HEAD. Before the
   merge, **neutralise the gitlink** (D4): any gitlink change the branch carries is discarded, so
   the branch can never move the pointer. Stage `landing:code-merged-local`.
4. **Gitlink bump.** The integration worktree records the new docs commit as the gitlink. Stage
   `landing:gitlink-bumped`.
5. **Push, only when 2-4 are clean.** Docs `main` first (`docs-pushed`), then code with
   `HEAD:<branch>` (`code-pushed`). A rejected code push gets one retry: fetch, re-merge, re-bump,
   push. If that also fails the state is `failed` with `failed_at: docs-pushed`; a rerun of `land`
   resumes there without re-merging docs.
6. **Finish.** `landed`; update the archived `run.md` status (D33); clean up the worktree and
   branches unless `--keep` (D14), reaching `cleaned`. Release the lock.

`land` is idempotent and resumes from the last completed stage. There are no revert commits.

A PR `MERGED` outside `land` while the stage is below `landed` derives `pr-merged-externally`; the
next action is `land --docs-only` (D19).

## Lock (D8)

`<git-common-dir>/sdlc-merge.lock`, created atomically, holding `{pid, host, branch, started_at}`.
`acquireLock` returns the release function, which removes the lock only while it is still the
caller's; `releaseStaleLock(commonDir)` is the only other removal path and refuses a live holder.
Busy means fail fast with the holder named and exit `3`; `--wait <sec>` retries. A dead
pid on the same host is auto-released; any other stale case is left to a human. Non-finite or
negative `waitSec` / `pollMs` fall back to 0 / the default, so a wait never runs forever.

Stale reclaim is serialised by a reclaim mutex, `sdlc-merge.lock.reclaim`, created with `wx` and
holding `{pid, host, started_at}`. Only its holder may judge a lock stale, rename-claim it and remove
it; a process that finds the mutex taken treats the lock as busy for that attempt and retries within
`waitSec`. The mutex is always removed in `finally`, and `release` still checks ownership. A reclaim
takes milliseconds, so a mutex whose file mtime (real clock, not the JSON `started_at`) is older than
10 s is abandoned, whatever its content, and is cleared by rename-claim, then a content and mtime
re-check of the claimed file (rename keeps mtime). Immediately before it rename-claims a stale lock
the holder re-verifies that the mutex still holds exactly the string it wrote, and aborts as busy if
not (a stalled holder whose mutex was cleared). A claimed file that fails the re-check is linked
back; if the link hits `EEXIST` (someone created a new file in the gap) the claimed file is never
deleted but left as `<lock>.<pid>.stale`, and the attempt is busy. `/sdlc:doctor` will sweep such
`.stale` leftovers (a later task).

Remaining windows, all needing a holder stalled for more than 10 s plus a precisely timed racer:
the gap between the stat and the rename when an abandoned mutex is cleared, and the gap between the
mutex re-check and the rename-claim of the lock. The first can at worst leave a `.stale` copy. The
second is not harmless: a holder stalled more than 10 s there, combined with a racer that creates a
lock in the microsecond put-back gap, can leave two processes that both believe they hold the lock.
The parked holder's file is kept as `<lock>.<pid>.stale`, never deleted, and its `release` will not
remove the other holder's lock (it checks pid and `started_at`). The land verbs are meant to bound
this by re-reading the lock (pid + `started_at`) before each push step; that fencing check is
planned for the `land` task and is not implemented yet (backlog K3-e).

## State and handoff (D16, D17, D20)

The JSON state file is the only source of truth: stage, `runs: [slug...]`, `failed_at`, `reason`,
`next_action`, PR facts. The `status` table and the per-branch handoff markdown are renders of it.
Both live in the git common dir, so they survive worktree removal and `status --all` doubles as
history. The handoff is shown at the end of a run (before the land question), after every `land` and
`abandon`, and on demand. PR state comes from `gh pr view`; no `gh` or no network yields `UNKNOWN`.

## Run records and the archive (D30-D35)

Living docs ride the docs branch and land with the code. Run records do not: on seal,
`land archive <slug>` copies the run directory to `<docs_repo.path>/<runs_archive>/<date>-<slug>/`,
commits straight onto the docs main branch in the integration worktree and pushes, under the lock
with one retry. `run.md` carries the flat Dataview frontmatter and the session-recorder note. No
shared append-only files remain; `_journal.md` and `_index.md` become Dataview queries.
`/sdlc:report` and `/sdlc:aar` read the archive after a `fetch`, deduplicated by slug.

## Config (D12)

```yaml
docs_repo:
  path: docs-vault          # submodule path; never equal to, above or below docs/plans
  main_branch: main
  remote: origin
worktrees_dir: .worktrees   # must be git-ignored
base_branch: develop        # default: origin/HEAD
```

`runs_archive` (default `sdlc/runs`) is added with the run archive and is not yet a known key.

The feature is active only when `docs_repo` is present. When `base_branch` is unset and
`refs/remotes/<remote>/HEAD` is missing, it defaults to `main` with a warning. In a managed worktree the old worktree
guard is off and the orchestrator prints the docs-repo rules (D13).

## Exit codes

Every verb supports `--json` (one JSON object on stdout). Exit `0` ok, `1` refused or failed with a
reason, `2` usage error, `3` lock busy.

## Failure notes

- git >= 2.38.1 blocks `file://` submodule transport by default; test fixtures pass `-c
  protocol.file.allow=always`, and production `setup` surfaces the git error verbatim with the
  doctor hint. The minimum git version is 2.33.0 (lowest version the probe tests were run on, D26).
- The legacy layout (a `docs/plans` symlink into the docs repo) is blocked by the resolver and
  migrated by `land migrate-runs` after approval via `/sdlc:doctor` (D36).
