---
description: Diagnose SDLC pipeline health — external plugin dependencies and skill catalogs, runtime preflight status, stale agent names in this project's config, and cost baseline (if available). Diagnosis is read-only; the config migration is applied only with explicit approval.
argument-hint: "[--json]"
---

# /sdlc:doctor

Snapshot of the pipeline's runtime environment. Invoke the **`sdlc:doctor`** skill.

- `--json` (optional) — emit a single valid JSON object instead of the human-readable report.

The skill: reruns the same preflight the pipeline runs, read-only; reports external dependency
status, skill catalogs (e.g. the Android CLI's skills: missing per role, stale, untriaged — ADR-0036), active stack profiles, host toolchain capability, a stale agent-name or config-location
finding (`.claude/` → `.sdlc/`, ADR-0030), stale plugin registrations, the docs-repo setup (git version 2.33.0 or newer, ignored worktrees dir and `docs/plans`, stale lock, failed branches, runs waiting to be archived, the legacy run layout) and the cost baseline. Its writes — moving/renaming this project's own SDLC config files, releasing a dead merge lock, sweeping stale lock leftovers, migrating the legacy run layout (`land migrate-runs`, dry run shown first) — happen only after
you say yes.
