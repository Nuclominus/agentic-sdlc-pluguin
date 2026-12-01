---
pr: 280
date: 2026-12-01
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 16
---

# PR #280 — docs_repo mode in the pipeline

> `feat` · merged 2026-12-01 · by @Nuclominus

## Summary

This is the fifth PR of the docs-repo series. It wires docs-repo mode into the pipeline itself:

- the resolver reports the branch's docs-repo state in the run plan and halts a run that cannot
  start safely;
- the orchestrator adopts the worktree, records every stage with `mark`, and ends each run with the
  handoff and a "land now?" question;
- the document-writer commits docs into the submodule and keeps one PR current across runs.

Projects without a `docs_repo` key behave as before: the stable prompt prefix, the worktree guard
and the start window are unchanged. The plan gains `docs_repo: null` and the documentation
prompts changed text, so prompt caches refresh once.

## What changed

- **Resolver** (`tools/resolve/plan.mjs`). `plan.docs_repo` carries `path`, `branch`, `stage`,
  `worktree`, `worktrees_dir`, `managed`, `in_main_checkout`, `can_start_run`, the D31 probes
  (`plans_outside`, `plans_ignored`, `plans_tracked`, `state_worktree`) and the fixed `rules` text
  every agent receives. It halts before anything is created when:
  - the run starts in the main checkout (with the `/sdlc:land setup <branch>` hint and the real
    worktree path);
  - HEAD is detached, or the branch is past the point where a run may start;
  - `docs/plans` is a symlink, resolves outside the worktree, is not git-ignored or is tracked on
    the branch (D31; a git-tracked symlink is sent to `/sdlc:doctor`, D36);
  - the branch's state records a different worktree.

  A blocking dependency is still reported first; `--dry-run` never halts on these. A docs_repo
  project whose yaml fails to parse gets one "docs_repo disabled" warning.
- **Orchestrator** (`skills/pipeline-orchestrator/SKILL.md`).
  - Step 2 adopts an unmanaged worktree (printing every adopt warning) and marks `in-progress
    --run <slug>`; a resume never marks a stage backwards.
  - After the documentation phase's checkpoint: `docs-committed`, `pr-open --pr <url>`,
    `awaiting-decision`. A refused mark is a warning, never a failure.
  - Step 6b runs after the seal and the journal: it marks `awaiting-decision` for a completed run
    that did not reach it, always shows the handoff, and asks the land question only when the
    branch is ready and no run is open. Failed checks are listed with "Later" first. "Land now"
    runs `land` from the main checkout, with `--docs-only` when the handoff names it.
- **Document-writer** (`agents/document-writer.md`). One `docs: <slug>` commit in the submodule,
  code staged without the gitlink, all paths absolute.
  - With an open PR it pushes the code branch, regenerates the body from all runs and adds one
    `Run <slug>` comment; a rejected push is reported on its own `PUSH_REJECTED:` line.
  - With a merged PR it opens a new PR only when the run added commits beyond the merged head, so
    a squash merge does not reopen one.
- **`mark`.** Re-marking `docs-committed` or `pr-open` on a branch already past it is an
  idempotent success that still records `--run`/`--pr`, so a retried or resumed documentation
  phase does not fail.
- **Testing.** Resolver probes and halts, idempotent and still-illegal marks, and contract tests
  for every CLI invocation the prompts use. An end-to-end CLI smoke on a scratch project landed
  docs and code with the gitlink equal to docs main. 1370 tests are green.
- **Review history.**
  - Per-task reviews, a final whole-branch review with one fix wave, then three independent PR
    review rounds, each fixed on the branch.
  - The most useful catches:
    - a retried documentation phase had its marks refused;
    - the guard bypass disabled the heredoc workaround in the one layout the harness enforces;
    - an adopted branch without the ignore line let run records reach the base branch;
    - a re-run after a GitHub merge pushed code to the base branch with no PR.
  - Two Minor items were parked: a missing head commit for the merged-PR comparison, and recovering
    the PR URL from `05-pr.md` instead of `gh pr view`.

## Changed areas

- [[components/sdlc]]
- [[architecture/pipeline-orchestrator]]
- [[architecture/docs-repo-worktrees]]

## Decisions & rationale

- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]: the decision this implements.
  - D11: the land question at the end of a run; non-interactive runs print the command.
  - D13: the old worktree guard never fires in docs-repo mode (clarified in this PR).
  - D20: the handoff after the seal and the journal, before the land question.
  - D21 and D23: run gating and unsealed runs.
  - D22 and D24: one docs commit per run, and the PR body regenerated from all runs.
  - D31: `docs/plans` is a plain git-ignored directory inside the task worktree.
- [[decisions/ADR-0019-the-run-start-is-one-command]]: the docs-repo probe and halts run inside
  the one resolve command; no tool call is added to the start window.

## Planning

- [[planning/roadmap]]: advances K3. This is PR-5 of the series.
- Next is PR-5b, the run archive (`land archive`, `run.md`, `migrate-runs`). It replaces the
  journal, which `land` cleanup still removes with the worktree, so PR-5 and PR-5b should ship in
  one release. PR-6 then reviews all documentation, including the orchestrator behaviour added
  here.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
