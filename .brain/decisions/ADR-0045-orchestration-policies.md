---
adr: 45
status: accepted
date: 2026-12-01
supersedes: null
---

# ADR-0045 — Orchestration policies: how control passes between phases is configuration, not code

## Context

A user asked for a "goal" run: the same pipeline as `/sdlc:start`, but strict. The
review⇄development loop should not end until the reviewer reports nothing at all (Suggestions
included), the test phase should end fully green with every acceptance criterion covered, security
findings should go back to development until they are clean, and QA should stop and tell the user
when it finds a problem (acceptance criteria can mutate mid-run, so QA must not grind on silently).

The first instinct was a new command. That would have been the wrong shape: the next strict-ish
scenario would want its own command too, and each would fork the orchestrator's hand-off rules. The
hand-off rules are what actually differ, and today they are scattered and mostly unconfigurable:

- **Recipes already carry part of a policy.** `loop.max_rounds`, `gate.min_severity`,
  `heal.max_attempts` and `caps` live in `workflows/*.yaml`. Recipes therefore conflate two things:
  *which phases run* and *how control passes between them*.
- **The review loop decides from prose.** `pipeline-orchestrator/SKILL.md` keys the loop off
  "findings present?", while `reviewer.md` defines `approved` as zero Critical and zero Important
  findings. A round that is `approved` but still carries Suggestions satisfies one rule and fails
  the other; nothing says which wins.
- **Agents hard-code the caps.** `reviewer.md` says "after 3 rounds… escalate", and `tester.md` /
  `qa-engineer.md` carry a 3-attempt cap. When that cap is hit the orchestrator records `capped`
  and continues. It never pauses, and it never reads `TESTS:` or `AC:`.
- **Security is one-way by design.** [[decisions/ADR-0018-reviewers-do-not-write-code]] routes
  security findings through a single gated `remediation` pass ("a one-way hand-off, not a loop").

## Decision

1. **Two axes, two files.**
   - A **recipe** (`workflows/*.yaml`) decides which phases run and in what order, including the
     structural fields `loop.return_to`, `gate.after` and parallel groups.
   - A **policy** (`policies/*.yaml`) decides how control passes between those phases:
     thresholds, round limits, test requirements, what happens on a cap or a stall.
   - A run is recipe × policy.
2. **Discovery and selection mirror recipes.**
   - Discovery: plugin policies in `plugins/*/policies/`, project policies in
     `.sdlc/sdlc-policies/`. A project policy shadows a plugin policy of the same name; two plugins
     colliding on a name halt.
   - Selection: `--policy=NAME`, then `active_policy:` in `.sdlc/sdlc.local.yaml`, then
     `standard`.
   - A resumed run keeps the policy it started with. The orchestrator records it as
     `_run.json.policy`, and `--resume` restores it ahead of `active_policy`. A conflicting
     `--policy` on resume halts: a policy change mid-run would rescale the cap against cost
     already spent.
   - A policy file's `name:` must match its file name, which is the lookup key.
   - `sdlc.local.yaml` names a policy; it does not carry one. v1 has no inline field overrides.
3. **`standard` is today, exactly.** It sets nothing. Each knob resolves **policy → recipe →
   built-in default** (3 rounds, `high`), so a recipe's own tuning (`android-debug`'s
   `max_rounds: 2`) survives under `standard`, and a run without `--policy` is the run that shipped
   before this ADR. The layering is not a compatibility shim: the recipe value is a legitimate
   per-recipe default, and a policy that sets a value overrides it.
4. **One severity scale**, `critical | high | medium | low` (already the gate's and security's).
   The reviewer's own vocabulary maps onto it as follows:

   | Reviewer severity | Policy scale |
   |---|---|
   | Critical | `critical` |
   | Important | `high` |
   | Suggestion | `low` |

   The reviewer has no `medium`, so a review threshold of `medium` behaves as `high`.
5. **A policy may declare `requires_phases`.** If the resolved recipe lacks one of them, the
   resolver refuses, in dry runs and real runs alike, and names the recipes that do qualify. A
   strict policy silently applied to a recipe with no review phase would promise a review that
   never happens.
6. **v1 knobs.**

   | Section | Knobs |
   |---|---|
   | `review` | `max_rounds`, `min_severity` |
   | `test` | `max_rounds`, `require: {failing, uncovered, skipped}`, `allow_waived` |
   | `security` | `min_severity`, `mode: gate \| loop`, `max_rounds` |
   | `qa` | `on_findings: record \| ask \| loop` |
   | `global` | `on_cap: ask \| continue \| abort`, `stall_detection`, `cost_cap_multiplier` |

7. **Decisions come from counters, not prose.** The orchestrator compares the agents' count lines
   (`FINDINGS:`, `TESTS:`, `AC:`, `ISSUES_FOUND:`) against the resolved threshold. That settles the
   approved-with-Suggestions contradiction. The hard-coded caps leave the agent files, because the
   orchestrator owns the limits.
8. **`security.mode: loop` amends ADR-0018's hand-off, not its principle.** Reviewers still never
   write code: findings still reach code through the developer. Under `loop`, the security check
   re-runs after each remediation pass until it is clean or capped, instead of firing once. `gate`
   (the default) is ADR-0018's behaviour unchanged.
9. **No new command.** `/sdlc:start --policy=goal "<feature>"` is the entry point. A per-policy
   alias would recreate the "one command per scenario" shape this ADR exists to avoid.

## Consequences

- **New scenarios are policy files.** Once the orchestrator reads the resolved policy (PR-2), a
  stricter or looser hand-off ships as YAML: no agent edit and no orchestrator edit.
- **The resolver is the single source.** `plan --json` carries the merged per-phase values, the
  dry run prints them, and the orchestrator echoes them. The model never derives a threshold.
- **`goal` refuses on core `default` for now.** `default` has no `review` and no `test` phase.
  Giving `default` those phases is a separate roadmap item, not something a policy may do.
- **Cost.** A strict policy loops more. `cost_cap_multiplier` scales the resolved cap after the
  project's `cost_caps` override. `goal`'s ×2 is an estimate until measured `goal` runs re-derive
  it, the same p90 × 1.2 discipline the recipe caps follow.
- **Roll-out in three PRs.**
  - PR-1 adds resolution (schema, `policy.mjs`, `--policy`, `active_policy`, the plan block).
    Without a policy, runtime behaviour is unchanged. With one, the orchestrator already honours
    `review.max_rounds`, `security.min_severity` and `cost_cap_multiplier`, through the
    `loop`/`gate`/cap fields it reads, and records the policy in `_run.json` so `--resume` keeps it.
  - PR-2 teaches the orchestrator to act on the policy: counters, stall detection, `on_cap`, the
    QA ask gate, delta review and `WONT_FIX`.
  - PR-3 ships `goal.yaml`, telemetry by policy, evals and docs.

## Related

- Implemented by: #281 (PR-1, resolution). PR-2 and PR-3 pending.
- Relates to:
  - [[decisions/ADR-0018-reviewers-do-not-write-code]]: `security.mode: loop` amends its one-way
    hand-off.
  - [[decisions/ADR-0010-self-healing-micro-loop]]: `loop:` was driven by a prose verdict; it is
    now driven by counters.
  - [[decisions/ADR-0015-the-machine-value-invariant]]
  - [[decisions/ADR-0019-the-run-start-is-one-command]]
  - [[planning/roadmap]]: track L1.
