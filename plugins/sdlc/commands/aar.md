---
description: Run an After Action Review of the last SDLC pipeline run — token cost + agent cooperation, then apply approved improvements and persist lessons. User-triggered.
argument-hint: "[slug]"
---

# /sdlc:aar

Retrospective for a completed pipeline run. Invoke the **`sdlc:aar`** skill.

- `[slug]` (optional) — the run under `docs/plans/{slug}/` to review. Docs-repo projects: when
  the local copy is gone, the run archived on the docs repo is reviewed from its archived
  telemetry, and `_aar.md` is written to a local `docs/plans/{slug}/` (created if missing). Omitted →
  the most recently modified `docs/plans/*/` run.

The skill: resolves the run + session transcript, computes the deterministic
metrics dashboard (`tools/aar/metrics.mjs`), dispatches a READ-ONLY analyst
(`aar-analyst`, carrying the active stack's `role_expertise` block), presents the
findings, writes a durable `docs/plans/{slug}/_aar.md` (absolute path stated in the report), and applies only what you
approve — appending curated lessons to `.sdlc/sdlc-lessons.md`. Never automatic;
no auto-apply.
