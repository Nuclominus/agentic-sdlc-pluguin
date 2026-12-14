---
adr: 44
status: accepted
date: 2026-11-30
supersedes: null
---

# ADR-0044 — Docs live in a submodule repo; parallel worktrees land locally under a lock

## Context

An end-user project may keep its documentation in a separate git repository attached as a
submodule. Several SDLC runs then want to work in parallel, each in its own worktree. Three
problems follow.

1. **Docs must describe merged code.** If a run writes docs straight onto the docs repo's main
   branch, the live docs describe code that may never merge. Docs and code have to land together,
   in a fixed order, or not at all.
2. **The submodule pointer (gitlink) is a shared hot spot.** Every branch that touches docs
   moves the gitlink, so every pair of parallel branches conflicts on it.
3. **The existing worktree guard is a blunt instrument.** `plugins/sdlc/tools/resolve/guard.mjs`
   only forbids vault commits inside a worktree. It has no notion of a docs repo, of landing, or
   of which worktree is managed.

Run records (`01…05-*.md`, `_telemetry.json`, brief, answers) are a second kind of content. They
are facts about what happened, not product documentation, and plugin analysis (`/sdlc:report`,
`/sdlc:aar`) needs all of them, including those of failed and abandoned runs.

## Decision

**The `sdlc` plugin ships an opt-in capability: a docs repo attached as a submodule, parallel
project-local worktrees, and a lock-guarded local landing of docs, then code, then gitlink.** The
whole lifecycle is one dependency-free tool, `plugins/sdlc/tools/land/cli.mjs`. Decisions are
numbered D1-D36 and are condensed below.

### Scope and model

- **D1** A shipped capability for end-user projects, opt-in. This repo does not use it itself.
- **D2** Local merge model, not PR-merge orchestration. PR and hybrid landing modes go to the
  backlog.
- **D10** The code PR is still opened for visibility and review. A local `land` makes GitHub mark
  it merged.
- **D11** The orchestrator asks "land now?" at the end of an interactive run and calls the same CLI
  verb. `/sdlc:land` runs it any time later. Non-interactive runs print the command.
- **D25** One command `/sdlc:land [setup|status|abandon|cleanup|archive|migrate-runs]` (bare =
  land; `archive` and `migrate-runs` joined with the run archive, #289). One tool with the same
  verbs plus `mark` and `doctor`.

### Worktrees and the integration worktree

- **D3** Landing runs in a dedicated integration worktree `<worktrees_dir>/_integration`, detached
  at `<remote>/<base_branch>`. Push uses `HEAD:<branch>`. The user's main checkout is never touched.
- **D5** Worktree creation is a CLI verb (`setup`) using plain git. It can also adopt an existing
  worktree, such as one a harness created.
- **D6** Worktrees live inside the project at `worktrees_dir` (default `.worktrees/`), which must
  be git-ignored. `/sdlc:init` adds the `.gitignore` line, `setup` refuses if the directory is not
  ignored, `/sdlc:doctor` reports it.
- **D13** In `docs_repo` mode the old worktree guard never fires: D31 keeps `docs/plans` a plain
  directory inside the task worktree, and the resolver HALTs in any docs_repo worktree whose
  `docs/plans` is a symlink or resolves outside it. Agents get the docs-repo rules instead. Without
  `docs_repo` the guard is unchanged.

### Gitlink and delivery

- **D4** Gitlink invariant: `submodule.<name>.ignore=all` scoped to the task worktree, plus a hard
  neutralisation in `land`: any gitlink change on the branch is discarded before the merge. The
  gitlink is only ever moved by the bump `land` makes itself.
- **D7** The docs branch reaches the integration worktree by a local fetch from `<wt>/<docs path>`.
  The docs branch is pushed only by `abandon`.
- **D9** All three steps (docs merge, code merge, gitlink bump) are prepared locally. Only when all
  are clean is anything pushed: docs `main` first, then code. A rejected code push gets one
  automatic retry (fetch, re-merge, re-bump, push). `land` is idempotent and resumes from the last
  completed stage. No revert commits.
- **D22** Each run adds its own `docs: <slug>` commit to the docs branch. No squash.
- **D23** `land` refuses while the worktree has an unsealed run (`docs/plans/<slug>/.checkpoint/`
  without `_sealed`). State keeps `runs: [slug...]`.
- **D24** On a re-run with an existing PR, `document-writer` regenerates the PR body from all runs
  (`gh pr edit --body-file`) and adds a per-run comment.

### Lock

- **D8** `<git-common-dir>/sdlc-merge.lock`, created atomically, JSON `{pid, host, branch,
  started_at}`. Busy means fail fast naming the holder; `--wait <sec>` is opt-in. A dead pid on the
  same host is released automatically; anything else is left for a human to decide.

### State, stages and handoff

- **D16** Handoff is a machine state file (the single source of truth) plus two renders: the
  `status` table and a per-branch handoff markdown.
- **D17** State at `<git-common-dir>/sdlc/land/<encodeURIComponent(branch)>.json`, with the
  `.md` handoff beside it. Both survive worktree removal; `status --all` shows history.
- **D18** Stage machine: `setup`, `in-progress`, `docs-committed`, `pr-open`, `awaiting-decision`,
  `landing:docs-merged-local`, `landing:code-merged-local`, `landing:gitlink-bumped`,
  `docs-pushed`, `code-pushed`, `landed`, `cleaned`. Side states `abandoned` and `failed`, the
  latter with `failed_at`, `reason`, `next_action`. Two skip edges exist: a docs-only run goes
  `landing:docs-merged-local` to `landing:gitlink-bumped`, and a run with no docs changes goes
  `landing:code-merged-local` to `code-pushed`.
- **D19** PR status comes from `gh pr view <branch> --json state,reviewDecision,statusCheckRollup,url`.
  A missing `gh` or network yields `UNKNOWN`, never an error. A PR `MERGED` while stage is below
  `landed` derives the status `pr-merged-externally`, with next action `land --docs-only`.
- **D20** The handoff is shown at the end of a run (before the land question), after every
  `land` / `abandon`, and on demand.
- **D21** New runs on the branch are allowed while stage is one of `setup`, `in-progress`,
  `docs-committed`, `pr-open`, `awaiting-decision`, or `failed` with a local `failed_at`. A local
  `failed` returns to `awaiting-decision`. From `docs-pushed` on, only `land` may continue. After
  `landed` the branch is closed. `abandon` is allowed from any stage before `docs-pushed`, and from
  `failed` only when `failed_at` is local.
- **D14** `land` cleans up after itself (worktree and branches) unless `--keep`. `abandon` pushes
  an unpushed docs branch before removing a worktree, and never deletes unmerged, unpushed docs
  work without `--discard-docs`.

### Config

- **D12** Keys in `.sdlc/sdlc.local.yaml`: `docs_repo: {path, main_branch, remote}`,
  `worktrees_dir`, `base_branch` (default from `origin/HEAD`). The feature is active only when
  `docs_repo` is present. Doctor hints when `.gitmodules` has a submodule but the key is absent.
- **D15** The Android vault path stays hard-coded this round; docs say "use `path:
  .obsidian-vault`". A configurable vault path is a separate backlog item.

### Two streams in the docs repo

- **D30** Living docs (architecture, modules, screens, flows, business logic, ADRs,
  `changes/<slug>.md`) go through the docs branch and land only with code (D2-D9). Run records are
  facts, not product docs: they are archived regardless of merge outcome, including failed and
  abandoned runs. The two streams never share a merge path.
- **D31** During a run, `docs/plans/<slug>` is a plain git-ignored directory in the task worktree.
  No symlink into the submodule.
- **D32** On seal (`run/cli.mjs finish`), the verb `land archive <slug>` copies the run directory
  to `<docs_repo.path>/<runs_archive>/<YYYY-MM-DD>-<slug>/` (default `runs_archive: sdlc/runs`),
  commits it straight onto the docs `main_branch` in the integration worktree's submodule, and
  pushes. It runs under the merge lock and retries once on a rejected push. Each run is a new
  directory, so archives never conflict.
  [[decisions/ADR-0047-archive-the-whole-run-dir]] pins what "the run directory" means: every
  regular file at any depth, without dot paths or symlinks, under a per-file size cap.
- **D33** Each archived run has a `run.md` with flat scalar frontmatter for Dataview: `slug,
  branch, date, status, stack, workflow, phases, cost_usd, wall_clock_seconds, pr_url,
  change_note`, and a body holding the session-recorder note plus wikilinks to `changes/<slug>`
  and the touched docs notes. `status` starts as `sealed`; `land` and `abandon` update it to
  `landed` / `abandoned` with one small extra commit on the docs main branch.
- **D34** No hand-appended shared files. `_journal.md` and `_index.md` are replaced by Dataview
  queries in a vault note (`sdlc/_journal.md` holds the query). `session-recorder` writes its note
  into `run.md` instead of appending to the journal. `_model-enforcement.log` moves into each run
  directory (not yet implemented: it still sits in the worktree's `docs/plans/`; backlog K3-g).
- **D35** `/sdlc:report` and `/sdlc:aar` gain a `runs_archive` source: they read the archive (after
  `fetch`, from the docs remote's main branch) as well as local `docs/plans`, deduplicating by slug.
- **D36** A project-agnostic one-shot migration verb `land migrate-runs [--from <dir-in-docs-repo>]
  [--dry-run | --apply]` (a dry run unless `--apply`). The source is detected by resolving the code repo's `docs/plans` symlink into the
  docs repo; `--from` overrides it. It moves each run directory into `<runs_archive>/<date>-<slug>/`
  with a generated `run.md` (date from `_telemetry.json`, else the git commit date), folds
  `_journal.md` entries into each `run.md`, removes the committed `docs/plans` symlink from the code
  repo, and replaces a symlinked submodule in existing worktrees with a real submodule checkout. No
  symlink and no `--from` means it does nothing. Idempotent. Never automatic: `/sdlc:doctor` detects
  the legacy layout (finding `legacy-run-layout`), shows the `--dry-run` result and migrates only
  after explicit approval. The manual route is `/sdlc:land migrate-runs [--from <dir>]`: it shows
  the dry run and passes `--apply` only after the user confirms. The resolver blocks a `docs_repo`
  run while the legacy layout is present and points to `/sdlc:doctor`.
  [[decisions/ADR-0047-archive-the-whole-run-dir]] extends it: the rest of the source directory
  moves beside the archive, and links into it are rewritten in the same commit.

### Delivery and process

- **D26** Real-git probe tests come first and stay in CI as regression tests. They pin the minimum
  git version that doctor checks (2.33.0, the lowest version the probe tests were run on).
- **D27** Six PRs into `develop`; PR-2 to PR-4 are parallelisable after PR-1. Delivered as seven:
  PR-5 was split into the pipeline integration (#280) and the run archive (PR-5b, #289), and PR-6
  is the documentation review that closes the series.
- **D28** Decisions live here; mechanics live in [[architecture/docs-repo-worktrees]]. Both are
  listed in their MOCs in the same commit.
- **D29** `/sdlc:batch` (it references a non-existent `batch-pipeline` skill) is out of scope. A
  follow-up task is proposed after PR-2. It is still open as backlog K3-c.

## Consequences

- A new tool, `plugins/sdlc/tools/land/`, dependency-free (Node built-ins only), called from skills
  as `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs"`. No logic lives in hooks, so the capability
  works on hosts that drop hooks (Antigravity, muted since
  [[decisions/ADR-0046-antigravity-host-is-muted]]).
- New config keys `docs_repo`, `worktrees_dir`, `base_branch`, `runs_archive` in
  `.sdlc/sdlc.local.yaml`. Everything is dormant until `docs_repo` is set.
- A `docs_repo.path` equal to, above or below `docs/plans` is refused by config validation. This
  follows from D31: `docs/plans` is a plain git-ignored directory in the task worktree and must
  never sit inside the submodule.
- Per-branch state outlives its worktree, in the git common dir, so `status --all` is a history.
- Run records no longer depend on a merge outcome, so cost and AAR analysis sees failed and
  abandoned runs as well.
- Every CLI verb supports `--json` and exits `0` ok, `1` refused or failed with a reason, `2` usage
  error; `land`, `abandon`, `cleanup` and `migrate-runs` exit `3` on a busy lock, while `archive`
  defers and exits `0`.
- `land` and every `archive` push straight to `<remote>/<base_branch>` and the docs main branch, so
  the user needs direct push rights to both. A base branch that requires a pull request rejects the
  code push after docs are on main: the branch sticks at `failed@docs-pushed`, doctor reports
  `docs-without-code`, other lands are refused and abandon is closed. `land` checks neither review
  nor CI. Protected-branch and PR-merge setups wait for the PR/hybrid landing mode (backlog K3-a),
  delivered as the opt-in `landing.mode: pr` by [[decisions/ADR-0048-pr-landing-mode]].
- `/sdlc:batch` stays untouched; its repair is a backlog item.
- Legacy layouts (a `docs/plans` symlink into the docs repo) are blocked until migrated through
  `/sdlc:doctor`, by design never silently.
- Minimum git version: 2.33.0 (lowest version the probe tests were run on).

## Related
- Implemented by: #272 (PR-1, foundation), #274 (PR-2, setup/mark/doctor), #276 (PR-3,
  land/abandon/cleanup), #278 (PR-4, status/handoff and `/sdlc:land`), #280 (PR-5, pipeline
  integration), #289 (PR-5b, run archive and `migrate-runs`). PR-6 reviews the documentation.
- Relates to: [[architecture/docs-repo-worktrees]] / [[architecture/pipeline-orchestrator]] / [[decisions/ADR-0019-the-run-start-is-one-command]] / [[decisions/ADR-0003-session-recorder-run-journal]]
