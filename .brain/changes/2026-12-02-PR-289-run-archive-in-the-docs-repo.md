---
pr: 289
date: 2026-12-02
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 41
---

# PR #289 — run archive in the docs repo

> `feat` · merged 2026-12-02 · by @Nuclominus

## Summary

This is PR-5b of the docs-repo series, the run archive split out of PR-5 (#280). It adds:

- every sealed pipeline run is copied to the docs repo's main branch, with a `run.md` per run;
- `/sdlc:report` and `/sdlc:aar` read those archived runs;
- a one-shot `migrate-runs` moves the legacy in-vault layout into the archive.

Together with #280 this replaces the per-worktree journal, which `land` cleanup would otherwise
remove. Projects without a `docs_repo` key are unaffected: no extra git calls in `finish`,
reports or the AAR.

## What changed

- **`land archive [<slug>] [--quick]`** (`tools/land/archive.mjs`).
  - A sealed run goes to `<docs path>/<runs_archive>/<YYYY-MM-DD>-<slug>/` on docs main (default
    `runs_archive: sdlc/runs`), under the merge lock in the integration worktree's docs checkout,
    fenced before every push.
  - `run.md` has flat Dataview frontmatter (D33 keys plus `started_at`) and the session note.
    Status starts `sealed` and becomes `landed`, `abandoned` or `migrated`. A `_journal.md`
    Dataview note is created once (D34).
  - The caller's own run is published first, then each waiting run in its own commit and push.
    A run the remote or a hook rejects is marked blocked with its own error, shown by doctor, and
    the others still publish.
  - Only top-level `*.md` / `*.json` run artifacts are published; the docs repo's `.gitignore`
    is respected. Files it ignores, and files that differ without a publish record, go to
    `<git-common-dir>/sdlc/runs-kept/` instead of being lost. Non-run directories are never
    published.
  - Re-archiving never deletes anything in an archived run and keeps teammates' edits. Runs are
    identified by their start time, so another clone's run with the same branch and slug is
    never touched.
  - Sealing and the session-recorder archive with `--quick`: when the integration worktree does
    not exist yet or the lock is busy, the run waits in `<git-common-dir>/sdlc/runs/` and is
    published by the next `land`, `abandon`, `cleanup` or `/sdlc:land archive`.
  - Unattended git keeps the user's SSH command, never prompts, and runs with timeouts. Every
    path built from archive data is contained, and paths that leave the checkout through a
    committed symlink are refused.
- **Reports and AAR** (`tools/land/archive-read.mjs`): archived runs are read read-only from the
  docs remote's main branch, deduplicated by slug and start time so reruns count.
- **`land migrate-runs [--from <dir>] [--apply]`**: dry run by default. With `--apply` it moves
  each legacy run directory whole into the archive in one docs commit, folds `_journal.md`
  entries into each `run.md`, and removes the committed `docs/plans` symlink with a local,
  never-pushed commit.
- **Doctor**: `legacy-run-layout`, `archive-pending` and `archive-kept`. `/sdlc:land` gains
  `archive` and `migrate-runs`.
- **Testing.** Archive and push, parallel archives, run identity across clones, ignored paths,
  hostile slugs and symlinks, the drains, offline and stale archives, legacy migration, CRLF
  checkouts, per-run rejection by a pre-receive hook. 1570 tests are green on the branch.
- **Review history.**
  - Per-task reviews with fix rounds and two automated security findings: force-adding ignored
    files, and a `..` slug reaching a recursive delete. Both fixed.
  - A final whole-branch review with one fix wave, then four independent review rounds.
  - Round C found the round-A problem again one stage later: one blocked run stopped every
    archive at commit and push time. The loop stopped on that stagnation, and the owner chose a
    structural fix, publishing each run in its own commit.
  - The remaining optional items are listed in the PR description under "Known minor
    follow-ups". The largest is that a docs remote failing mid-drain marks each waiting run
    blocked instead of deferring once.

## Changed areas

- [[components/sdlc]]
- [[architecture/docs-repo-worktrees]]
- [[architecture/pipeline-orchestrator]]

## Decisions & rationale

- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]: the decision this implements.
  - D14: no run record is lost; anything that cannot be published is kept, never deleted.
  - D30: run records are facts, archived whatever the merge outcome.
  - D32 and D33: archive on seal under the merge lock; `run.md` frontmatter and status.
  - D34: the Dataview journal note. Moving `_model-enforcement.log` per run is still open.
  - D35: reports and the AAR read the archive.
  - D36: `migrate-runs`, run only after approval through `/sdlc:doctor`.

## Planning

- [[planning/roadmap]]: advances K3. With PR-5 (#280) and PR-5b the pipeline integration is
  complete; ship both in one release.
- Next is PR-6, the full documentation review, which closes the series. The open D34 item
  (`_model-enforcement.log`) and the "Known minor follow-ups" became standalone backlog items K3-g
  and K3-h; a live `/sdlc:start` run in docs-repo mode is the release-checklist item K3-i.

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
