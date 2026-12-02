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

## Addendum — how PR-2 enforces it

The decision above is unchanged. These are the details PR-2 settled while making the orchestrator
act on it.

1. **One command judges every round.** `run/cli.mjs loop {slug} --phase P --summary "<count lines>"`
   (`plugins/sdlc/tools/run/loop.mjs`) runs after every review, test and qa dispatch, and after
   every security dispatch under `mode: loop`. It reads the thresholds from `.checkpoint/_run.json`
   `policy_values` (copied from `plan.policy` at run start), numbers the round from
   `.checkpoint/_loops.json`, reads `SDLC_NONINTERACTIVE` itself, and records the round. `finish`
   copies `policy` and `loop_rounds` into `_telemetry.json`, so the model writes neither.
   - The rounds belong to one run. The resolver mints `plan.run_id` on a fresh run and returns the
     saved one on `--resume`; the orchestrator copies it into `_run.json`, and `_loops.json` keeps
     only rounds carrying the same id. A fresh run that reuses the slug starts at round 1, and a
     resume keeps counting, even if `_run.json` were rewritten (a resume does not rewrite it). A
     `--dry-run` mints none (`run_id: null`), so two previews stay identical and diffable.
   - An aspect-aware phase is judged once, after its whole fan-out, on the summed count lines of
     every aspect. The orchestrator passes how many aspects ran (`--aspects N`); unless exactly N
     well-formed lines arrive for each key, the round is unread, so a garbled aspect line never
     sums into a clean round. Only a match carrying a `name=N` pair is a count line: a prose
     mention such as `AC: see table` is ignored, while `TESTS: failing two` is still unread.
2. **Blocking counts.**
   - Review: the `FINDINGS:` counts at or above `review.min_severity`.
   - Security: the `ISSUES_FOUND:` counts at or above `security.min_severity`.
   - Test: the sum of each `test.require` metric's excess over its tolerance. When
     `allow_waived: false`, waived criteria count as uncovered.
   - QA: the same rule, using `test.require` or, when that is unset, `failing: 0, uncovered: 0`.
     A QA loop or a QA "fix" answer is bounded by `test.max_rounds`, because v1 has no
     `qa.max_rounds` knob.
3. **The stall rule, read literally.** Round *k* stalls when its blocking count is greater than or
   equal to round *k−1*'s. The count must strictly fall across every pair of consecutive rounds.
4. **An unread round never passes.** When the count line is missing, the phase is redone once
   (`repeat`), which recovers a summary that dropped its line. A second unread round in a row is
   `unread` and escalates per `on_cap`. The round never advances and never loops to development.
5. **A review round that skipped a MANDATORY skill is redone.** A clean count with such a blocker
   (`--blocked`) returns `repeat`: the reviewer runs again, with no development round in between.
   A `repeat` round is not a judged round for the stall rule: the next round is compared with the
   last round that was judged.
6. **Escalation.** `cap`, `stall` and `unread` resolve `on_cap` as follows:
   - `continue` advances and records the open findings;
   - `abort` stops with `aborted_at_phase`;
   - `ask` offers continue or abort, and becomes `abort` in a headless run.
   QA `on_findings: ask` offers three choices, each recorded with `--answer`: `fix`, `update-ac`
   (the accepted AC mutation, with its new wording) and `accept` (a known issue for the PR). A QA
   round that then caps or stalls still offers `update-ac` and `accept`, besides continue or abort.
7. **Limits.** A loop phase not named `review` passes its own `loop.max_rounds` to the command
   (`--max-rounds`), because `policy_values` holds only the review phase's limit.
   `security: {mode: loop}` needs `max_rounds` of at least 2 (schema and validator), because a
   single round could never re-check a remediation and would be weaker than `gate`. A capped round
   that skipped a MANDATORY skill is reported as unverified, never as a clean count of 0, and
   escalation always prints the command's reason.
8. **The security loop runs at the gate.** Under `mode: loop`, a gate whose `after` is exactly
   `[security]` is judged by the command; a gate that lists another phase as well stays one-way, and
   the resolver warns about it under the same rule. Each `return` runs the gated remediation, then `security` again on its
   own, outside the parallel group it first ran in. The gate's `min_severity` is the remediation
   threshold, and it is written into the security and remediation prompts.
9. **Delta review.** On each `return`, a review records a git tree of the working tree, built
   through a private copy of the index so the user's staging area is untouched. The tree leaves out
   `docs/plans` and untracked files over 5 MB, so build and data artifacts are never hashed into
   the object store. Only a tree id read back from `_loops.json` ever reaches `git diff`. From round 2,
   `run/cli.mjs delta` hands the reviewer:
   - a copy of the previous round's report;
   - the fix diff, excluding `docs/plans`;
   - every `WONT_FIX: <finding> — <reason>` line the developer returned.
   The reviewer withdraws each such finding (it then counts in `withdrawn`, not in its severity,
   and is listed in the PR) or raises it again. `WONT_FIX` exists only in review-loop rounds; in a
   test, qa or security round nobody can withdraw a finding, so the developer reports a
   disagreement under `BLOCKERS`.
   - The tree is built leniently. An untracked file that cannot be stat'ed (a broken symlink) is
     skipped rather than failing the snapshot. Untracked names are read as literal pathspecs, so
     `*`, `[` or a leading `:` in a file name is never a glob or pathspec magic.
   - **Review re-entry.** Every `return` records a tree, not only a review's. A development round
     started by a `test` or `qa` return, or by a security-loop remediation, writes code after the
     review closed. When the recipe has a review loop, `delta --from <phase>` opens a review *pass*
     on exactly that diff. Every `loop` call of a pass carries the loop phase's own `--kind` and
     `--max-rounds` when it is not named `review`, as 3-loop does. A QA ask answered `fix` counts as such a round, and its other answers
     write no code. The pass is judged under its own label, and only after it advances does the
     phase re-run.
   - **One review budget.** Passes share the review limit with the main loop: a pass may use what
     the main loop and earlier passes left, and always at least one round, so new code is reviewed
     even when the budget is spent. The dry-run estimate therefore still prices one review loop;
     each re-entry can add at most one round past the limit. Under the `goal` policy, no code reaches the PR
     unreviewed. Under `standard` no such round ever occurs, so no pass starts.
10. **Agents report; the orchestrator decides.**
   - `reviewer.md` loses its approval rule, its 3-round cap and `REVIEW_STATUS`. It keeps the
     severity definitions and returns `FINDINGS: critical important suggestion withdrawn`.
   - `tester.md` and `qa-engineer.md` keep only the 3-attempt cap on fixing a test's own code.
   - `qa-engineer` gains an `AC:` line.
11. **`standard` behaves as before.**
    - Review blocks on Critical and Important for the recipe's rounds, then asks: the old pause.
      A headless run cannot be asked, so it aborts there with the round recorded.
    - Test, gate-mode security and QA only record.
    - The resolver's "not enforced yet" warning is gone, because every knob is now enforced.
    - `security.mode: loop` on a recipe with no gate on `security` alone is warned about and
      ignored.

## Related

- Implemented by: #281 (PR-1, resolution), #288 (PR-2, enforcement) and #291 (PR-3, the `goal`
  policy, reporting by policy, evals). All three are merged.
- Relates to:
  - [[decisions/ADR-0018-reviewers-do-not-write-code]]: `security.mode: loop` amends its one-way
    hand-off.
  - [[decisions/ADR-0010-self-healing-micro-loop]]: `loop:` was driven by a prose verdict; it is
    now driven by counters.
  - [[decisions/ADR-0015-the-machine-value-invariant]]
  - [[decisions/ADR-0019-the-run-start-is-one-command]]
  - [[planning/roadmap]]: track L1.
