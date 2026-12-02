---
status: in-progress
---

# L1 — Orchestration policies

> Track note for [[decisions/ADR-0045-orchestration-policies]]. Board row: [[planning/roadmap]].

## Goal

Make *how control passes between phases* a configuration axis separate from the recipe. The first
consumer is `goal`, a strict policy:

- review loops until no finding of any severity is open;
- tests end fully green with every AC covered;
- security loops back to development;
- QA stops and asks the user instead of grinding on.

## PR ledger

| PR | Scope | Status |
|----|-------|--------|
| PR-1 | `schemas/policy.schema.json`, `resolve/policy.mjs`, `--policy` / `active_policy`, the `policy` block in `plan --json` and the dry run, `cost_cap_multiplier`, `standard.yaml`, `_run.json.policy` for `--resume`. No runtime change without a policy; with one, only `review.max_rounds`, `security.min_severity` and the cap multiplier take effect. | merged #281 |
| PR-2 | The orchestrator acts on the policy:<br>• counters instead of prose (`run/cli.mjs loop`, `.checkpoint/_loops.json` → `loop_rounds`)<br>• review/test/security loops with resolved limits<br>• stall detection and `on_cap`<br>• QA `on_findings` gate<br>• delta review and `WONT_FIX` (`run/cli.mjs delta`)<br>• hard-coded caps removed from agents<br>• ADR-0018 amended for `security.mode: loop` | merged #288 |
| PR-3 | • `plugins/sdlc/policies/goal.yaml` with the values below, plus resolver tests on the real trees (`android-feature` resolves, core `default` refuses)<br>• `/sdlc:report` (`tools/rollup/`) by policy: runs, cost, cap breaches, loop-round distribution; a run with no `policy` counts as `standard`<br>• the journal entry names a non-standard policy<br>• evals `12-goal-dry-run-reviewed-recipe` (a project recipe that runs review and test; see the follow-up below) and `13-goal-refuses-default`<br>• docs | open #291 |

## `goal` values (decided)

| Section | Values |
|---|---|
| `requires_phases` | `[review, test]` |
| `review` | `max_rounds: 5`, `min_severity: low` |
| `test` | `max_rounds: 3`, `require: {failing: 0, uncovered: 0, skipped: 0}`, `allow_waived: true` (each waiver carries a reason, surfaced in the summary) |
| `security` | `mode: loop`, `max_rounds: 3`, `min_severity: low` |
| `qa` | `on_findings: ask` (fix / update AC / accept as known issue) |
| `global` | `on_cap: ask` (headless → abort), `stall_detection: true`, `cost_cap_multiplier: 2.0` (estimate; re-derive from measured runs) |

Stall rule (v1): if the blocking-finding count does not strictly decrease over two consecutive
rounds, it is a stall, and `on_cap` applies.

## Live runs

- **2026-12-02, after #288:** one interactive `--policy=goal` run on an Android app (a Room
  migration-test ticket), spending $6.09 against a $39.50 cap.
  - Exercised: the review loop on Suggestions, the `WONT_FIX` withdrawal, a waived AC, the
    security judge under `mode: loop`, and `loop_rounds` in telemetry.
  - Not exercised: the QA ask gate, cap and stall, a test or security loop-back, and review re-entry.
  - The next live run needs a task that fails tests or QA.
  - Details are in the #288 change note.
- `--plugin-dir` over an installed copy left `plan.roots.sdlc_plugin_root` on the cache, so the
  versions were mixed. A clean dev-checkout run probably needs the installed copy disabled. That is
  not yet tried.

## Follow-ups (backlog)

- `$6.09` is the first measured `goal` run. Feed it into the `cost_cap_multiplier` re-derivation
  below.

- Core `default` gains `review` and `test`, so `goal` works off-android.
- `/sdlc:policy-config`, an authoring command analogous to `workflow-config`.
- Re-derive `goal`'s `cost_cap_multiplier` from measured runs.
- An eval run cannot see a sibling foundation. `claude plugin eval` loads only the plugin under
  test into a fresh config, and the resolver finds a foundation's recipes only through the plugin
  registry. Listing `plugins/android-foundation` in a case's `plugins:` does load it, but the
  resolver still resolves core `default` (it trusts one path-loaded root: `CLAUDE_PLUGIN_ROOT` or
  its own tree). That is why the PR-3 dry-run eval uses a project recipe instead of an Android
  fixture. Two `--plugin-dir` trees in a dev session likely hit the same wall.
- Decide whether a policy that sets `security.*` should withhold the `lightweight-no-db` skip rule,
  which today drops `security` on any diff under 50 LOC and with it the security loop.
