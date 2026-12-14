# PR #313 review — round 3

PR: `feat/land-pr-mode-surface` → `develop`, head `ef4ee69`.
Read-only review of the fixes for [round 2](pr313-review-round2.md), and of regressions they introduce.
Line numbers refer to the files at `ef4ee69`.

Verdict: **0 Critical, 1 Important, 3 Minor.** I-a, I-b, M-a (wording), M-c, M-d, M-e, M-f and
M-g are fixed. The M-b fix is correct in code, but its new assertion does not prove it. M-h is
still deferred.

Test run: `land-pr-mode.test.mjs` **38/38 pass** on an exported copy of `ef4ee69`. Mutation checks
(each in a scratch copy, then running the matching test):

| Mutant | Test | Result |
|---|---|---|
| n4: old `docsCheckout` (R2 I-b) | "status finds the docs PR through the integration checkout …" | fails (good: I-b now proven) |
| n2: drop the `code-pr` "closed without merging" condition in `liveOverFailure` (M-e) | "status keeps a failed row's own next step when the failure came after the merge" | fails (good) |
| n1: drop `!earlyDocs.has(s.branch)` in doctor (M-b) | "a docs PR merged by hand before the code PR …" (asserts one `docs-without-code`) | **still passes** |

---

## Round-2 fixes

| R2 | Status | Note |
|---|---|---|
| I-a revert advice is a dead end | fixed | The advice is gone from `retire.mjs:197`, `doctor.mjs:24` (`STUCK`) and `status.mjs:149`. The ADR-0048 consequence is extended, including the cross-branch note. See m-2 for the "hand edit" wording. |
| I-b I2 test not proving | fixed | `submodule deinit -f` plus a `waiting.number` assertion; n4 fails as it should. |
| M-a refusal names no remedy | fixed, but one remedy is unsafe | See I-c. |
| M-b duplicate `docs-without-code` | fixed in code, **not proven** | See m-1. |
| M-c bump never "wait" | fixed | `status.mjs:154`: land only when mergeable is not `MERGEABLE`. The unit test covers MERGEABLE, CONFLICTING and UNKNOWN. |
| M-d "check gh" for a missing checkout | fixed | `status.mjs:144`. |
| M-e failed row hides its own next step | fixed | `status.mjs:203-205`; proven by n2. |
| M-f `land.md` line 32 / step 5 | fixed | Consistent with the PR landing mode section. |
| M-g non-required failing checks | fixed | "checks are failing on …; fix the required ones". |
| M-h `gh auth status` other host | deferred | Unchanged. |

---

## Important

### I-c. The abandon refusal advises "land once", which can merge the code PR the user is abandoning

- `retire.mjs:196`: "… run git submodule update --init <path> in the main checkout (or land
  <branch> once, which recreates the integration checkout), then abandon again".
- This refusal comes from `abandon` at `pr:code-merging`, where the code PR is still open. A
  `land` there does not only recreate `_integration`. `landPrPass` goes on to `advanceCode` →
  `requestMerge` (`land-pr.mjs:60-88`):
  - with auto-merge off, it runs `gh pr merge --auto`, which merges at once when the PR is clean;
  - if that is refused, it tries a **direct** merge.
- Failure scenario: the user decides to drop branch B. Earlier they turned auto-merge off on its
  code PR, or the repository disallows auto-merge, and the base is unprotected. The task worktree
  and `_integration` are gone, and the main submodule is not initialised. `abandon B` refuses with
  the message above, and the user (or the agent, following the refusal text) runs `land B`. The
  code PR merges, and the docs PR follows. The opposite of what was asked happens, and abandon is
  now closed for good.
- Fix: drop the "or land <branch> once" alternative from this refusal. Keep only
  `git submodule update --init <path>`. Use `state.docs_path` there, since `docsRepoFor` looks at
  `state.docs_path`, not `cfg.path`. Alternatively, query the docs PR by URL
  (`gh pr view <docs_pr.url>`), which needs no checkout and makes the refusal unnecessary. Note
  that `status.mjs:144` (M-d) returning `/sdlc:land` for a missing docs checkout is fine: that is
  the landing path, which the user already chose.

---

## Minor

### m-1. The M-b assertion passes without the dedupe

- Test: "a docs PR merged by hand before the code PR: doctor errors, status notes it, abandon
  refuses", last two lines.
- It sets `docs_commit` to `docsR("rev-parse", "main")`, the merge commit that the fake gh created
  in the bare docs remote. `docsOnMainLocally` (`doctor.mjs:280-289`) first runs `cat-file -e
  <sha>` in `_integration/<path>`. That repository never fetched the merge, so the generic check
  is false anyway, and only one finding appears even with the dedupe removed (mutant n1 passes).
- Fix: use a docs commit that exists locally (`p.docsTip`, the docs branch tip), and run
  `git -C <fx.clone>/.worktrees/_integration/<DOCS> fetch origin` before calling doctor. Then
  check that n1 fails, with two findings.

### m-2. "a hand edit of the branch's land state" names neither the file nor the edit

- `doctor.mjs:24` (`STUCK`), `retire.mjs:197`, `status.mjs:149`.
- The user is told that only a hand edit clears the branch, but not which file
  (`<git common dir>/sdlc/land/<encoded branch>.json`) or what to change. Should `stage` become
  `abandoned`? What about the worktree, the branches, the open code PR and the run records that a
  real `abandon` would clean up?
- An agent following this text has to guess, and a wrong edit (for example `stage: "landed"`) lets
  `cleanup` delete branches.
- Fix: name the file path (doctor already knows `ctx.commonDir`, and `stateKey`), say "set
  `stage` to `abandoned`", and add that the worktree, branches and the code PR then have to be
  removed by hand. Alternatively, point at a backlog item for a supported
  `abandon --force-docs-merged` path.

### m-3. (unchanged R1 M6 / R2 M-h) `gh auth status` can fail for an unrelated host

- `doctor.mjs`, `ghAuth`. Deferred by the author; still applies.

---

## Checked, no finding

- `liveOverFailure` (`status.mjs:203-205`) covers the steps the engine actually raises: `gh-*`
  from `GhFailed`, `code|docs|bump-pr-merge` from `requestMerge`, and `code|docs|bump-pr`. The
  `docs-pr` rewritten case keeps its own next step while the docs PR stays CLOSED, because
  `waiting` then reads CLOSED, which is not followed live.
- The early-docs set in doctor is filled by `prModeFindings` before the per-state loop runs (both
  inside `inspect`, in that order), so the dedupe works when gh is up. When gh is down, the
  generic check still reports, which is correct.
- The I-b test restores the submodule in `finally`, so later tests in the file are not affected.
  The full file passes.
- There is still no circular import.
