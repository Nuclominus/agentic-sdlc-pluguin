---
pr: 276
date: 2026-12-01
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 39
---

# PR #276 — land, abandon and cleanup for docs repo worktrees

> `feat` · merged 2026-12-01 · by @Nuclominus

## Summary

This is the third of six PRs in the docs-repo series. It implements the landing itself and the two
ways a task worktree ends:

- `land` merges the docs branch, then the code branch, then bumps the gitlink. It runs under the
  global merge lock, in a detached `_integration` worktree, and never touches the user's main
  checkout.
- `abandon` and `cleanup` retire a worktree without ever losing unmerged work.

`status` and the `/sdlc:land` command follow in PR-4. A project without a `docs_repo` key is
unaffected.

## What changed

- **`land <branch> [--docs-only] [--keep] [--wait <sec>]`** (`land.mjs`, `landing-steps.mjs`)
  - The order is the contract: docs merge → code merge (gitlink changes on the branch neutralised
    to the base's) → bump → push docs main → push code base → `landed` → cleanup. Every stage is
    persisted before the next irreversible step.
  - Nothing is pushed until all three merges are clean locally. A rejected code push gets one
    retry that refetches both remotes, so the gitlink never moves backwards.
  - Fencing (K3-e): the exact lock content is re-checked right before every push. A lost lock
    stops the landing without pushing.
  - Resume: a local failure restarts the local landing. Once docs reached docs main (persisted or
    detected by sha), only the code side is redone, so the gitlink always ends equal to docs main.
  - It refuses up front on uncommitted or off-branch work in the code worktree or the docs checkout,
    on unsealed runs, when a remote branch is ahead of the local one, when `_integration` is not
    this repo's own detached worktree, and when the lock is busy (exit 3).
  - It refuses when another unfinished branch already has docs on docs main but not its code, at
    any stage — checked again under the lock after the fetch.
- **`abandon <branch>`** runs its loss guards first, then pushes an unpushed docs branch and
  removes the worktree. Without `--discard-docs` it refuses on uncommitted docs, other unpublished
  docs branches, tags or stash; uncommitted or detached code work needs the separate
  `--discard-changes`. It refuses outright once docs reached docs main. It never deletes the code
  branch and never removes an adopted worktree.
- **`cleanup <branch>`** works after `landed`. It refuses on the same losses plus docs commits made
  after landing. It deletes the code branch only when merged into the base, and the remote docs
  branch only when it holds nothing beyond docs main (`--force-with-lease`).
- **State.** A sticky `docs_published` sha remembers docs that are, or may be, on docs main;
  `abandon` and `mark in-progress` refuse until `land` finishes. Doctor reports such a branch as
  `docs-without-code` and gains `plans-not-ignored`.
- **Run records survive.** Until the run archive ships (PR-5b), `docs/plans/<slug>/` directories
  are copied to `<git-common-dir>/sdlc/runs/<branch>/<slug>/` before any worktree removal, and a
  second copy of the same slug goes to `<slug>.<n>` instead of being dropped.
- **`setup`.** In docs-repo mode `docs/plans` must be git-ignored (D31). A re-setup reuses a kept
  code branch and restores a pushed docs branch across any number of cycles.
- **Testing.** Real-git tests cover the happy path with bump equality, docs-only and no-docs
  paths, conflicts on both sides, a retry against a moved remote, a crash after an unpersisted docs
  push, fencing at both pushes, the main checkout staying byte-identical, and every loss guard.
  1296 tests are green.
- **Review history.**
  - Per-task reviews, a final whole-branch review and a fix wave, then several read-only review
    sessions on the PR; rulings R1–R59 are recorded in [[architecture/docs-repo-worktrees]].
  - The most useful catches: `abandon` could delete the last copy of docs commits; a fresh docs
    merge could overwrite the record of docs already on main; another branch's docs could reach
    main without its code through stages other than `docs-pushed`; an early resume failure could
    leave the gitlink behind docs main.
  - Three minors were deferred: guards before the docs fetch when no docs sha is recorded (false
    refusal only), a duplicate run-record copy on a retried abandon, and a doctor crash on a
    hand-edited state without `worktree`.

## Changed areas

- [[components/sdlc]]
- [[architecture/docs-repo-worktrees]]

## Decisions & rationale

- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]: the decision this implements.
  - D9: docs never reach docs main without the code, and the gitlink ends equal to docs main.
  - D14: `land` cleans up after itself and `abandon` never loses unmerged work.
  - D19: neutralise gitlink changes on the branch; only `land`'s own bump moves it.
  - D23: `land` refuses while a run is unsealed.
  - D31: `docs/plans` is a git-ignored directory in docs-repo mode.

## Planning

- [[planning/roadmap]]: advances K3. This is PR-3 of 6, and backlog K3-e (fence the merge lock
  before each push) is done. K3-f (`--docs-only` after a squash or rebase merge) was added.
- Next is PR-4: `status` with the landing handoff and the `/sdlc:land` command.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
