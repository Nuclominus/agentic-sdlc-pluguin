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
    _integration/               detached at <remote>/<base_branch>, used only by land and archive (D3, D32)
  <git-common-dir>/
    sdlc-merge.lock             global lock (D8)
    sdlc/land/<encodeURIComponent(branch)>.json  machine state, SSOT (D17)
    sdlc/land/<encodeURIComponent(branch)>.md    handoff render (D16)
    sdlc/runs/<encodeURIComponent(branch)>/<slug>/  run records waiting for the next archive
    sdlc/runs/.last-error.json                      last deferral, shown by doctor (archive-pending)
    sdlc/runs-kept/<branch-key>/<run>/              files the archive would not publish (archive-kept)
  <docs path>/<runs_archive>/<YYYY-MM-DD>-<slug>/   on docs main: archived run + run.md (D32, D33)
```

The tool is `plugins/sdlc/tools/land/cli.mjs` with verbs `setup | mark | land | status | abandon |
cleanup | doctor | archive | migrate-runs`. `/sdlc:land` fronts the user-facing ones (D25).

## Setup and adopt

- `setup` sets `extensions.worktreeConfig=true` in the repository config (persistent, shared by all
  worktrees) so each worktree keeps its own `submodule.<name>.ignore`. Config is read from the main
  checkout only.
- Refused, on create and on `--adopt`: a branch equal to the docs main branch, to `base_branch`, or
  named `_integration` (the integration worktree directory). `--from` must not start with `-`.
  `--adopt` also refuses the path `<main root>/<worktrees_dir>/_integration` (R52).
- Refused, on create and on `--adopt`, unless `docs/plans` is git-ignored (R43, D31). Doctor
  reports it as `plans-not-ignored` (error, fix `/docs/plans/`), and `/sdlc:init` offers that line
  together with the worktrees line. Loss guards that find untracked paths under `docs/plans` say to
  ignore them (D31), not to commit them. After creating or reusing a worktree, setup warns when
  `docs/plans` is not ignored inside it (R48), which happens with an old `--from` or a reused
  branch that predates the ignore line.
- New branches are created with `--no-track`: a bare `git push` must never target the base branch.
- Re-setup of a branch is allowed only once its state is `cleaned` or `abandoned` (R11). The new
  state keeps the replaced one in `previous_attempts` (stage, runs, pr, docs_branch_pushed, history,
  created_at, updated_at), so `status --all` history survives; no extra `.json` is written.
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

## Abandon and cleanup (D7, D14, R33, R35-R37, R42, R44)

- **D7 and D14 in short.** The docs branch never reaches the docs remote through `land`: land
  fetches it locally from `<wt>/<docs path>` into the integration worktree (D7). Only `abandon`
  pushes it, so unmerged docs work survives the worktree. `land` removes its own worktree and
  branches unless `--keep`; `abandon` never deletes unmerged, unpushed docs work without
  `--discard-docs` (D14). The bullets below are the mechanics.
- `abandon` is allowed wherever the stage machine permits `-> abandoned` (R35); the transition
  check runs before any side effect. Both verbs hold the merge lock for their whole run (busy exits
  3 with the holder); `land` calls the lock-free forms (`cleanupBranch(..., {locked: true})`).
- Before removing the worktree, `abandon` fetches the docs remote in `<wt>/<docs path>` and, if the
  docs branch has commits on no `<remote>/*` ref, runs `push -u` and sets `docs_branch_pushed`.
  A failed push refuses with worktree and state untouched unless `--discard-docs` (warning). A
  missing worktree or docs checkout skips the push with a warning. The code branch is never deleted.
- Before removing, `abandon` also refuses (listing the paths or commits) uncommitted changes in the
  docs checkout or the code worktree; docs HEAD commits that are detached or off `<branch>` and on
  no remote ref; code HEAD commits (detached or on another branch) on neither `<remote>/<base>` nor
  `<branch>`; and, because the docs gitdir is per worktree and dies with it (R42), commits on other
  local docs branches, or local tags absent from `ls-remote --tags <remote>` (R48; a tag the
  remote has never blocks), that are on no `<remote>` ref, and a non-empty docs `stash list`.
  The flags are split (R54): `--discard-docs` overrides only the docs losses (and a failed docs
  push), `--discard-changes` only the code-worktree losses (uncommitted changes, detached or
  off-branch code commits); each override leaves a warning. `--keep-worktree` skips these guards.
  They run before the docs pushes below (R59), so a refused abandon pushes nothing and leaves
  `docs_branch_pushed` as it was.
  A missing docs branch ref warns. The ahead-check runs even if `docs_branch_pushed` is already true.
- **The land ref is never the last copy (R49).** A failed local land can leave the docs branch's
  commits only in `refs/sdlc/land/<key>` of the integration docs repo, for example once the task
  worktree has been removed. Before anything is removed, `abandon` fetches `<remote>` there; if
  `rev-list refs/sdlc/land/<key> --not --remotes=<remote>` is non-empty, it pushes the ref to
  `<remote>/<branch>` and sets `docs_branch_pushed`. A failed fetch or push refuses unless
  `--discard-docs`. Only after that is the ref deleted.
- **Docs already on main (R44, R55).** When the state carries `docs_commit` (a local docs merge)
  or `docs_published`, `abandon` and `mark <branch> in-progress` fetch the docs remote (worktree docs checkout, else the
  integration or main checkout's submodule) and refuse with "docs already on main; only land may
  continue" if either sha is an ancestor of `<remote>/<main_branch>`. `docs_published` exists
  because a later run can overwrite `docs_commit` with a fresh, unpushed merge while an earlier
  merge is already on docs main (R55). Land sets it before every docs push and when it reuses a
  landed docs merge; it is replaced only when the recorded one is not on docs main, and cleared
  only on `landed`. That happens when a docs
  push succeeded on the server but `docs-pushed` was never persisted. A failed fetch refuses as
  "cannot verify". Abandoning there would leave docs on main describing code that never lands.
- `abandon` also deletes `refs/sdlc/land/<key>` in the integration docs repo if present.
- An adopted worktree (`setup --adopt`) is never removed by `abandon`, `cleanup` or `land`'s own
  cleanup (R36): a warning names it, and the code branch is kept while it is still checked out
  there.
- `cleanup` needs `landed`, fetches, and refuses unless the branch is an ancestor of
  `<remote>/<base>` (nothing removed). It also refuses (R39, R41, no override flag, state stays
  `landed`) while a non-adopted worktree holds work that removal would destroy: uncommitted code
  changes; a code HEAD (detached or on another branch) with commits on neither `<remote>/<base>` nor
  `<branch>`; uncommitted or off-branch docs work (`docsLosses`); commits on other local docs
  branches or tags on no `<remote>` ref, or a docs stash (R42); or commits on the docs branch made
  after landing. For the last check it first fetches `<remote>` in the worktree's docs checkout,
  whose remote-tracking refs are stale because land pushed from the integration submodule, then
  looks for `<branch>` commits on no `<remote>/*` ref. A failed fetch refuses as "cannot verify".
  The user commits, pushes or discards by hand and reruns `cleanup`. It then removes the worktree
  and branch, deletes `refs/sdlc/land/<key>` in the integration docs repo if present, and, when
  `docs_branch_pushed`, deletes the remote docs branch only if, after a fetch, it holds no commits
  outside `<remote>/<main_branch>`. The delete uses `--force-with-lease` on the tip it checked.
  Otherwise the branch is kept with a warning, so a commit pushed there after landing survives.
  Cleanup ends in `cleaned`.
- **Run records survive worktree removal (R38, D30).** Both verbs copy
  each `<wt>/docs/plans/<slug>/` of a non-adopted worktree to
  `<git-common-dir>/sdlc/runs/<encodeURIComponent(branch)>/<slug>/` (usually `.git/sdlc/runs/`; keyed
  by branch so the same slug on two branches keeps both, R40) right before removing it, with one warning naming the target. A
  copy of the same run (equal `.checkpoint/_started_at`, else equal telemetry `started_at`) is
  replaced; any other existing target is never overwritten (warning) and the newer record goes to
  the first free `<slug>.<n>` (n = 2, 3, ...) beside it, so a re-setup run with the same slug
  survives (R58). The copy goes to a temporary name in the store and is renamed into place, so a
  replaced copy is removed only after the new one exists. A failed copy refuses before anything is
  removed.
  `land` gets this through `cleanupBranch`. This is a holding area, not a second archive: every
  `land archive` call drains it into the run archive (see below).
- Re-setup (R33, R46): a reused kept code branch loses an upstream that points at base or docs
  main. On re-setup only (a prior state exists), whenever `<remote>/<branch>` exists in the docs
  remote and there is no local docs branch, the docs branch is recreated from it and the new state
  records `docs_branch_pushed: true`. This holds whatever the replaced state's flag said, so
  repeated abandon and re-setup cycles keep the docs work. A fresh branch name, with no prior
  state, whose `<remote>/<branch>` already exists is refused before anything is created (checked
  with `ls-remote` through the main checkout's docs submodule or the configured submodule URL;
  `wireDocs` re-checks after the clone and rolls back). Otherwise a teammate's or a stale docs
  branch would be resumed silently and merged by the next land.

## Landing sequence (D3, D7, D9, D4, R32, R34)

`land <branch> [--docs-only] [--keep] [--wait <sec>]`. Every stage is persisted before the next step.

1. **Preconditions** (checked before the lock and again under it). The stage is `awaiting-decision`,
   `failed`, a `landing:*` stage (a crashed run), `docs-pushed` or `code-pushed`; a `code-pushed`
   resume skips the worktree checks below. No unsealed run in
   `<wt>/docs/plans/*` (D23), no uncommitted or untracked changes in the code worktree (they would be
   left out of the merge, and cleanup would remove them), no code HEAD commits (detached or on
   another branch) outside `<remote>/<base>` and `<branch>`, and no docs work outside the docs branch:
   the docs checkout is clean and its HEAD has no commits outside `<branch>` and `<remote>/*` (the
   superproject's status never shows the submodule, because `ignore=all` is scoped to the worktree,
   and land fetches only `refs/heads/<branch>`). The refusal lists the paths or commits and says to
   commit to the docs branch first; land has no `--discard-docs`. The local code branch exists, and the docs
   branch is available: the docs checkout in the worktree, or `<remote>/<branch>` when
   `docs_branch_pushed` (an adopted worktree that was removed). Then take the lock (D8); busy exits 3.
2. **Integration worktree.** `<worktrees_dir>/_integration` is created once with
   `worktree add --detach` (never a branch) and its docs submodule initialised, then reused. An
   existing `_integration` is used only if `git worktree list --porcelain` of this repository lists
   it as a detached worktree (R52); anything else is refused, and land never runs `checkout --force`
   or `clean` there (failure resets skip it too). Each land
   fetches both repos, detaches the code side at `<remote>/<base>` and the docs side at
   `<remote>/<main_branch>`, and runs `clean -fdx` in those two checkouts only. `--docs-only` is
   refused here unless the branch is already an ancestor of `<remote>/<base>`.
   After the fetch, land refuses (R50, no auto-merge) when `<remote>/<branch>` in the code repo has
   commits the local `<branch>` lacks (for example applied review suggestions), and, when
   `docs_branch_pushed`, when `<remote>/<branch>` in the docs repo has commits the local docs branch
   lacks: "the remote branch has commits your local branch lacks; update it first".
   Under the lock, land also refuses while any other branch is at `docs-pushed` or
   `failed@docs-pushed` (R51, cross-branch D9): its docs are on main without its code, and this
   land's gitlink bump would publish them. The stage alone misses a docs push whose stage was never
   persisted, so after the fetch land also refuses while any other branch whose code is not pushed
   (any stage before `code-pushed`, `landing:gitlink-bumped` and `awaiting-decision` included) has
   a `docs_published` or `docs_commit` that is an ancestor of `<remote>/<main_branch>` (R56). The message says to finish `land <other>` first and
   adds: "if that branch cannot land, resolve its cause (update it from base or remote, retry the
   push); as a last resort a human may edit its state file". Doctor reports such a branch as
   `docs-without-code` (error, fix `land <branch>`) unless it holds the live lock; for the sha rule
   it checks the integration docs repo (else another docs checkout) offline, against the
   remote-tracking ref of the last fetch.
3. **Docs merge, local.** The docs branch is fetched into `refs/sdlc/land/<key>` (D7) and merged
   with `--no-ff` (`Merge docs branch '<branch>'`); the merge sha is kept as `docs_commit`. Stage
   `landing:docs-merged-local`. Zero commits ahead skips this, the bump and the docs push.
4. **Code merge, local** (skipped by `--docs-only`). `Merge branch '<branch>'`. When the branch
   touches the gitlink, the merge runs with `--no-commit` and the gitlink index entry is reset to the
   base commit's before committing (D4), so the branch can never move the pointer. Stage
   `landing:code-merged-local`.
5. **Gitlink bump** (only when docs merged): `chore: bump docs submodule for <branch>`, written with
   `update-index --cacheinfo`. Stage `landing:gitlink-bumped`. The bump is skipped when the base's
   gitlink already contains `docs_commit`, so the pointer never moves backwards.
6. **Push docs** `HEAD:<main_branch>` (`docs-pushed`), skipped if `docs_commit` is already there.
7. **Push code** `HEAD:<base>` (`code-pushed`). A rejected push gets one retry: fetch, detach at the
   new base, redo the code merge, fetch the docs remote, and redo the bump with the already-pushed
   `docs_commit`, then push. The docs fetch lets the bump see a newer gitlink from a landing in
   between, so the pointer never moves backwards. Any `merge-base --is-ancestor` error other than
   "not an ancestor" is a step failure, never read as "no". A second
   rejection is `failed` at the stage being left (`docs-pushed` when docs were pushed).
8. **Finish.** `landed` (clears `last_error`), then `cleanupBranch` under the same lock unless
   `--keep`, reaching `cleaned`. A refused cleanup (for example uncommitted work found on a
   `code-pushed` resume, R39) is exit 0 with the warning `cleanup refused: <reason>; run cleanup
   after resolving`, and the branch stays `landed`.

Stage paths: docs and code `awaiting-decision -> docs-merged-local -> code-merged-local ->
gitlink-bumped -> docs-pushed -> code-pushed -> landed -> cleaned`; no docs changes
`awaiting-decision -> code-merged-local -> code-pushed -> landed`; `--docs-only`
`docs-merged-local -> gitlink-bumped -> docs-pushed -> code-pushed (the bump) -> landed`.

**Failures (R34).** A failure before any `landing:*` stage is persisted (state still
`awaiting-decision` or a local `failed`) never attempts a transition: the integration worktree is
reset and `last_error: {at, step, reason, next_action}` is recorded with the stage unchanged. Once a
`landing:*` stage is persisted, a failure transitions to `failed` (`failed_at` = the stage being
left) with the same `last_error`. A docs conflict is therefore exit 1 with the stage unchanged; a
code conflict after the docs merge is `failed@landing:docs-merged-local`. Nothing is pushed in
either case. A local failure (`failed_at` in the `landing:*` stages) clears `docs_commit` unless
the docs may be on the server: the docs push was attempted in this run, the run reused a
`docs_commit` already on docs main (R53), or the run resumed at `landing:gitlink-bumped` and failed
before it could check docs main (R57; a crashed docs push may have landed, and `docs_published`
may still name an older merge). So `mark in-progress` after an ordinary local failure
needs no network, while the N2 resume (R47) keeps the commit it depends on.

**Fencing (R32).** `acquireLock` returns the exact string it wrote (`raw`); `stillHeld(commonDir,
raw)` is true only while the lock file still holds it. `land` checks it immediately before the docs
push and before every code push attempt; a lost lock pushes nothing and fails with
`merge lock lost before push`, next action `land <branch>`. This closes the residual two-holder
window described under Lock for the push steps.

**Resume.** The state machine decides. A local `failed_at` or a crashed `landing:*` stage restarts
the local landing from step 2. If the stage is `landing:gitlink-bumped` but `docs_commit` is already
on `<remote>/<main_branch>` (the docs push landed but its stage was never persisted), it moves to
`docs-pushed` instead. From any other resumable stage, including `awaiting-decision` after
`mark awaiting-decision` (R47), a `docs_commit` that is already on docs main is reused as the local
docs merge when the docs branch adds nothing new. land goes `landing:docs-merged-local ->
code-merged-local -> gitlink-bumped -> docs-pushed` (no push needed) and bumps to it, so the gitlink
still reaches that docs merge (docs main itself may be further ahead, for example by run-archive
commits). `docs_commit` is never nulled in that case. From `docs-pushed` (or `failed@docs-pushed`) the docs merge and push are
skipped: the code merge and bump are redone on top of `docs_commit` and the code is pushed, so the
docs merge commit appears on docs main exactly once. From `code-pushed` only `landed` (and cleanup)
remain. There are no revert commits.

Seams for tests: `beforeDocsPush`, `beforeCodePush` (called before every code push attempt). The
JSON result is `{branch, stage, pushed: {docs, code}, steps, warnings}`; a failure adds `error`.

A PR `MERGED` outside `land` while the stage is below `landed` derives `pr-merged-externally`; the
next action is `land --docs-only` (D19).

## PR landing mode (ADR-0048)

With `landing.mode: pr` (see [[decisions/ADR-0048-pr-landing-mode]]) `land` never pushes living
docs or code to a main branch. Stages:

```
awaiting-decision -> pr:code-merging -> pr:docs-merging -> pr:bump-merging -> landed
  pr:code-merging  -> landed           (no docs change)
  pr:code-merging  -> pr:bump-merging  (docs PR already merged)
  pr:docs-merging  -> landed           (base gitlink already covers the docs merge)
```

- **One pass per call** (`tools/land/land-pr.mjs`). The merge lock is held only for the pass; `land`
  exits 0 naming the PR it waits for, and the next `land` continues. Up to 12 steps per pass, so a
  repository that merges at once lands in one call.
- **Code step.** Needs an open same-repository code PR from the branch to `base_branch`. A gitlink
  move on the branch is undone with a commit restoring the fork point's value; the feature branch is
  pushed (never the base); the docs branch is pushed and its PR opened for early review; then
  `gh pr merge --auto --<merge_method>`, or a direct merge when auto-merge is disallowed.
- **Merged** means `gh pr view` says `MERGED` and the merged head contains the local tip
  (`headCarries`); `code_merge_commit`/`code_merged_head` and `docs_merge_commit`/`docs_merged_head`
  are recorded. Cleanup and the docs-loss guard accept a squash-merged branch under the same rule.
- **Docs step.** The docs PR's merge is enabled only after the code PR merged. A closed docs PR is
  replaced by a newer same-repository PR for the docs branch, or accepted when the docs tip is on docs
  main; a rewritten docs branch is refused until `land <branch> --accept-docs-rewrite`.
- **Bump step.** A commit on `<remote>/<base_branch>` setting the gitlink to the current docs main
  tip, pushed to `sdlc/bump-docs/<branch>`, with a PR merged by `merge_method`. Bumps are
  monotonic: a bump PR whose base already covers the docs merge is closed as superseded; a
  conflicting one is rebuilt on the moved base.
- **abandon** at `pr:code-merging` asks gh first, refuses once the code PR merged or the docs PR
  merged (`refuseEarlyDocs`; also when no docs checkout or gh cannot tell), and after the loss
  guards turns off auto-merge and closes the docs PR. From `pr:docs-merging` on, only `land` may
  continue. A docs PR merged by hand before its code PR has no supported exit except landing the
  code: `earlyDocsWayOut` names the state file to set to `abandoned` by hand (a revert does not
  help, GitHub keeps the PR merged).
- **status** (#313) names the PR the stage waits on, read live from gh in the code checkout or the
  first real docs repo of `_integration/<path>`, the task worktree and the main checkout. Next
  steps: wait (auto-merge on, checks pending), `/sdlc:land` (merged, auto-merge off, a bump PR not
  `MERGEABLE`, no docs checkout), fix checks / address changes / resolve conflicts, reopen a closed
  PR, or check gh. A failed `pr:*` row follows the live PR only when that removes the failure's
  premise. The handoff adds `Landing mode: pr` and a landing-PRs block.
- **doctor** (#313), pr mode only: `gh-auth` and `landing-pr-closed`. `docs-without-code` skips
  `pr:docs-merging`/`pr:bump-merging` (docs on main are expected there) but fires, once, for a docs
  PR merged before its code PR.
- `--docs-only` is refused in pr mode; `pr-merged-externally` belongs to the local mode. The run
  archive still pushes straight to docs main (D30-D32).
- gh goes through one seam (`tools/land/pr.mjs`, injectable `exec`); the tests drive a fake gh that
  performs real merges into bare remotes whose pre-receive hook rejects any other push to `main`.

## PR docs-first landing mode (ADR-0049)

With `landing.mode: pr-docs-first` (see [[decisions/ADR-0049-pr-docs-first-landing-mode]]) the
branch lands through two PRs, docs first, and the code PR carries the gitlink move. Stages:

```
awaiting-decision -> docs-first:docs-merging -> docs-first:pin-pushed -> docs-first:code-merging -> landed
  awaiting-decision       -> docs-first:pin-pushed    (no docs change, base gitlink behind docs main)
  awaiting-decision       -> docs-first:code-merging  (no docs change, base gitlink covers docs main)
  docs-first:docs-merging -> docs-first:code-merging  (base gitlink already covers the docs merge,
                                                       or the code PR was merged by hand)
```

- **Same engine as pr mode.** The flow lives in `landPrPass` (`tools/land/land-pr.mjs`), dispatched
  by stage; `requestMerge`, `openDocs`, the closed-docs-PR replacement and `--accept-docs-rewrite`
  are shared. `neutraliseGitlink` runs only on the pr path. The state records
  `landing_mode: pr-docs-first` and `pin_target`.
- **Code PR gate.** `findCodePr` refuses a missing, closed, retargeted or foreign code PR before
  anything is pushed; every `docs-first:docs-merging` pass re-checks it (`codeView`) before enabling
  the docs merge and turns the docs PR's auto-merge off when it fails. The same pass refuses
  (`refuseUnpinnableDocs`, step `pin`) while the code PR is open and the base gitlink is neither on
  the docs main branch nor, under `merge_method: merge`, in the docs PR head's history. `status`
  shows a closed or retargeted code PR at this stage instead of the docs PR it would wait on.
- **Pin** (`ensurePin`, idempotent, run on entering the pin and on every `docs-first:code-merging`
  pass). Pin value: the base gitlink when it is at or past the target, the target when it descends
  from the base gitlink, a `pin` failure when they diverged. If the 3-way result of merging the
  branch (fork, base, branch gitlinks) is already that value, nothing is pushed; otherwise a
  `chore: pin docs submodule at <sha>` commit, preceded by a merge of the base into the branch when
  the base moved the gitlink since the fork and the pin differs from it. Pushed without force; the
  local branch follows (fast-forward in the task worktree, else `update-ref`).
- **A code PR merged before the pin** still lands; `land` warns that the base gitlink does not
  include the docs merge. When the merge raced the pin push, the pin recorded in `pin_pushed` is
  recognised as land's own commit and the local branch is moved back (`rewindLocalBranch`), so
  cleanup still finds the branch merged.
- **A code PR merged into another branch** fails (`codeProblem`); `followNewCode` follows a newer
  code PR (open, or merged and carrying the branch tip) from the branch into `base_branch` instead
  of failing when one exists, from
  `codeView` and from `pr` mode's `advanceCode` alike. `abandon` refuses a merge into
  `base_branch`, of the recorded PR or of a replacement (`refuseMergedReplacement`). `status`
  (`heldCodePr`) names the merge, and points at `land` when a replacement exists.
- **abandon** at any `docs-first:*` stage while the code PR is not merged (`retractDocsFirst`): turns
  off auto-merge on the code PR, closes an open docs PR, and warns with a revert pointer when the docs
  PR already merged.
- **status/doctor.** Rows carry `landing` (`local | pr | pr-docs-first`); the handoff prints
  `Landing mode: pr-docs-first (…)` and the docs-first stage chain; `gh-auth` and
  `landing-pr-closed` cover both PR modes; `docs-without-code` never fires for a docs-first branch.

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
deleted but left as `<lock>.<pid>.stale`, and the attempt is busy. `/sdlc:doctor` sweeps such
`.stale` leftovers (shipped in #274 as `land doctor --sweep-stale`: the parking pid must be dead
and the file older than 10 s; a `.stale` still holding a live process's lock is reported as
`parked-live-lock`, never swept).

Remaining windows, all needing a holder stalled for more than 10 s plus a precisely timed racer:
the gap between the stat and the rename when an abandoned mutex is cleared, and the gap between the
mutex re-check and the rename-claim of the lock. The first can at worst leave a `.stale` copy. The
second is not harmless: a holder stalled more than 10 s there, combined with a racer that creates a
lock in the microsecond put-back gap, can leave two processes that both believe they hold the lock.
The parked holder's file is kept as `<lock>.<pid>.stale`, never deleted, and its `release` will not
remove the other holder's lock (it checks pid and `started_at`). `land` bounds
this by fencing each push with `stillHeld` (see the landing sequence, R32).

## State and handoff (D16, D17, D20)

| Field | Meaning |
| --- | --- |
| `branch` | The code branch name; also the docs branch name. |
| `stage` | The current stage (see the stage machine). |
| `worktree` | Absolute path of the task worktree. |
| `docs_path` | Docs submodule path, relative to `worktree`. |
| `adopted` | `true` when setup adopted an existing worktree; it is then never removed. |
| `runs` | Slugs of the runs made on this branch. |
| `pr` | `{url, number}` of the code PR, or `null`. |
| `docs_branch_pushed` | The docs branch exists on the docs remote (pushed by abandon, or restored by setup). |
| `docs_commit` | Sha of the local docs merge prepared by land; resume and R44 rely on it. |
| `docs_published` | Sha that is, or may be, on docs main (set before every docs push and when a landed `docs_commit` is reused); sticky until `landed`, never cleared by R53 (R55). |
| `last_error` | `{at, step, reason, next_action}` of the last failed land; cleared by a successful land. |
| `failed_at`, `reason`, `next_action` | Set only while `stage` is `failed`; `failed_at` is the stage that was left. |
| `previous_attempts` | Summaries of replaced states after a re-setup (stage, runs, pr, docs_branch_pushed, history, timestamps). |
| `history` | Transitions `{from, to, at}` in order. |
| `created_at`, `updated_at` | ISO timestamps of creation and the last write. |

The JSON state file is the only source of truth: stage, `runs: [slug...]`, `failed_at`, `reason`,
`next_action`, PR facts. The `status` table and the per-branch handoff markdown are renders of it.
Both live in the git common dir, so they survive worktree removal and `status --all` doubles as
history. The handoff is shown at the end of a run (before the land question), after every `land` and
`abandon`, and on demand. PR state comes from `gh pr view`; no `gh` or no network yields `UNKNOWN`.

### Status and handoff

`status` renders the state and never fetches. It never writes the state file; `--handoff` writes
only the handoff markdown (`sdlc/land/<key>.md`).

- **Next action by stage.** `setup` and `in-progress`: run the pipeline in the worktree.
  `docs-committed`, `pr-open`, `awaiting-decision` and the landing stages: `/sdlc:land <b>`.
  `landed`: `/sdlc:land cleanup <b>`. `cleaned` and `abandoned`: none. `failed`: its `next_action`.
  Land stores the CLI form (`land <b>`, or prose ending `then land <b>`); the render rewrites only
  that command (at the start or after `then `) to `/sdlc:land <b>`.
- **Landing mode and config warnings** (#317). The handoff names the landing mode: the pr line in
  pr mode, `Landing mode: local (merge and push here, …)` for a branch that can still land locally
  (docs_repo enabled, not `abandoned` or `cleaned`). Every config warning follows as a
  `Config warning:` line, so a nested `landing:` shows before the land question; the land question
  names each one and steers away from landing only for `docs_repo.landing`.
- **Open runs.** An unsealed run (`docs/plans/*/.checkpoint` without `_sealed`) in an existing
  worktree, before `code-pushed`, overrides the next action with `finish or seal run(s) <slugs> in
  <worktree>`. Land refuses it, so the command offers no landing and never runs `mark`.
- **Current `last_error`.** It is current at `failed`, and at `awaiting-decision` when no history
  entry is newer than `last_error.at`; then its `next_action` wins. An older one (a re-run
  happened since) is shown as "Earlier land attempt failed …", and its next step is not used.
- **Mark, then land.** `land` accepts only `awaiting-decision` and the landing stages. At
  `docs-committed` or `pr-open` the `/sdlc:land` command, after the user's yes, runs
  `mark <b> awaiting-decision` and then `land`. It does not offer landing at `setup`,
  `in-progress`, `landed`, `cleaned` or `abandoned`, or while a run is open.
- **Derived `pr-merged-externally`.** A merged PR at `docs-committed` through `docs-pushed`
  (for `failed`, its `failed_at`) makes the next action `/sdlc:land <b> --docs-only`, but only
  when `refs/heads/<b>` is already an ancestor of `<remote>/<base_branch>` (offline). That is
  land's own `--docs-only` precondition, so a squash or rebase merge, an old PR found under a
  reused branch name, or a base not fetched since the merge keeps the plain `/sdlc:land <b>`.
  `code-pushed` is excluded because land's own push merges the PR. A `gh` PR that is not the
  stored one is ignored. PRs are matched by number when both numbers are known, otherwise by URL,
  ignoring case and a trailing slash.
- **Blocking branch.** A row at `docs-pushed` carries "docs already on main, code not landed —
  blocks other lands; abandon is closed". Every other row whose next action is a land gets
  `finish /sdlc:land <b> first`, a likely blocker included: land's overlap check refuses any branch
  while another sits at `docs-pushed`. A row with code not pushed and `docs_published` set is only a
  likely blocker, because `docs_published` is set before the push. Its note says the docs *may*
  be on main and abandon *may* be refused. The other rows get `likely blocked: finish /sdlc:land
  <b> first` plus an `If you insist:` land command. Both are offline guesses; land's overlap check
  verifies the sha against docs main.
- **`gh`.** Each call has a 10 s timeout and a 16 MB output buffer, and any spawn error gives
  `UNKNOWN`. After a missing `gh` (ENOENT) or a timeout, no other row in the same `status` calls
  `gh`. A branch named like a PR number (`123`, `#12`) is not queried, since `gh pr view` would read
  it as one; its PR state is `UNKNOWN` with that reason. The stored `pr` ref is kept as `pr_ref`, and its URL is shown even when no live status
  was queried.
- **Corrupt state.** A state file that is not JSON, not an object, has no `branch`, an unknown
  `stage`, or non-list `runs`/`history` is listed as corrupt (with a `/sdlc:doctor` hint), never
  thrown. `status <b>` names a corrupt file for `<b>` instead of reporting no state. Every verb
  reads state through the same check, so `land`, `mark`, `abandon` and `setup` refuse such a file
  (naming it) rather than treating it as absent or overwriting it.
- **Handoff.** It shows `last_error` (step, reason, next step) whenever present. The reason is
  left out when a `failed` stage already shows the same one. It also shows open runs, the lock
  line (with `stale`, or "lock file unreadable" for a corrupt lock file), and `(removed)` after a
  worktree path that no longer exists. `docs↑` counts `refs/heads/<b>` against
  `<remote>/<main_branch>` in the task's docs checkout and is blank from `docs-pushed` on.
  Text-mode `status <b> --handoff` ends with a `handoff: <absolute path>` line, which is not
  written to the file.

## Run records and the archive (D30-D35)

Living docs ride the docs branch and land with the code. Run records do not: on seal,
`land archive <slug>` copies the run directory to `<docs_repo.path>/<runs_archive>/<date>-<slug>/`,
commits straight onto the docs main branch in the integration worktree and pushes, under the lock
with one retry. `run.md` carries the flat Dataview frontmatter and the session-recorder note. No
shared append-only files remain; `_journal.md` and `_index.md` become Dataview queries.
`/sdlc:report` and `/sdlc:aar` read the archive after a `fetch` (one `git cat-file --batch` for
every run's `_telemetry.json` and `run.md`), deduplicated by slug + `started_at`. For `report <slug>` and `aar`, several archived runs of one
slug resolve to this clone's (branch and, when known, `started_at` from the land state and the
interim store), else to the latest, with a note naming its branch and date (R87). To render an
archived run, `report` materialises it under `<tmpdir>/sdlc-archived-run/<hash>/` only when that
base is a real directory owned by the current user with no group/other access (a `0755` base of
ours is tightened to `0700`; a writable or foreign one is never used); otherwise it uses a fresh
`mkdtemp` dir, and files are written with `wx` (R85).

The D33 frontmatter keys are `slug, branch, date, status, stack, workflow, phases, cost_usd,
wall_clock_seconds, pr_url, change_note`, plus `started_at` (R83), the run's identity for
placement and status flips, and `policy` (the orchestration policy, `null` for `standard`;
[[decisions/ADR-0045-orchestration-policies]], #291), which the journal table shows as a column. `status` is one of `sealed`, `landed`, `abandoned`, or `migrated` (a
legacy run moved by `migrate-runs`, D36).

### Archive mechanics (R74)

- **Who calls it.** `run/cli.mjs finish` calls `archiveRun` after the seal marker is written, when
  the run lives at `<root>/docs/plans/<slug>` and docs_repo is enabled. It is best-effort: a
  failure is a `WARN:` line and the run stays sealed. In docs_repo mode the session-recorder writes
  `docs/plans/<slug>/_note.md` and calls `land archive <slug> --quick` again, which picks the note
  into `run.md`. Outside docs_repo it still appends `docs/plans/_journal.md`.
- **Unattended callers never block (R83 I4).** `finish` (also when the Stop hook seals) and the
  session-recorder run inside ~120 s tool limits, so they archive in quick mode: no lock wait, and
  when `_integration` or its docs checkout does not exist yet, no first-time creation. Either case
  stashes the run in the interim store and returns; `/sdlc:land archive` or the next archive drains
  it. A deferral records `{at, error}` in `<git-common-dir>/sdlc/runs/.last-error.json` (removed by
  the next successful archive), and `/sdlc:doctor` reports waiting runs as `archive-pending` with
  the count, the oldest and that error. The orchestrator's Step 5b and the recorder's archive call
  use a 600 s Bash timeout.
- **Unattended git env (R78, R83 I1).** Network git calls made without a user at the keyboard
  (archive fetch/push, the report/aar archive read, migrate-runs) run with `GIT_TERMINAL_PROMPT=0`,
  `GCM_INTERACTIVE=never` (a configured `GIT_ASKPASS` is kept: Codespaces and VS Code use
  non-interactive helpers there) and a timeout (20 s; 300 s only for a clone or submodule init;
  unattended archive commits also get 20 s so a hook or signing prompt cannot hold the lock, R87). Ssh is made
  non-interactive without replacing the user's own command, built per call in the repo it runs in:
  an existing `GIT_SSH_COMMAND` gets ` -o BatchMode=yes` appended; else `core.sshCommand` (a
  multi-identity setup) becomes `GIT_SSH_COMMAND` with the same suffix; else a set `GIT_SSH` is left
  alone (prompt off and the timeout still apply); else `ssh -o BatchMode=yes`. A plink-style command
  (`plink`/`tortoiseplink` basename, or `ssh.variant=plink`) is left exactly as set, since plink
  rejects `-o`. `core.sshCommand` is read in the repo the call runs in, so for docs calls it must be
  set globally or in the docs submodule's own config (R86).
- **Where.** Under the merge lock (30 s wait, none in quick mode), `prepareDocsIntegration` resets
  only the `_integration` docs checkout to detached `<remote>/<main_branch>`; the code side is
  land's (no code fetch or reset, unless `_integration` must be created and the base ref is
  missing). Every regular file of the run directory, at any depth and of any type (HTML reports,
  screenshots, test evidence), is copied to `<runs_archive>/<YYYY-MM-DD>-<slug>/` (date from
  `_telemetry.json` `started_at`, else `.checkpoint/_started_at`, else today), `run.md` is written
  beside them, and exactly those files are staged without `-f`
  ([[decisions/ADR-0047-archive-the-whole-run-dir]]). A path with a segment starting with `.`
  (`.checkpoint/`, `.DS_Store`) stays out, a symlink is never followed (a warning each), and a file
  over `runs_archive_max_file_mb` (default 10, `0` = no limit; never `run.md` or `_telemetry.json`)
  stays out with a warning. From an interim copy, the oversized files, the dot paths (except
  `.checkpoint/`, `.DS_Store`) and the symlinks (kept as symlinks) go to `runs-kept/`. The
  generated block of `run.md` lists the artifacts: top-level files as links, each subdirectory as
  one line with its file count. Before any write,
  `git check-ignore -v` checks every file to place: when the docs repo ignores `run.md` or
  `_telemetry.json` (the directory itself included), archive refuses naming the rule and does not
  stash (only the caller's own run refuses the call: a blocked interim item, by an ignored path or
  any placement error, is skipped with its own warning, left in the store and recorded in
  `.last-error.json`, while the other runs archive; `check-ignore --stdin -z -v` keeps non-ASCII
  names exact, R90; an interim directory with no `_telemetry.json` and no `.checkpoint/_started_at`
  is not a run: a drain moves it to `runs-kept/` or removes it when empty, and `docs/plans/rollup/`
  is never stashed, R91) (a deferral would loop forever, and a partial copy without telemetry used to spawn
  `<slug>.2` dirs); any other ignored file is left out with a warning (R75, R83), and when it comes
  from an interim copy it is moved to `<git-common-dir>/sdlc/runs-kept/<branch-key>/<run>/` before
  the copy is removed (not counted by `archive-pending`, R87). Every path component from the docs
  checkout down to the archive and to `_journal.md` is checked with `lstat`/`realpath`: a committed
  symlink refuses the archive (recorded in `.last-error.json`, not deferred), so nothing is written
  outside the checkout (R87). The
  commit is pushed to `<main_branch>` after a `stillHeld` fence. A rejected push fetches, resets
  and redoes the copy once. The user's checkout is never touched. On a failure the docs checkout is
  reset only when `_integration` is this repository's detached worktree (D14) and the lock was not
  lost; after a lost lock the new holder owns it (R76).
- **Never overwrite what the archive does not own (R83 I2).** The target directory is never
  removed. Re-archiving overwrites only the files the run publishes and regenerates `run.md`'s
  generated frontmatter keys and the body block between `<!-- sdlc-run:begin … -->` and
  `<!-- sdlc-run:end -->`; other frontmatter keys, text outside the markers and every other file
  (a teammate's notes, a migrated run's `report.html` or `.checkpoint/`) survive. After each archive the
  local run dir records `.checkpoint/_archived.manifest` (not `.json`, so resume never reads it as a unit checkpoint; sha256 of every published file). An interim
  copy of an archived run then brings every run file that is new to the archive or changed
  locally since that record (an `_aar.md` written later reaches the archive at land), and leaves a
  file the run did not change alone, so a teammate's edit of it survives. A drain that publishes a
  run whose worktree copy still exists (same `started_at`) writes the record there too; a failed
  record write is a warning. Without a record, new files and the note are brought, and a file that
  differs from the archived one is copied to `runs-kept/` with a warning instead of overwriting or
  dropping either version (R88); `/sdlc:doctor` reports kept files as `archive-kept` (count, path). The copy is removed only after the push, by inode re-check,
  rename to a `.old-*` name, then delete (R87). An unchanged run commits nothing. A copy at the
  target is used only when it is provably the same run: `run.md`'s `started_at` (else the archived
  telemetry's) equals the source telemetry's `started_at` (else its `.checkpoint/_started_at`
  anchor as ISO, which is then written to `run.md`); a different or unknown start goes to
  `<date>-<slug>.<n>`. The target is named from the run's slug, never the interim store name, and
  every `<date>-<slug>[.n]` sibling is searched for the same `started_at` first, so a `<slug>.2`
  interim copy of a run already archived reconciles into its directory; stash identity uses the
  same order (telemetry `started_at`, else the anchor), and `/sdlc:report` counts archived copies
  with the same slug and `started_at` once (R90). Dated dirs and files that are symlinks are never
  read or written by placement or a status flip. A re-archive never moves a `landed`/`abandoned`/`migrated` status back to
  `sealed`.
- **Status.** `run.md` starts `sealed`. `land` (after cleanup) and `abandon` call `setRunStatus`
  for the state's `runs`, which rewrites the `status:` line of the branch's archived runs in one
  `docs(runs): mark <slugs> <status>` commit; a failure is a warning in the verb's report. Runs
  match by `run.md`'s `slug`, `branch` and `started_at`, never by the directory name: the
  `started_at` must equal that of a local copy of the branch's run (its worktree's
  `docs/plans/<slug>` or the interim store), so another clone's same-named run or an older run of a
  reused branch name is never flipped. Every later archive call
  retries a missed flip: an archived run still `sealed` whose branch state is past landing and
  lists it in `runs` gets its status in the same commit.
- **One run per commit (R92).** `archiveRun` publishes the caller's own run first, in its own
  commit and push (fence and one retry, as before; a failure there still refuses or defers the
  call). Then each interim run gets its own placement, commit and push, with the integration docs
  checkout reset before each and `stillHeld` re-checked: a placement error, commit-hook rejection
  or push rejection (secret push protection, a pre-receive hook) marks only that run blocked, so it
  stays in the store with `<git-common-dir>/sdlc/runs/<branch-key>/.<run>.error.json` (cleared when
  it publishes), a warning, and a line in doctor's `archive-pending`; the drain goes on with the
  next run. Status flips go in a final small commit (the journal note rides with the first run
  published). Manual recovery: edit or remove the offending file in the blocked copy, or move the
  copy to `runs-kept/`, then `land archive`.
- **CRLF (R91).** `prepareDocsIntegration`/`prepareIntegration` set `core.autocrlf=false` in the
  integration docs checkout (re-reading the index once when they change it), and `run.md`
  frontmatter is parsed after normalising `\r\n`, so a status flip never skips a CRLF `run.md`.
- **Drain at land, abandon and cleanup (R86, R91).** Removing a worktree stashes its runs, so `land` (after
  cleanup) and `abandon` run the status flip first (identity from the stashed copies) and then an
  archive drain (`archiveRun` with no slug) under the lock they already hold; `_integration` is
  prepared by it. Failure is a warning, never a blocked land. This also publishes a project's first
  run, which seal and recorder deferred because `_integration` did not exist yet, at its first land.
- **Drain.** Every archive call (also `archive` with no slug) archives each run under
  `<git-common-dir>/sdlc/runs/<branch-key>/` with the status from that branch's state
  (`landed`/`cleaned` → `landed`, `abandoned` → `abandoned`, else `sealed`), and deletes a copy only
  after its commit is pushed (or found unchanged on main) and only if it is still the directory it
  read (same inode), so a copy preserved again meanwhile waits for the next archive. A `<slug>.<n>`
  name is read as a stash suffix only when the telemetry's `task_slug` says so or the base
  `<slug>` copy exists beside it, so a slug like `upgrade-1.2` stays whole.
- **Fallback.** Lock busy, or a failure in prepare/commit/push, copies the run into that store
  (temporary name, then rename) and returns a warning with exit `0`, so neither `finish` nor the
  recorder fails; the next archive drains it. `finish` checks `.sdlc/sdlc.local.yaml` for a
  `docs_repo` key with plain file reads first, so a project without it spawns no git.
- **Journal note.** The first archive commit adds `<dirname(runs_archive)>/_journal.md` (default
  `sdlc/_journal.md`), a Dataview `TABLE ... FROM "<runs_archive>" WHERE file.name = "run"` query.
  `/sdlc:init` does not create it: it cannot commit docs main safely.

### Legacy layout migration (D36, R81)

`land migrate-runs [--from <dir>] [--dry-run | --apply]` (`migrate-runs.mjs`) moves run records
kept inside the docs repo behind a committed `docs/plans` symlink into the archive.

- **Source.** The main checkout's `docs/plans` symlink, resolved; it must land inside
  `<docs_repo.path>`, else refused. `--from` names the directory instead. A source that is or sits
  inside `runs_archive`, equals its parent (which holds the Dataview `_journal.md`), points at the
  docs repo root, or has `..` or a segment starting with `-`, is refused. No symlink and no
  `--from` is a no-op, so a second run after a migration does nothing. An untracked `docs/plans`
  symlink is reported for removal by hand; migrate-runs never deletes it.
- **Dry run (default).** Reads `<remote>/<main_branch>` of the main checkout's docs submodule
  after a non-interactive fetch (`ls-tree`/`show`/`log`, no checkout) and lists every move, the
  journal action, the code-repo commit and each worktree to replace or skip. It also warns about
  run dirs present in the main checkout but never committed to docs main: they are not migrated.
- **Docs side (`--apply`).** Under the merge lock, in the `_integration` docs checkout on detached
  `<remote>/<main_branch>`, through archive's `commitAndPush` (fence, one retry, unattended git
  env). Each SLUG_SAFE run directory with top-level `*.md`/`*.json` files is moved whole with
  `git mv` (every tracked file: `report.html`, `.checkpoint/`, subdirectories, symlink blobs) to
  `<runs_archive>/<date>-<slug>[.n]/` and gets a generated `run.md` (status `migrated`, no branch;
  an existing `run.md` is unlinked first, never written through). The R75 allowlist does not apply:
  it guards publishing new local files, and these are already on the docs remote. The date comes
  from `_telemetry.json`'s `started_at`, else the oldest commit date of the directory.
  `_journal.md` entries (`## <date> · <slug>` through `---`) are folded into the matching
  `run.md` under `## Journal <date>`; the legacy journal is removed only when every entry found a
  run and nothing else after its header failed to parse (a deviating `## ` heading or stray text
  keeps it); a journal with no parsed entry and any text besides its `# ` title is kept too, as
  `_journal-legacy.md` beside the Dataview note. Everything else in the source that is not a run
  (`_index.md`, `_briefs/`, logs, skipped dirs) moves into `dirname(runs_archive)` with a
  `-legacy` suffix on a clash, so the source directory disappears (ADR-0047). Before any move, the
  archive path is checked for committed symlinks and every new `run.md` with `check-ignore`; an
  ignored one refuses the whole migration, so the journal is never removed without its runs (R87). The moves are one commit. Paths are containment-checked before any write or remove.
- **Links (`--apply`, same commit; `links.mjs`).** Planned from the pre-migration tree, re-planned
  on a retried push. Every tracked `.md` that names the source or any directory under it is
  scanned: vault-root and partial-path wikilinks, markdown and reference links, HTML `src`/`href`
  and inline-code vault paths are rewritten through the map of moves and relocations; fenced and
  indented code, basename wikilinks, `docs/plans/…` paths and non-UTF-8 notes are left alone. A
  tracked symlink that moves or points into the source is retargeted. A dead link, or one to the
  source directory itself, is reported as `unresolved`; a note that describes the legacy layout
  gets a `hint`; code-repo files that name `<docs_repo.path>/<source>` are only listed. The
  generated `run.md` and the Dataview journal note are never overwritten by a rewritten legacy
  file (ADR-0047).
- **Code side (`--apply`).** When `docs/plans` is tracked as a symlink, any staged change
  (gitlinks included), unstaged tracked changes (submodule drift ignored) or a detached HEAD in the
  main checkout refuses the whole run before anything changes. After the docs push,
  `git rm --cached docs/plans`, the symlink is removed, `/docs/plans/` is added to `.gitignore` if
  needed, and one local commit with the pathspec `-- docs/plans [.gitignore]` (unattended git env,
  300 s timeout) lands on the main checkout's current branch, so nothing else staged is swept in.
  It is never pushed; other branches keep their symlink until they merge it. A failed commit
  restores the index, `.gitignore` and the symlink; re-running `--apply` then finds the docs side
  done and only commits. **Crash recovery:** if the process dies between unlinking the symlink and
  the commit, the index holds a staged deletion of `docs/plans` and the symlink is gone, so
  detection finds nothing and `--apply` refuses on staged changes. Run
  `git restore --staged --worktree -- docs/plans .gitignore` in the main checkout, then
  `migrate-runs --apply` again; if migrate-runs created `.gitignore` (it was untracked before),
  restore only `docs/plans` and drop the new file with `git rm --cached .gitignore && rm .gitignore`.
- **Worktrees (`--apply`).** In every linked worktree except `_integration`, a `.gitmodules` path
  that is a symlink (a symlinked docs submodule or vault) is replaced by `git submodule update
  --init` when the worktree has no tracked changes outside it and no in-flight run directories
  that exist only behind the symlink (not on docs main) would be stranded; a failed update
  restores the symlink. Skipped and failed worktrees are reported with the manual command and the
  `migrate-runs --from <source> --apply` retry. Dry-run `git status` calls use
  `--no-optional-locks`.
- **Doctor.** `land doctor` adds `legacy-run-layout` (error) with the dry-run summary and the
  `migrate-runs --apply` fix; `/sdlc:doctor` shows the dry run and applies only after an explicit
  yes. The resolver's existing D31 halt names `/sdlc:doctor` and `migrate-runs`; there is no
  second gate.

## Config (D12)

```yaml
docs_repo:
  path: docs-vault          # submodule path; never equal to, above or below docs/plans
  main_branch: main
  remote: origin
worktrees_dir: .worktrees   # must be git-ignored
base_branch: develop        # default: origin/HEAD
runs_archive: sdlc/runs     # inside the docs repo; relative, ref-safe, no '..'
landing:
  mode: local               # local (default, local merge) | pr (ADR-0048) | pr-docs-first (ADR-0049)
  merge_method: merge       # merge | squash | rebase; used for every PR in the pr modes
```

Only `path`, `main_branch` and `remote` belong under `docs_repo`; the other keys are top-level
siblings. A key nested under `docs_repo` is ignored with a warning (#317): the five top-level keys
are told to move out, anything else is reported as unknown, and a nested `landing` also names the
mode in effect, because a silent fallback to local would push straight to the base branches.

The feature is active only when `docs_repo` is present. When `base_branch` is unset and
`refs/remotes/<remote>/HEAD` is missing, it defaults to `main` with a warning. The old worktree
guard never fires in docs_repo mode: D31 keeps `docs/plans` a plain in-worktree directory and the
resolver halts otherwise; agents get the docs-repo rules instead (D13).

## Exit codes

Every verb supports `--json` (one JSON object on stdout). Exit `0` ok, `1` refused or failed with a
reason, `2` usage error, `3` lock busy.

## Failure notes

- git >= 2.38.1 blocks `file://` submodule transport by default; test fixtures pass `-c
  protocol.file.allow=always`, and production `setup` surfaces the git error verbatim with the
  doctor hint. The minimum git version is 2.33.0 (lowest version the probe tests were run on, D26).
- The legacy layout (a `docs/plans` symlink into the docs repo) is blocked by the resolver and
  migrated by `land migrate-runs` after approval via `/sdlc:doctor` (D36).
