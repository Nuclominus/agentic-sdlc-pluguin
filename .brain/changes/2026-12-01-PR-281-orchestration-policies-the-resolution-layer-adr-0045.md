---
pr: 281
date: 2026-12-01
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 22
---

# PR #281 — orchestration policies — the resolution layer (ADR-0045)

> `feat` · merged 2026-12-01 · by @Nuclominus

## Summary

Adds **orchestration policies**, a second configuration axis next to workflow recipes. A recipe
decides *which* phases run. A policy decides *how control passes between them*:
- the review threshold and round limit;
- the test phase's exit condition;
- security as a one-way gate or a loop;
- what QA does on a finding;
- what happens on a cap or a stall.

A run is recipe × policy.

This is PR-1 of three and only the **resolution** half:
- With no policy, a run behaves as before. `standard` ships empty, and `plan --json` matches
  develop's apart from the new `plan.policy` block, diffed on two recipes. The one new artifact
  is `policy` in `.checkpoint/_run.json`, written on every run (`standard` included) for
  `--resume`.
- With a policy, three knobs take effect today, because they land in fields the orchestrator
  already reads: `review.max_rounds` (the review phase's `loop`), `security.min_severity` (the
  gate after `security`) and `cost_cap_multiplier`. The rest resolve into `plan.policy` and print
  a warning that they are not enforced yet. PR-2 teaches the orchestrator to act on them.

**Why a policy and not a `/sdlc:goal` command.** The request was a strict "goal" run:
- review loops until no finding of any severity is open;
- tests end green with every AC covered;
- security loops back to development;
- QA stops and asks when acceptance criteria drift.

A grilling session reframed it. A per-scenario command forks the hand-off rules every time, and
those rules were already scattered: part in recipes, part hard-coded in agent prose (`reviewer.md`'s
"3 rounds", `tester.md`'s 3 attempts), part not configurable at all. So the strict run is
`/sdlc:start --policy=goal`, and later scenarios are YAML files.

## What changed

- **`resolve/policy.mjs` + `schemas/policy.schema.json`.**
  - Discovery from `plugins/*/policies/` and `.sdlc/sdlc-policies/`. A project file shadows a
    plugin file of the same name, and two plugins colliding halt.
  - A hand-written validator held to the schema by an ajv parity test, the same arrangement as
    recipes.
  - A per-knob merge **policy → recipe → built-in default**, with a `sources` map in the plan.
- **Selection:** `--policy=NAME` → `active_policy` (new `sdlc.local.yaml` key) → `standard`. A bare
  `--policy` or `--policy NAME` halts rather than silently running `standard`, and
  `--policy="NAME"` drops one pair of quotes. A policy file's `name:` must match its file name.
- **`requires_phases`** is checked against the *resolved* phases, after stack extras and skips.
  The halt names a skip that removed a phase and lists the recipes that do run the phases. `goal`
  will require `review` and `test`, so it refuses core `default` until `default` gains them.
- **`--resume` keeps the policy.** The orchestrator records it as `_run.json.policy`. On resume it
  is restored ahead of `active_policy`, and a conflicting `--policy` halts. Without this, a resumed
  `goal` run would silently fall back to `standard`, and its cap would halve mid-run. The review
  caught it before merge.
- **Warnings instead of silence:**
  - a knob aimed at a phase the run does not have (saying when a skip-rule removed it);
  - `security.min_severity` with no gate after `security` (the `analysis` recipe);
  - knobs that resolve but are not enforced until PR-2.
- **Cost:** `cost_cap_multiplier` scales the cap after any `cost_caps` override and prints one line.
  The dry-run header and the headless line name a non-standard policy.
- Docs: `commands/start.md`, `workflows/RESOLVER.md`, `docs/CONFIGURATION.md` (`active_policy` and
  a sample policy).
- **Review.** A separate read-only review session ran two rounds. Every finding is fixed in this
  PR (316547d, cc84bcd).
- **Merge.** `develop` was merged in after #282: the `dist/antigravity` package this PR had
  re-emitted was deleted with it.
- **Tests:** 1436 pass locally, CI green.

## Changed areas

- [[components/sdlc]]

## Decisions & rationale

- [[decisions/ADR-0045-orchestration-policies]]: the decision this PR opens. It covers:
  - the two axes, recipe and policy;
  - one severity scale, with the reviewer mapping Critical→critical, Important→high,
    Suggestion→low;
  - layered values instead of a compatibility shim;
  - `requires_phases`;
  - no per-policy command.
- [[decisions/ADR-0018-reviewers-do-not-write-code]]: `security.mode: loop` (enforced from PR-2)
  amends its one-way remediation hand-off, not its principle.
- [[decisions/ADR-0019-the-run-start-is-one-command]]: the policy resolves inside the same
  single `plan` call, so the start window gains no call.

## Planning

- [[planning/roadmap]]: L1, PR-1 of 3.
- [[planning/l1-orchestration-policies]]: the PR ledger and the decided `goal` values. PR-2
  (orchestrator acts on counters, stall detection, QA ask gate, `WONT_FIX`) and PR-3
  (`goal.yaml`, evals, telemetry by policy) are next.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
