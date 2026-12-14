---
adr: 52
status: accepted
date: 2026-12-14
supersedes: null
---

# ADR-0052 — A mandatory verification skill needs a check to run

## Context

The android foundation's manifest makes `superpowers:verification-before-completion` a `MANDATORY`
skill at a role's hand-off (per [[decisions/ADR-0021-agents-live-in-the-core-foundations-carry-expertise]],
every `MANDATORY — invoke` row is dispatched and audited). The skill exists to run a command and
read its output before claiming success.

The business analyst carried that row "before the analysis handoff" since the skill matrix of
September 2026, when the `opus` tier was Claude Opus 5. Its deliverable is a requirements document:
there is no test, build or type-check to run, so the skill becomes a re-read without criteria of
its own. The harness audit of 2026-12-14 (`docs/research/2026-12-14-harness-audit.md`, finding
M-12) found it on the Opus 5.5 tier, whose migration notes say to re-test Opus 5-era
over-verification instructions rather than carry them over.

## Decision

1. A role gets `verification-before-completion` as `MANDATORY` only when its deliverable has a
   check that can be run (tests, a build, a type-check, a command whose output proves the claim).
2. The business analyst's row is removed. Its quality bar stays where it is: the plan-approval gate
   and the downstream review of acceptance criteria.
3. The developer keeps the row ("before every hand-off back to review"): the Sonnet 5.5 notes ask a
   coding agent to run a real check before reporting a change done. Rows marked `recommended` are
   untouched.

## Consequences

- One fewer mandatory skill call per `business_analysis` phase; the skill-compliance audit no
  longer expects it there.
- Adding the row back to a document-only role needs a named check, not a habit.
- Whether the removal changes BA quality is unmeasured; the dry-run evals cannot show it. It is one
  of the audit's measurements for an end-to-end eval.

## Related
- Implemented by: #337
- Relates to: [[decisions/ADR-0021-agents-live-in-the-core-foundations-carry-expertise]]
