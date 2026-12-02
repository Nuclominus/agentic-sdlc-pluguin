---
pr: 288
date: 2026-12-02
author: Nuclominus
type: feat
plugins: [android-foundation, sdlc]
roadmap: null
files_changed: 31
---

# PR #288 — the orchestrator enforces orchestration policies (ADR-0045 PR-2)

> `feat` · merged 2026-12-02 · by @Nuclominus

## Summary

PR-2 of track L1. The orchestrator now acts on the resolved orchestration policy. Every judged
round is decided by one deterministic command that compares the agent's count line with
`plan.policy`. Verdict prose never decides. That covers every review, test and qa round, and
every security round under `security.mode: loop`. PR-1 (#281) only resolved the policy, and three
of its knobs worked by accident of where they landed. Every knob is enforced now.

The point is the strict run the track exists for. Under `goal`, review loops on a Suggestion.
Tests must end with `failing=0 skipped=0 uncovered=0`. Security re-checks its own remediation.
QA asks the user instead of grinding on. `standard` stays as it was: review blocks on Critical and
Important for the recipe's rounds, while test, qa and gate-mode security only record.

## What changed

- **A machine judge: `run/loop.mjs`, behind `run/cli.mjs loop` and `delta`.**
  - `loop` parses `FINDINGS:` / `TESTS:` + `AC:` / `ISSUES_FOUND:` and computes the blocking count.
    It applies the stall rule (round k stalls when its blocking count is ≥ round k−1's) and
    `global.on_cap`. It reads `SDLC_NONINTERACTIVE` itself, so headless `ask` becomes `abort`.
  - Its answer is one of `advance`, `return`, `repeat`, `ask`, `cap`, `stall` or `unread`. A round
    with no parsable line is `unread`, never clean: it is redone once, then escalated.
  - `--answer` records the user's choice.
  - Thresholds come from `_run.json.policy_values`, copied verbatim from `plan.policy`. Rounds live in
    `.checkpoint/_loops.json`, and `finish` copies `policy` and `loop_rounds` into telemetry. Both
    are machine-owned.
- **Rounds belong to one run.** The resolver mints `plan.run_id` on a fresh run and returns the
  saved one on `--resume`. It is null under `--dry-run`, so plans stay diffable. `_loops.json` only
  counts rounds carrying that id. As a result, a fresh run that reuses a slug starts at round 1, and
  a resume keeps counting. A resume no longer rewrites `_run.json`.
- **Delta review and `WONT_FIX`.** From round 2, `delta` gives the reviewer a copy of its last report
  and the diff since the tree that round saw.
  - The tree is written through a private copy of the index, so the user's staging area is never
    touched. Untracked files over 5 MB are left out, and file names are literal pathspecs.
  - In a review round the developer may return `WONT_FIX: <finding> — <reason>`. The reviewer
    withdraws the finding, counted under `withdrawn` and listed for the PR, or raises it again.
    Elsewhere, a disagreement is a blocker.
- **No code reaches the PR unreviewed.** Some development rounds start after the review loop closed:
  a test or qa `return`, a QA ask answered `fix`, or a security-loop remediation. Each opens a
  review *pass* on exactly that diff (`delta --from <phase>`) before the phase re-runs.
  - Passes share the review budget with the main loop. A pass gets whatever is left, and always at
    least one round.
  - Under `standard` none of these rounds happen.
- **Orchestrator (`SKILL.md`).**
  - 3-judge replaces the verdict read.
  - 3-escalate (`continue` / `abort` / `ask`) replaces both the pause at `max_rounds` and the
    non-blocking 3-attempt `capped` path.
  - 3-qa-ask offers fix, update the AC (an accepted mutation), or accept as a known issue.
  - 3-gate loops security under `mode: loop`, but only through a gate whose `after` is exactly
    `[security]`. The resolver warns on any other shape. A security loop needs `max_rounds >= 2`,
    which the schema and validator enforce.
  - An aspect-aware phase is judged once, on the summed lines of `--aspects N`. If any aspect's line
    is missing or garbled, the round is unread.
- **Agents.**
  - `reviewer.md` drops its approval rule, its 3-round cap and `REVIEW_STATUS`, and returns
    `FINDINGS: … withdrawn=N`.
  - `tester.md` and `qa-engineer.md` keep only the 3-attempt cap on a test's own code. QA gains an
    `AC:` line.
  - Security and remediation prompts use the resolved gate threshold instead of a hard-coded
    Critical/High.
  - The documentation prompt lists known issues, AC changes, findings left open at a cap, and
    withdrawn findings.
- **Review.** Four read-only review rounds found 7, 8, 5 and 3 findings, all fixed test-first in
  this PR. No closed finding reopened. Each later round's findings sat in code the previous fixes
  had added: re-entry, passes, aspect sums and the run id. One was a real recurrence: the first
  round's `--kind review --max-rounds` fix had not reached the new re-entry path. The rounds stopped
  there in favour of a live run.
- **Tests:** 1505 pass locally, CI green.

## Live run

- **Setup.** One real interactive `/sdlc:start --policy=goal` on 2026-12-02, in a throwaway worktree
  of an Android app. The task was a Jira ticket: Room `exportSchema` plus migration tests. The setup
  was `claude --plugin-dir` pointing at this branch, `goal.yaml` as a project policy, and
  `android-feature` without its documentation phase.
- **What it confirmed.**
  - Review round 1 returned `suggestion=2`, and the round looped even though the reviewer's prose
    said "approve".
  - The developer answered both suggestions with `WONT_FIX`. The reviewer checked the reasons against
    the code and withdrew both (`withdrawn=2`, `advance`).
  - Test advanced with one AC waived. The waiver surfaced in the run summary as a manual device check.
  - Security was judged under `mode: loop`, came back clean, and remediation was skipped. QA was
    clean.
  - `loop_rounds` and `policy: goal` landed in telemetry. The run cost $6.09 against a $39.50 cap.
- **What it did not exercise:** the QA ask gate, cap and stall, a test or security loop-back, and
  review re-entry. Only unit tests cover those so far.
- **Caveat.** `plan.roots.sdlc_plugin_root` still resolved to the installed cache. `--plugin-dir`
  over an installed copy mixes versions: the agents and `SKILL.md` came from the branch, but the
  resolver's root did not.

## Changed areas

- [[components/sdlc]]
- [[components/android-foundation]]: the README's agent-roster line only.
- [[architecture/pipeline-orchestrator]]: 3-judge, 3-escalate and the security loop.

## Decisions & rationale

- [[decisions/ADR-0045-orchestration-policies]]: this PR implements its enforcement half. The
  addendum records the choices made on the way:
  - the stall rule read literally;
  - `test.max_rounds` bounding QA;
  - unread rounds escalating;
  - a clean review round that skipped a MANDATORY skill is redone;
  - run-scoped rounds;
  - review re-entry sharing one budget.
- [[decisions/ADR-0018-reviewers-do-not-write-code]]: amended for `security.mode: loop`. Findings
  still reach code only through the developer. What changes is that `security` re-checks the result.
- [[decisions/ADR-0015-the-machine-value-invariant]]: round numbers, threshold sums and stalls are
  the command's values. The model copies them and never computes them.

## Planning

- [[planning/roadmap]]: L1, PR-2 of 3.
- [[planning/l1-orchestration-policies]]: PR-3 is next — `goal.yaml` shipped in the plugin,
  `/sdlc:report` by policy, and evals. A second live run should target the paths this one never
  reached.
