---
adr: 49
status: accepted
date: 2026-12-04
supersedes: null
---

# ADR-0049 — PR docs-first landing mode: the docs PR merges first, then the code PR carries the docs pin

## Context

[[decisions/ADR-0048-pr-landing-mode]] lands a branch through three pull requests, code first: the
code PR, then the docs PR, then a bump PR (`sdlc/bump-docs/<branch>`) that moves the docs submodule
gitlink on the code base branch. Teams that review the code PR as the unit of change find the bump
PR noise: it needs its own review and CI run, and the code base branch points at docs that do not
describe the merged code until it lands. One project requires the gitlink to move together with the
change it documents, reviewed in the same code PR (issue #315). `pr` mode offers no way to opt out
of the bump PR.

## Decision

**An opt-in `landing.mode: pr-docs-first` lands a branch through two pull requests, docs first: the
docs PR merges into the docs main branch, then `land` pushes one commit onto the existing code
branch that pins the docs submodule at the docs merge, and the code PR merges carrying both.** There
is no bump PR. `local` (ADR-0044) stays the default; `pr` (ADR-0048) is unchanged.

- **D1 Config.** `landing.mode` accepts `local | pr | pr-docs-first`. `landing.merge_method` applies
  to both PRs.
- **D2 Order: docs, pin, code.** This inverts ADR-0048 D2 for this mode only. When the code PR
  merges, the code base branch points at docs that describe it.
- **D3 Stages, with a prefix of their own.** `awaiting-decision → docs-first:docs-merging →
  docs-first:pin-pushed → docs-first:code-merging → landed`. The `pr:*` stages keep their ADR-0048
  meaning (abandon rules, doctor's `docs-without-code`, status's early-docs check), so no check has
  to branch on the mode. Shortcuts: a docs branch that adds nothing skips the docs PR
  (`awaiting-decision → docs-first:pin-pushed`, or `→ docs-first:code-merging` when no pin is
  needed); a base whose gitlink already covers the docs merge skips the pin
  (`docs-first:docs-merging → docs-first:code-merging`). Each stage may fail and resumes at the
  same stage. `land` records `landing_mode: pr-docs-first` in the branch state.
- **D4 One pass per call, as ADR-0048 D4-D6.** `land` advances as far as merged PRs allow and exits
  0 with a `waiting` field (`kind: docs | code`). Merging, "merged means GitHub says merged", the
  closed-docs-PR replacement and `--accept-docs-rewrite` work as in `pr` mode.
- **D5 The code PR gates the docs merge.** `land` requires an open same-repository code PR from the
  branch into `base_branch` before it pushes anything, and checks it again on every pass before it
  enables the docs PR's merge. Missing, closed or retargeted: refused (a `docs-first:docs-merging`
  pass fails and first turns off auto-merge on the docs PR), so `land` never merges docs, or leaves
  auto-merge on, for a change that has no open code PR. The check runs when `land` runs: once the
  docs PR has auto-merge on, GitHub may still merge it after the code PR is closed, so `doctor`
  reports a closed code PR at `docs-first:docs-merging` (`landing-pr-closed`), and `status` points
  at the code PR (reopen or retarget) instead of telling the user to wait for the docs PR.
- **D6 The pin.** In the integration worktree `land` reads the base gitlink `Lt` and the target `T`
  (the docs merge commit, or the docs main tip when there is no docs PR). The pin value `P` is `Lt`
  when `Lt` is at or past `T`, `T` when `T` descends from `Lt`, and refused when they diverged (the
  ADR-0048 `covered()` ancestry check). The divergence is checked before the docs merge too: while
  the code PR is open, a `docs-first:docs-merging` pass refuses (and turns off the docs PR's
  auto-merge) when `Lt` is neither on the docs main branch nor, with `merge_method: merge`, in the
  docs PR head's history, so the docs never merge for a pin that cannot follow. If merging the code branch would already leave `P` on the
  base, nothing is pushed. Otherwise `land` commits `chore: pin docs submodule at <sha>` on the
  branch tip; when the base moved its gitlink since the fork point and `P` differs from it, it first
  merges the base into the branch (the gitlink resolved to the base's), so the code PR does not
  conflict on the gitlink. It works only on the code PR's head: on every pass, a local branch that
  differs from the remote one is refused and auto-merge on the code PR is turned off (local commits
  the PR does not carry are never pushed unreviewed, and a head pushed after the pin is caught on the
  next `land` pass; while auto-merge stays on between passes, GitHub decides what it merges). The PR is read again just before the push, which is skipped when it moved or merged
  meanwhile. The local branch then moves to the pushed commit, and `land` merges the code PR with
  `--match-head-commit` set to the commit it verified, waiting while GitHub still shows another
  head. The check runs again on every `docs-first:code-merging` pass, so a base that
  moved its gitlink while the code PR waited gets a rebuilt pin. ADR-0048 D7's gitlink undo
  (`neutraliseGitlink`) never runs in this mode.
- **D7 A code PR merged by hand before the pin** lands without it: `land` still merges the docs PR,
  skips the pin, marks the branch `landed` and warns that the base gitlink lags the docs merge. The
  next `pr-docs-first` land pins a descendant of it (docs merges are monotonic on the docs main
  branch), or the user bumps it by hand. When the branch had moved the gitlink itself to a docs
  branch commit that a squash or rebase docs merge left off the docs main branch, the warning says
  so: later docs-first lands refuse (diverged) until the gitlink is pointed at a docs main commit by
  hand. When auto-merge merged the old head while `land` pushed the pin, `land` recognises its own
  pin (recorded as `pin_pushed`) as the only commit the merge lacks, moves the local branch back to
  the merged head's ancestor and lands the same way, with a warning.
- **D7a A code PR merged into another branch** does not land the branch: `land` fails at the stage
  it reached and follows a newer code PR from the branch into `base_branch` when one exists, open
  or already merged (a merged one only when it carries the branch tip, so a reused branch name never
  picks up an old PR; the same holds when a closed or retargeted code PR has a replacement). `abandon`
  is not closed by such a merge, but is by a replacement merged into `base_branch`. `pr` mode
  (`pr:code-merging`) fails and follows the same way, and `status` names the merge and the way out.
- **D8 Abandon.** `abandon` stays open at every `docs-first:*` stage (and failed at one) while the
  code PR is not merged: it asks gh first, refuses once the code PR merged into `base_branch`, turns off auto-merge on
  the code PR, closes an open docs PR (refusing when it cannot) and leaves the code PR open with a
  warning. A docs PR that already
  merged cannot be un-merged: `abandon` warns and points at a revert on the docs main branch.
- **D9 Surface.** `status --handoff` prints `Landing mode: pr-docs-first (…)` and the docs-first
  stage chain; `doctor` runs `gh-auth` and `landing-pr-closed` for both PR modes and does not report
  `docs-without-code` for a `docs-first:*` branch (docs on main there is the design). `--docs-only`
  is refused, as in `pr` mode. The run archive is unchanged (ADR-0048 D10).

## Consequences

- No third PR, and the code PR is the unit of review: it carries the code and the pin.
- The safe-direction argument of ADR-0048 is given up for this mode. Between the docs merge and the
  code merge, the docs main branch describes code that is not on the base branch, and another
  branch's pin may carry those docs to the base first. A rejected code PR leaves its docs on the docs
  main branch: `abandon` says so and points at a revert.
- Pushing the pin re-triggers the code PR's required checks; auto-merge waits for them.
- `merge_method: squash` squashes the pin into the code commit, which is expected. A pin rebuilt on a
  moved base adds a merge commit to the branch (as GitHub's "Update branch" does); a repository that
  only allows rebase merges may refuse it, and the stage fails with gh's reason.
- A gitlink move the branch made itself is kept until the pin replaces it, so a code PR merged by
  hand before the pin carries it to the base (D7).
- A docs branch that adds nothing still pins the code PR to the docs main tip when the base gitlink
  is behind it, so the code PR may carry other branches' docs.

## Related
- Implemented by: #319 (issue #315)
- Relates to: [[decisions/ADR-0048-pr-landing-mode]] / [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] / [[architecture/docs-repo-worktrees]]
