---
pr: 274
date: 2026-11-30
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 25
---

# PR #274 — setup, mark and doctor for docs repo worktrees

> `feat` · merged 2026-11-30 · by @Nuclominus

## Summary

This is the second of six PRs in the docs-repo series. It makes the first verbs of
`plugins/sdlc/tools/land/` real:

- `setup` creates a task worktree, or adopts an existing one, with its own docs-submodule checkout
  on a same-named docs branch.
- `mark` records the stages the orchestrator will drive.
- `doctor` reports docs-repo health and, only when a flag is passed, repairs it.

`/sdlc:init` and `/sdlc:doctor` now know about `docs_repo`. A project without that key is
unaffected. `land`, `status`, `abandon` and `cleanup` are still stubs.

## What changed

- **`setup <branch>`**
  - It creates `<worktrees_dir>/<branch, / → ->` from `<remote>/<base_branch>`, or from `--from`.
    Branches are created with `--no-track`, so a bare `git push` can never reach the base branch.
  - It initialises the docs submodule in the new worktree, cuts the docs branch, and scopes
    `submodule.<name>.ignore=all` to that worktree through `extensions.worktreeConfig`.
  - It refuses when:
    - the worktrees directory is not git-ignored;
    - the branch already has a live state (re-setup is allowed only after `cleaned` or
      `abandoned`);
    - the name is reserved: the docs main branch, the base branch, or `_integration`.
  - A re-setup keeps the earlier attempt in `previous_attempts` and reuses a code branch that
    `abandon` kept.
  - Any failure after `worktree add` removes what setup created. It never deletes a reused branch
    or an adopted worktree, and no state is written for a failed setup.
  - A local `--from` skips the code-repo fetch.
- **`setup --adopt <path>`** takes over a worktree a harness already created. Only after the state
  is written does it unset an upstream that points at the base branch or the docs main branch.
- **`mark`** is the only writer of `in-progress`, `docs-committed`, `pr-open` and
  `awaiting-decision`. Re-entering a run after a local landing failure goes through
  `awaiting-decision`. Re-marking the current stage is an idempotent no-op that still merges
  `--run`/`--pr`, so an orchestrator retry after a crash cannot fail.
- **`doctor`**
  - It reports these findings: `git-version` (minimum 2.33.0, the lowest the probe tests passed
    on), `worktrees-ignored`, `gitmodules-without-config`, `docs-plans-overlap`,
    `config-warnings`, `stale-lock` / `lock-held` / `lock-unreadable`, `stale-leftovers`,
    `parked-live-lock`, `failed-branches` and `corrupt-state`.
  - It is read-only unless `--release-lock` or `--sweep-stale` is passed.
  - `--release-lock` goes through the new `releaseStaleLock`. It re-judges the holder under the
    reclaim mutex and removes the lock only if the content is unchanged.
  - `--sweep-stale` never touches a file whose parking pid is alive or that is younger than 10 s.
    A `.stale` that still holds a running process's lock is reported as `parked-live-lock`, for a
    human to resolve.
  - The unconditional `releaseLock` export was removed.
- **Skills.**
  - `/sdlc:init` scaffolds a commented `docs_repo:` block when `.gitmodules` exists. It warns when
    the submodule path overlaps `docs/plans`. It adds the worktrees directory to `.gitignore`
    only after approval, and never in a non-interactive session.
  - `/sdlc:doctor` folds the land findings into its report and runs the write flags only after
    approval.
- **Config and paths.** Config is always read from the main checkout. State and lock resolve to the
  project's common dir from every cwd, including inside the docs submodule.
- **Testing.** Real-git fixture tests cover every refusal, cleanup path, finding id and injected
  race. 1197 tests are green.
- **Review history.**
  - Each task had its own review, then the whole branch had a final review and a fix wave.
  - The fix wave introduced a regression in `mark`, which was fixed separately.
  - Two read-only review sessions on the PR then raised 9 Minor issues, all fixed. The most
    useful catches were:
    - `--no-track`: new branches tracked the base branch;
    - `--sweep-stale` could delete a parked live lock;
    - a failed adopt could leave the user's worktree without its upstream.

## Changed areas

- [[components/sdlc]]
- [[architecture/docs-repo-worktrees]]

## Decisions & rationale

- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]: the decision this implements.
  - D5: worktree creation is a CLI verb that can also adopt an existing worktree.
  - D6: worktrees live inside the project and must be git-ignored.
  - D8: a lock whose holder is still alive is left for a human to decide.
  - D21: when a new run may start.
  - D26: minimum git version pinned by the probes.
- [[decisions/ADR-0030-the-project-sdlc-directory-is-ours]]: config lives only in
  `.sdlc/sdlc.local.yaml`, read from the main checkout.

## Planning

- [[planning/roadmap]]: advances K3. This is PR-2 of 6, and backlog K3-d (doctor sweeps `.stale`
  leftovers) is done.
- Next is PR-3: `land`, `abandon` and `cleanup`. It carries:
  - fencing before each push (K3-e);
  - exit 3 passing through setup's refusal wrapper;
  - whether re-setup restores a docs branch that `abandon` pushed.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
