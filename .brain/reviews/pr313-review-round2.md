# PR #313 review — round 2

PR: `feat/land-pr-mode-surface` → `develop`, head `d11dcfd`.
Read-only review of the fixes for [round 1](pr313-review-round1.md), and of regressions they introduce.
Line numbers refer to the files at `d11dcfd`.

Verdict: **0 Critical, 2 Important, 7 Minor.** I1, I3 (detection), I4, M1, M2, M5, M7 and M8 are
fixed. I2 is fixed in the code, but its test does not prove the fix. M3 and M4 are fixed but
introduce small regressions. M6 was deferred as agreed.

Test run: `land-pr-mode.test.mjs` **37/37 pass** on an exported copy of `d11dcfd`. Mutation checks
(each in a scratch copy, then running the matching new test):

| Mutant | Test | Result |
|---|---|---|
| m1: old `docsCheckout` (worktree, then `<main>/<path>`, no `isRepo`) | "status finds the docs PR through the integration checkout after the task worktree is gone" | **still passes** (test does not prove I2) |
| m2: drop `if (w.kind === "bump") return land` | "a conflicting bump PR points at land" | fails (good) |
| m3: drop the `refuseEarlyDocs` call in `retractPrs` | "a docs PR merged by hand before the code PR …" | fails (good) |
| m4: `liveOverFailure = false` | "gh unavailable points at gh; a failed row follows …" | fails (good) |

The round-1 mutation (exclusion removed from `doctor.mjs`) now fails the bump-wait test, as the
author reports.

---

## Round-1 fixes

| R1 | Status | Note |
|---|---|---|
| I1 bump conflicting → wait | fixed | `status.mjs:153`. A bump PR always leads to `/sdlc:land`; m2 proves the test. See M-c for a side effect. |
| I2 docs PR from an uninitialised submodule | fixed in code, **not proven by the test** | `status.mjs:111-115` now tries `_integration/<path>`, then the worktree docs, then `<main>/<path>`, each with `isRepo`. See I-b. |
| I3 early docs merge hidden | fixed (detection); **the remedy it suggests does not work** | `doctor.mjs:167` excludes only `CODE_MERGED`. `doctor.mjs:203-206`, `status.mjs:210` and `retire.mjs:186-198` detect and refuse. See I-a. |
| I4 consent wording | fixed | `land.md:47-50`, orchestrator `SKILL.md:2163-2165` and `WORKFLOW.md:316-317` now agree with `CONFIGURATION.md`. |
| M1 "auto-merge is on" when off | fixed | `waitText` states `auto-merge is on/off`. |
| M2 wait on failing checks / changes requested | fixed | See M-g (nit). |
| M3 UNKNOWN → land | fixed; small regression | See M-d. |
| M4 failed rows stale | fixed; regression | See M-e. |
| M5 two pr-mode definitions | fixed | `stageLine` uses `row.pr_mode`; `LOCAL_ONLY` keeps terminal stages without `landing_mode` local. |
| M6 `gh auth status` other host | deferred | Still Minor; listed below as M-h, unchanged. |
| M7 `--accept-docs-rewrite` without its own yes | fixed in the pr-mode section | `land.md:74-78` asks a separate yes, but line 32 contradicts it. See M-f. |
| M8 WORKFLOW lifecycle | fixed | The diagram has the `pr:*` branch; the abandon and `pr-merged-externally` sentences are qualified. |

---

## Important

### I-a. "Revert the docs merge" is a dead end: nothing recognises a revert

- `retire.mjs:197`: "Land the code PR, or revert the docs merge first".
- `doctor.mjs:205`: "… or revert the docs merge in the docs repo".
- `status.mjs:148`: "abandon is closed (or revert that docs merge)".
- `earlyDocsPr` (`status.mjs`) and `refuseEarlyDocs` (`retire.mjs:186-198`) decide only from
  `gh pr view` → `MERGED`. A revert commit on docs main does not change that: GitHub reports the
  PR as `MERGED` forever.
- `refuseIfDocsOnMain` (which runs next in `abandonBranch`) uses ancestry, and a revert does not
  remove the merged commits from main's history either.
- Failure scenario: a reviewer merges B's docs PR early. The code PR is then rejected and closed.
  The user does what the message says and reverts the docs merge on docs main. Then:
  - `abandon B` is still refused ("docs PR #n is already merged …");
  - doctor still reports `docs-without-code` as an **error** on every run;
  - status still says abandon is closed.
  The branch can never leave `pr:code-merging` unless the rejected code is merged. Before
  round 2 the same branch was stuck silently. Now it is stuck loudly, and the suggested way out
  does not work.
- Fix, either:
  - (a) drop the revert advice everywhere and say plainly that only landing the code PR (or a
    human editing the state file) clears it, as ADR-0044 does for `docs-pushed`; or
  - (b) give revert a real exit. For example, an `abandon --docs-reverted` flag (with its own yes)
    that skips `refuseEarlyDocs`/`refuseIfDocsOnMain` after checking that the docs main tree no
    longer contains the docs branch's changes (`git diff <merge>^1 <docs main> -- <paths the
    branch touched>` is empty). Doctor and status could use the same check to stop reporting.
  Option (a) is the smaller change for this PR; (b) belongs in the backlog. Add a test that reverts
  the docs merge and asserts the documented outcome.

### I-b. The I2 test passes with the old `docsCheckout`, so it does not prove the fix

- Test: "status finds the docs PR through the integration checkout after the task worktree is
  gone" (`tools/sdlc-lint/test/land-pr-mode.test.mjs`, around line 566).
- In the harness the main clone's docs submodule is initialised (`fx.clone/<DOCS>` is a repo; the
  early-docs test even runs gh there). So the old fallback `join(mainRoot, cfg.path)` resolves to
  the right repo. The decoy only makes the number collision possible; it never forces gh into the
  code repo.
- Mutation m1 (old `docsCheckout` restored) still passes.
- Fix: after `rmSync(p.wt, …)`, also run
  `git -C <fx.clone> submodule deinit -f <DOCS>` (which leaves an empty directory). Assert
  `waiting.number === docs.number` and `state === "OPEN"`, and check that m1 now fails. Optionally
  give the decoy code PR the *same* number as the docs PR (if the fake numbers per repository), so
  the wrong repo answers with a closed PR.

---

## Minor

### M-a. `refuseEarlyDocs` blocks an abandon that used to work when there is no docs checkout

- `retire.mjs:191-196`. Before round 2, `retractPrs` with no docs checkout warned "docs PR #n left
  open … close it on GitHub" (`retire.mjs:227`) and abandon went ahead. Now abandon is refused
  with "no docs checkout to run gh from", and the message does not say how to get one.
- `docsRepoFor` falls back to `_integration/<docs_path>`, which exists after any pr-mode land pass,
  so this is rare. It happens after `_integration` is removed together with the task worktree,
  with the main submodule not initialised.
- gh failing on the docs repo only (for example a token without access to it) now refuses too.
  The code repo look-up already refused on gh failure, so only the docs-only case is new.
- Refusing when the answer is unknown is the safe choice, and I agree with it. The gap is the
  wording.
- Fix: add the remedy to the refusal, for example
  `git submodule update --init <path>` in the main checkout, or "check gh access to the docs
  repo", then abandon again. Optionally, query by URL (`gh pr view <docs_pr.url>`), which needs no
  checkout at all, since the state already records `docs_pr.url`.
- Nit: `refuseEarlyDocs` runs twice per abandon (the `checkOnly` pass and the real pass), so two
  `gh pr view` calls.

### M-b. Two `docs-without-code` errors for one early docs merge, with different fixes

- `doctor.mjs:167` now includes `pr:code-merging` in the local ancestry check, and
  `doctor.mjs:203-206` adds the gh-based check.
- In a real run `docs_commit` is recorded (the orchestrator's `mark`). When the docs PR is merged
  with a merge commit, both checks fire for the same branch, with fixes `land B` and `get code PR
  #m merged, then land B; or revert …`.
- The tests do not show this, because `prepared()` sets no `docs_commit` in the early-docs test.
- Fix: in pr mode, skip the generic check when the gh check already fired for that branch (or
  drop `pr:code-merging` from the generic check when `cfg.landing.mode === "pr"` and gh is up).

### M-c. A waiting bump PR is never shown as "wait"

- `status.mjs:153`. Fixing I1 by mapping every bump state to `/sdlc:land` also removes the "wait"
  for a healthy bump PR (OPEN, auto-merge on, checks pending).
- The agent or user is then told to run `land`, which only reports the same wait. That goes
  against `land.md:70-71` ("never poll").
- Fix: return `land` for a CONFLICTING or UNKNOWN-mergeable bump, and the usual `wait for bump PR
  #n …` otherwise. The engine already rebuilds a conflicting bump, so only that case needs `land`.

### M-d. "check gh" is shown when gh is fine but no docs checkout exists

- `status.mjs:144`. `viewLandingPr` returns `UNKNOWN` with reason `no docs checkout to query gh
  from`. `prNextAction` maps every `UNKNOWN` to `check gh (installed, gh auth status, network), …`.
- Fix: branch on the reason. For a missing checkout, say `git submodule update --init <path>` (or
  run `land`, which recreates `_integration`).

### M-e. A failed row whose PR already merged hides the failure's own next step

- `status.mjs:202-204`. `liveOverFailure` replaces `last_error.next_action` with the plain
  `/sdlc:land <b>` whenever the waiting PR is `MERGED`.
- Some failures happen *after* the merge and recur on every land. Example: ADR-0048 D6's
  `code PR #n merged <sha>, but <b> is at <sha>: commits after the merge are not on <base>`, which
  `advanceCode` raises with a code PR that is `MERGED` (`land-pr.mjs:208-210`). Its next step
  ("move those commits to a new branch … or reset …") is replaced by a plain land, which fails the
  same way.
- The handoff still prints "Its next step: …" under Merge stage, so it is recoverable; hence Minor.
- Fix: follow the live state only when it *changes* the failure's premise. For example, use
  `MERGED` only when `last_error.step` is a gh step (`gh-*`) or `*-pr-merge`, and use `OPEN` with
  auto-merge for `*-pr` "closed" failures. Otherwise keep `last_error.next_action`.

### M-f. `land.md` still says to add `--accept-docs-rewrite` without asking

- `land.md:31-33` ("The exceptions: add `--docs-only` or `--accept-docs-rewrite` to `land` when the
  handoff's next step names it") and step 5 (`land.md:56-57`) contradict the new separate-yes rule
  at `land.md:74-78`.
- Fix: in line 32 and step 5, add "after its own yes (see PR landing mode)" for
  `--accept-docs-rewrite`.

### M-g. (nit) "fix the failing checks" also fires for non-required checks

- `status.mjs` `prNextAction`: `w.checks?.fail` counts every failing check in the rollup.
  Auto-merge still merges when only optional checks fail, so the advice can be wrong.
- `gh pr view` has no "required" flag in `statusCheckRollup`, so wording such as "checks are
  failing on code PR #7; if they are required, fix them …" is enough.

### M-h. (unchanged from R1 M6) `gh auth status` can fail for an unrelated host

- `doctor.mjs:182`. Deferred by the author; still applies.

---

## Not a finding, recorded for context

- In pr mode an early docs merge on branch A does not block other branches. `land.mjs:90` calls
  `refuseOverlap` without `onMain`, and `blockKind` is `null` for `pr:*`. B's bump PR then carries
  A's early docs to the base. Doctor's error is the only signal. That matches ADR-0048's choice not
  to block across branches in pr mode; worth one sentence in the ADR consequences if intended.
- No circular import was introduced: `doctor.mjs` → `status.mjs` (`earlyDocsPr` added), and
  `status.mjs` still imports neither doctor nor retire.
