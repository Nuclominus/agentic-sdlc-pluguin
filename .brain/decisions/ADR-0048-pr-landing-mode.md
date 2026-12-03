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
  default. `merge_method` applies to all three PRs (a bump is one gitlink commit, so the method does not change
  the result, and repositories that forbid merge commits still accept it).
- **D2 Order: code, docs, bump.** The code PR merges first, with the docs gitlink unchanged. Then the
  docs PR merges into the docs main branch. Then a small bump PR points the gitlink at the docs main
  tip. Docs therefore never describe unmerged code, and nothing waits on main while a PR is in review.
- **D3 Stages.** `awaiting-decision → pr:code-merging → pr:docs-merging → pr:bump-merging → landed`.
  A branch with no docs change goes `pr:code-merging → landed`; a base whose gitlink already covers
  the docs merge goes `pr:docs-merging → landed`. Each `pr:*` stage may fail and resumes at the same
  stage. `abandon` stays open at `pr:code-merging` while the code PR is not merged: it asks gh
  first, turns off auto-merge, closes the docs PR, and refuses once the code PR merged. From
  `pr:docs-merging` on, the code is on the base branch and only `land` may continue.
- **D4 One pass per call, no polling.** `land` advances as far as merged PRs allow and returns exit 0
  with the PR it waits for. It holds the merge lock only for that pass. Running `land` again
  continues; a repository that merges at once finishes in one call.
- **D5 Merging.** `land` enables `gh pr merge --auto --<method>`. When the repository disallows
  auto-merge it tries a direct `gh pr merge`; when that is refused too, the stage fails with gh's
  reason and the next step "get the PR approved with green checks, or merge it on GitHub".
- **D6 Merged means GitHub says merged.** A PR counts as merged when `gh pr view` reports `MERGED`;
  its `mergeCommit` and merged head are recorded (`code_merge_commit`/`code_merged_head`,
  `docs_merge_commit`/`docs_merged_head`). Ancestry is not required, so squash and rebase merges
  land and clean up (this settles backlog K3-f for pr mode). The merged head must contain the
  local branch tip (equal to it, or ahead of it after GitHub's "Update branch" or a committed
  suggestion): a reused branch name whose old PR is merged, or commits added after the merge, stop
  the land instead of being marked landed, and cleanup deletes a branch only under the same rule. A
  closed docs PR is replaced by a newer same-repository PR for the same docs branch, or accepted
  when the docs branch is already on the docs main branch. For that replacement, the remote docs
  branch counts only while it builds on the tip `land` pushed; a rewritten (rebased, force-pushed)
  docs branch is refused until the user re-runs `land <branch> --accept-docs-rewrite`, which reports
  the dropped commits. An open docs PR is merged as GitHub holds it: a force-push onto it is
  reviewed there, not by `land`.
- **D7 Code PR.** `land` requires an open code PR for the branch targeting `base_branch` (the
  document-writer opens it) before it pushes the code branch. A gitlink move on the branch is undone
  by a commit on the feature branch that restores the fork point's value, so the branch never
  touches the gitlink and later bumps on the base cannot make the code PR conflict; this is the
  PR-mode form of ADR-0044 D4.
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
- `status` names the PR each `pr:*` stage waits on and never derives `pr-merged-externally` in pr
  mode; `doctor` checks gh (`gh-auth`) and reports a closed landing PR (`landing-pr-closed`). Docs
  on docs main are expected from `pr:docs-merging` on, so they are not `docs-without-code` there;
  a docs PR merged by hand while the code PR is still open is, and `abandon` refuses it. A revert
  on docs main does not clear that (GitHub keeps the PR merged): if the code will never land, only
  a hand edit of the branch's land state does, as for ADR-0044's `docs-pushed`. Such an early merge
  does not block other branches; their bump PRs may carry those docs to the base.
- With `--auto`, GitHub (not gh) performs the merge, so `--delete-branch` may not remove the head
  branch; `land` deletes `sdlc/bump-docs/<branch>` itself once the bump is on the base.

## Related
- Implemented by: #311 (PR-1, engine), #313 (PR-2, surface: status, doctor, `/sdlc:land` text)
- Relates to: [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] / [[architecture/docs-repo-worktrees]] / [[planning/backlog]]
