---
adr: 48
status: accepted
date: 2026-12-03
supersedes: null
---

# ADR-0048 — PR landing mode: code first, then docs, then a gitlink bump, each through a pull request

## Context

[[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] lands a branch by merging locally
under the merge lock and pushing straight to the code base branch and the docs main branch (D2, D9).
A protected base branch rejects that code push after the docs are already on main: the branch sticks
at `failed@docs-pushed`, doctor reports `docs-without-code`, and every other land is refused until a
human intervenes. ADR-0044 deferred a PR or hybrid mode to the backlog (K3-a), noting it needs its own
lock-free ordering story for the gitlink bump.

A PR mode cannot reuse the local order (docs first, then code). Waiting for review and CI can take
days; holding docs on main for that long recreates the blocking window, and holding the merge lock
while waiting would stall every other branch.

## Decision

**An opt-in `landing.mode: pr` lands a branch through three pull requests, code first, and never
pushes living docs or code to a main branch itself.** `local` (ADR-0044) stays the default.

- **D1 Config.** `.sdlc/sdlc.local.yaml` gains `landing: {mode: local|pr, merge_method:
  merge|squash|rebase}` (defaults `local`, `merge`). An invalid value warns and falls back to the
  default. `merge_method` applies to the code and docs PRs; the bump PR always uses a merge commit.
- **D2 Order: code, docs, bump.** The code PR merges first, with the docs gitlink unchanged. Then the
  docs PR merges into the docs main branch. Then a small bump PR points the gitlink at the docs main
  tip. Docs therefore never describe unmerged code, and nothing waits on main while a PR is in review.
- **D3 Stages.** `awaiting-decision → pr:code-merging → pr:docs-merging → pr:bump-merging → landed`.
  A branch with no docs change goes `pr:code-merging → landed`; a base whose gitlink already covers
  the docs merge goes `pr:docs-merging → landed`. Each `pr:*` stage may fail and resumes at the same
  stage. `abandon` stays open at `pr:code-merging` (nothing is merged yet); from `pr:docs-merging`
  on, the code is on the base branch and only `land` may continue.
- **D4 One pass per call, no polling.** `land` advances as far as merged PRs allow and returns exit 0
  with the PR it waits for. It holds the merge lock only for that pass. Running `land` again
  continues; a repository that merges at once finishes in one call.
- **D5 Merging.** `land` enables `gh pr merge --auto --<method>`. When the repository disallows
  auto-merge it tries a direct `gh pr merge`; when that is refused too, the stage fails with gh's
  reason and the next step "get the PR approved with green checks, or merge it on GitHub".
- **D6 Merged means GitHub says merged.** A PR counts as merged when `gh pr view` reports `MERGED`;
  its `mergeCommit` is recorded (`code_merge_commit`, `docs_merge_commit`). Ancestry is not
  required, so squash and rebase merges land and clean up. (This settles backlog K3-f for pr mode.)
- **D7 Code PR.** `land` requires an open code PR for the branch targeting `base_branch` (the
  document-writer opens it) and pushes the code branch first. A gitlink change on the branch is reset
  to the base branch's value by a commit on the feature branch, the PR-mode form of ADR-0044 D4.
- **D8 Docs PR.** `land` pushes the docs branch and opens the docs PR when it opens the code-PR
  step, so it can be reviewed early, but enables its merge only after the code PR merged. ADR-0044 D7
  ("only `abandon` pushes the docs branch") does not hold in pr mode.
- **D9 Bump PR.** After the docs PR merged, `land` commits a gitlink bump to the **current docs main
  tip** on `<remote>/<base_branch>` and opens it from `sdlc/bump-docs/<branch>` with auto-merge and
  branch deletion. Bumps are monotonic, so parallel branches need no ordering: a later bump covers an
  earlier one, a bump PR whose base already covers the docs merge is closed as superseded, and a
  conflicting one is rebuilt on the moved base by a force-push to its own head branch.
- **D10 The run archive is unchanged.** `archive`, `mark landed` and the drain still commit straight
  to the docs main branch (ADR-0044 D30-D32): run records are facts, a separate stream from living
  docs.
- **D11 One gh seam.** Every gh call goes through `pr.mjs` with an injectable `exec`, so the tests
  drive a fake gh that performs real merges into bare remotes guarded by a pre-receive hook that
  rejects any direct push to `main`.

## Consequences

- pr mode needs `gh` installed and authenticated on the landing machine, and push rights to feature
  branches only. Branch protection and required reviews on both main branches are respected.
- A land is no longer one atomic step: between passes the code can be on the base branch while the
  docs PR or the bump PR waits. Living docs lag merged code in that window, which is the safe
  direction; the gitlink lags docs main until the bump PR merges.
- The run archive still needs direct push rights to the docs main branch. A docs main branch that
  requires PRs for every push defers archives (doctor reports them as `archive-pending`).
- `--docs-only` belongs to the local mode and is refused in pr mode.
- `status`, `abandon`, `doctor` and the `/sdlc:land` command learn the `pr:*` stages in a follow-up
  PR; until then the handoff shows the stage and `/sdlc:land <branch>` as the next step.

## Related
- Implemented by: (PR-1 engine, PR-2 surface; numbers added on merge)
- Relates to: [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] / [[architecture/docs-repo-worktrees]] / [[planning/backlog]]
