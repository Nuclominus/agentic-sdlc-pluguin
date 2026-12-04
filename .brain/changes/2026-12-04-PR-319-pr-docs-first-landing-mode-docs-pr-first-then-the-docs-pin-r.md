---
pr: 319
date: 2026-12-04
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 24
---

# PR #319 — pr-docs-first landing mode — docs PR first, then the docs pin rides on the code PR

> `feat` · merged 2026-12-04 · by @Nuclominus

## Summary

`/sdlc:land` gains a second PR landing mode for docs-repo projects. With
`landing.mode: pr-docs-first` in `.sdlc/sdlc.local.yaml`, a branch lands through two pull requests,
docs first. The docs PR merges into the docs main branch, then `land` pushes one commit,
`chore: pin docs submodule at <sha>`, onto the existing code PR, which merges carrying the code and
the pin. There is no bump PR. The code PR stays the unit of review, and the code base branch never
points at docs that do not describe it. `pr` mode (code first, three PRs) and `local` mode are
unchanged. Closes issue #315. The decision is [[decisions/ADR-0049-pr-docs-first-landing-mode]].

## What changed

- **Config and stages.** `landing.mode` accepts `pr-docs-first`. New stages with a prefix of their
  own, so no `pr:*` check branches on the mode: `awaiting-decision -> docs-first:docs-merging ->
  docs-first:pin-pushed -> docs-first:code-merging -> landed`. Each stage fails and resumes at
  itself and stays abandonable while the code PR is not merged.
- **Engine (`tools/land/land-pr.mjs`).** The docs-first flow is dispatched by stage inside
  `landPrPass` and shares `requestMerge`, `openDocs`, the closed-docs-PR replacement and
  `--accept-docs-rewrite` with `pr` mode. `neutraliseGitlink` runs only on the `pr` path.
- **Gates before the docs merge.** The code PR must be open, same-repository and target
  `base_branch` before anything is pushed. Every `docs-first:docs-merging` pass checks again, and
  also refuses (`refuseUnpinnableDocs`, step `pin`) when the base gitlink has left the docs main
  branch so the pin could not follow. A failed gate turns the docs PR's auto-merge off.
- **The pin (`ensurePin`).** It is idempotent and runs on every `docs-first:code-merging` pass.
  - The pin value is the base gitlink when it already covers the docs merge, and the docs merge when
    it descends from the base gitlink. Otherwise the stage fails as diverged.
  - When the base moved its gitlink since the fork point, the base is merged into the branch first,
    so the code PR does not conflict.
  - It is built only on the code PR's head: local commits the PR lacks are refused, never pushed
    unreviewed.
  - The PR is read again just before the push. The code PR then merges with
    `--match-head-commit` set to the commit `land` verified.
- **Early and odd merges.**
  - A code PR merged by hand before the pin still lands, with a warning that says whether the base
    gitlink is on the docs main branch.
  - A merge that races the pin push is recognised through `pin_pushed`: the local branch is rewound
    and the branch lands with the same warning.
  - In both PR modes, a code PR merged into another branch no longer counts as landed.
    `followNewCode` follows a replacement code PR from the branch into `base_branch` instead.
- **abandon (`retire.mjs`, `retractDocsFirst`).** It turns off the code PR's auto-merge and closes
  an open docs PR, refusing when it cannot. A docs PR that already merged gets a warning pointing
  at a revert. `abandon` is refused once a code PR from the branch merged into `base_branch`.
- **status and doctor.** Rows carry `landing`. The handoff prints the mode and the docs-first stage
  chain. `heldCodePr` points at a closed, retargeted or elsewhere-merged code PR instead of telling
  the user to wait for the docs PR. `gh-auth` and `landing-pr-closed` cover both PR modes, and
  `docs-without-code` never fires for a docs-first branch.
- **Release.** `sdlc` 3.7.0 -> 3.8.0, with a CHANGELOG entry under Unreleased.
- **Tests.** `land-pr-docs-first.test.mjs` has 36 cases on the real-git harness with the fake gh and
  protected mains, plus two new cases in `land-pr-mode.test.mjs`. Full `tools/sdlc-lint` suite:
  1797/1797.
- **Review.** Three review rounds after an in-branch two-round review. All Important findings and
  the round-2 Minors are fixed with a test that failed first. Three round-3 Minors stay open (see
  Planning).

## Changed areas

- [[components/sdlc]]: `tools/land`:
  - `land-pr.mjs`, `land.mjs`, `state.mjs`, `config.mjs`, `pr.mjs` (`--match-head-commit`);
  - `retire.mjs`, `status.mjs`, `doctor.mjs`;
  - `commands/land.md`, orchestrator Step 6b, the `init` scaffold comment.
- [[architecture/docs-repo-worktrees]]: new "PR docs-first landing mode (ADR-0049)" section.
- `docs/CONFIGURATION.md` and `docs/WORKFLOW.md` (stage diagram).

## Decisions & rationale

- [[decisions/ADR-0049-pr-docs-first-landing-mode]] (new). Docs first gives up ADR-0048's
  safe-direction argument for this mode only: between the docs merge and the code merge, the docs
  main branch describes code that is not on the base branch. In exchange there is no third PR, and
  the gitlink moves in the code PR it documents. Every gate therefore runs before the docs merge,
  because a merged docs PR cannot be taken back.
- [[decisions/ADR-0048-pr-landing-mode]]: unchanged, except two shared fixes. A code PR merged into
  another branch fails instead of landing, and a replacement code PR is followed.
- The mode is a hard-coded stage machine in the deterministic land tool. The ADR-0045 orchestration
  policies do not reach landing. A declarative description of landing modes is not worth it at
  three modes.

## Planning

- [[planning/roadmap]]: K3-j done.
- [[planning/backlog]]: K3-j delivered. Still owed: one land on a real GitHub repository pair, and
  three replacement-lookup Minors:
  - a reused branch name can pick up an old merged PR;
  - `status` checks "merged into another base" before "a replacement exists";
  - `abandon` checks for a merged replacement only when the recorded code PR is not open.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
