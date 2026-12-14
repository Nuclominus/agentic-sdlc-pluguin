# PR #313 review — round 4

PR: `feat/land-pr-mode-surface` → `develop`, head `e87ffa8`.
Read-only review of the fixes for [round 3](pr313-review-round3.md), and of regressions they introduce.
Line numbers refer to the files at `e87ffa8`.

Verdict: **0 Critical, 0 Important, 3 Minor.** I-c, m-1 and m-2 are fixed. No new import cycle.
This round has only Minor findings, so the review loop can stop here.

Test run: `land-pr-mode.test.mjs` **38/38 pass** on an exported copy of `e87ffa8`. Mutant n1
(`!earlyDocs.has(s.branch)` removed from `doctor.mjs`) now **fails** the early-docs test at
"reported once", so the M-b dedupe is proven.

Import graph: a static scan of `plugins/sdlc/tools/land/*.mjs` finds no import cycles.
- `state.mjs` imports only `node:` modules, so the new `guards.mjs` → `state.mjs` edge cannot close
  a loop.
- `status`, `doctor`, `retire`, `guards`, `land` and `cli` each load on their own without errors.

---

## Round-3 fixes

| R3 | Status | Note |
|---|---|---|
| I-c "land once" in the abandon refusal | fixed | `retire.mjs:196` names only `git submodule update --init ${state.docs_path ?? cfg.path}`. |
| m-1 M-b assertion not proving | fixed | `docs_commit = p.docsTip` plus a fetch in `_integration/<DOCS>`; mutant n1 fails. |
| m-2 hand edit names no file or edit | fixed | `guards.mjs:13-14` `earlyDocsWayOut` names the state file (via `stateFileOf`), the `stage` value and the clean-up by hand. It is used by doctor and retire. The status text points at `/sdlc:doctor`. The test asserts the path. |
| m-3 `gh auth status` other host | deferred | Unchanged; listed again below. |

---

## Minor

### m-4. The manual way out skips the steps that keep run records

- `guards.mjs:13-14` (`earlyDocsWayOut`): "set "stage" to "abandoned" … by hand, then remove the
  worktree and the code and docs branches and close the code PR yourself".
- A real `abandon` does more than that (`retire.mjs:84-95, 257-262`):
  - `removeWorktree` → `preserveRuns` stashes the worktree's `docs/plans` run records before
    `git worktree remove --force`;
  - `markRuns(…, "abandoned")` sets the archived runs' status;
  - `drainRuns` publishes the interim store;
  - `deleteLandRef` removes `refs/sdlc/land/<key>` in the integration docs repo.
- Failure scenario: the user follows the text and runs `git worktree remove --force <worktree>`.
  Any run record not yet archived (in pr mode `finish` defers the archive when docs main needs PRs:
  ADR-0048 Consequences, `archive-pending`) is deleted with the worktree. The runs that were
  archived stay marked as non-abandoned, and the land ref stays behind.
- Fix: add one clause to the text: "before removing the worktree, run
  `node <cli> archive` (or copy `docs/plans/<run>` out)". Also say that the archived runs keep
  their status. Better, as a follow-up: a supported `abandon --docs-merged-early` that skips only
  `refuseEarlyDocs`/`refuseIfDocsOnMain` after its own yes, so the clean-up stays in code. That
  fits a backlog item (K3-*) rather than this PR.

### m-5. (nit) `stateFileOf` duplicates the private `stateFile`

- `state.mjs:50` adds `export const stateFileOf = (commonDir, branch) => join(landDir(commonDir),
  \`${stateKey(branch)}.json\`)`.
- The module already has the same expression as the private `stateFile` a few lines below. If the
  file naming ever changes, the two can drift apart.
- Fix: export the existing `stateFile` (or have one call the other).

### m-6. (unchanged R1 M6 / R2 M-h / R3 m-3) `gh auth status` can fail for an unrelated host

- `doctor.mjs`, `ghAuth`. Still deferred by the author.

---

## Checked, no finding

- `earlyDocsWayOut` is reachable only after `early` (doctor) or `v.state === "MERGED"`
  (`refuseEarlyDocs`), so local-mode messages are unchanged.
- After a hand edit to `stage: "abandoned"`:
  - doctor's pr check skips the branch, because `abandoned` is not in `PR_LANDING`;
  - the generic check skips it, because `codeNotPushed(abandoned)` is false;
  - status hides it, because `abandoned` is in `HIDDEN`.
  So the way out does clear every signal, as the text says.
- `status.mjs:149` "(/sdlc:doctor shows the manual way out)": doctor prints it only when gh is
  authenticated and the docs PR reads `MERGED`, which is exactly when status shows this text.
