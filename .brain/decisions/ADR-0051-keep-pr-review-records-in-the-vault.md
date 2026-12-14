---
adr: 51
status: accepted
date: 2026-12-14
supersedes: null
---

# ADR-0051 — Full PR review records live in the vault's `reviews/` pillar

## Context

Multi-round reviews (read-only rounds, fix, re-review until a round is Minor-only) produce one
record per round: findings with `file:line`, failure scenarios, the fixes checked, and what was
explicitly not a finding. The change note summarises the review in a line, which is enough to know
it happened but not to reconstruct why a fix took the shape it did. The records for #313 existed
only as untracked files in a session worktree, so cleaning up merged worktrees would have deleted
them.

The existing pillars do not fit. `changes/` is one machine-generated note per PR, and `sync --pr`
rewrites a note's prose, so a record kept there would not survive. `planning/` holds open work;
`architecture/` and `decisions/` describe the system, not one PR's review history.

## Decision

Keep full review records, when they are worth keeping, in `.brain/reviews/`:

- One file per round, `pr<NNN>-review-round<N>.md`, opening with the PR (branch and head commit),
  the scope, and the verdict line. Records are kept as written, not rewritten into vault prose.
- `reviews/_moc-reviews.md` indexes them, one section per PR, and is linked from `_moc-root.md`.
  That index, not the change note, is what makes a record reachable.
- The PR's change note may link the index as enrichment; a `sync --pr` re-run drops that link and
  the record stays reachable.
- Keeping a record is a choice, not a duty: most PRs need only the change note's summary.

## Consequences

- `check` needs no change: a record is a content note and fails `check` unless the index lists it.
- Line numbers in a record refer to the PR branch at that round, not to `develop`; the index says
  so.
- Open Minors from a review still go to `planning/backlog`; the record is history, not a tracker.

## Related
- Implemented by: #333
- Relates to: [[decisions/ADR-0013-agent-memory-mirrors-into-the-vault]]
