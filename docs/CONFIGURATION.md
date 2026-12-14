<h1 align="center">
  <img src="assets/headers/configuration.svg" alt="Configuration &amp; local overrides" width="100%">
</h1>

<p align="center">
  <a href="../README.md">Overview</a> ·
  <a href="WORKFLOW.md">How it works</a> ·
  <a href="WALKTHROUGH.md">Walkthrough</a> ·
  <a href="RECIPES.md">Recipes</a> ·
  <a href="COST-AND-MODELS.md">Cost &amp; models</a> ·
  <b>Configuration</b> ·
  <a href="INSTALLATION.md">Installation</a>
</p>

---

Adapt the pipeline to a project **without editing any plugin**, via a `.sdlc/sdlc.local.yaml` at
the project root.

> See also: [Workflow Recipes](RECIPES.md) for project-local workflow files, and
> [CONTRIBUTING.md](../CONTRIBUTING.md) for authoring plugins.

## Local Overrides

```yaml
post_pipeline_checks:
  - "./gradlew testDebugUnitTest"
  - "./gradlew lintDebug"

phase_command_overrides:
  qa: "./gradlew connectedDebugAndroidTest"

convention_skills_extra:
  - "local:our-compose-conventions"

skip_phases:
  - security        # internal hotfix branches

frameworks:
  disable: [ktor]   # suppress a framework the resolver DID detect (see below)

default_variant: devDebug         # build variant the stack's own checks target (see below)

extra_phase_prompts:
  development: "Follow our internal module-structure.md"

extensions:                       # Project Extension Manifest — per-agent Skill mapping
  skills:
    - skill: "superpowers:test-driven-development"
      agents: [developer]           # list of agent names, or "all"
      when: "before writing production code"
      policy: mandatory             # mandatory | recommended (default)
```

## Orchestration policy (`active_policy:`)

A recipe decides *which* phases run. A **policy** decides *how control passes between them*:
review threshold and rounds, the test phase's exit condition, whether security loops back to
development, what QA does on a finding, and what happens on a cap or a stall (ADR-0045).

```yaml
active_policy: strict   # default for this project; --policy=NAME on the command line wins
```

Precedence: `--policy=NAME` → `active_policy` → `standard`. A `--resume` keeps the policy the run
started with (recorded in `.checkpoint/_run.json`); passing a different `--policy` there halts.
`standard` sets nothing and is exactly the pre-policy behaviour. The core ships two policies:
`standard` and `goal`. Any other name needs a policy file. Policies are discovered from `plugins/*/policies/*.yaml` and from
`.sdlc/sdlc-policies/*.yaml`; a project file shadows a plugin one of the same name. Each knob
resolves **policy → recipe → built-in default**:

```yaml
# .sdlc/sdlc-policies/strict.yaml — every key optional; schema: schemas/policy.schema.json
# (these happen to be goal's values; the shipped plugins/sdlc/policies/goal.yaml is the reference)
name: strict                        # must match the file name
requires_phases: [review, test]     # refuse a recipe that does not run them
review:   { max_rounds: 5, min_severity: low }        # Critical→critical, Important→high, Suggestion→low
test:     { max_rounds: 3, require: { failing: 0, uncovered: 0, skipped: 0 }, allow_waived: true }
security: { mode: loop, max_rounds: 3, min_severity: low }   # gate (default) | loop
qa:       { on_findings: ask }                         # record (default) | ask | loop
global:   { on_cap: ask, stall_detection: true, cost_cap_multiplier: 2 }
```

### The shipped `goal` policy

`goal` is the strict run, and it has no command of its own:

```bash
/sdlc:start --policy=goal --dry-run "Add offline sync"   # preview: the resolved values and the ×2 cap
/sdlc:start --policy=goal "Add offline sync"             # the run
```

| Section | `goal` value | What it means |
|---|---|---|
| `requires_phases` | `[review, test]` | Refuses a recipe without them, naming the installed recipes that qualify, or saying `none installed` |
| `review` | `max_rounds: 5`, `min_severity: low` | Loops until no finding is open, Suggestions included |
| `test` | `max_rounds: 3`, `require: {failing: 0, uncovered: 0, skipped: 0}`, `allow_waived: true` | Ends green with every AC covered; a waived AC carries its reason into the summary |
| `security` | `mode: loop`, `max_rounds: 3`, `min_severity: low` | Re-checks its own remediation until clean |
| `qa` | `on_findings: ask` | Stops and asks: fix, update the AC, or accept as a known issue |
| `global` | `on_cap: ask`, `stall_detection: true`, `cost_cap_multiplier: 2.0` | A cap or a stall asks (a headless run aborts); the cap is doubled |

The core `default` recipe has no `review` and no `test` phase, so `goal` refuses on it. The
Android recipes (`android-feature`, `android-bugfix`, `android-debug`) qualify. The ×2 multiplier
is an estimate until measured `goal` runs re-derive it. To tune it for one project, copy the
file to `.sdlc/sdlc-policies/goal.yaml`, where it shadows the shipped one.

`/sdlc:report` breaks runs down by policy: run count, cost, cap breaches and the loop-round
distribution. A run whose telemetry carries no `policy` counts as `standard`. The local run journal
(`docs/plans/_journal.md`) names the policy on any run that is not `standard`. In docs_repo mode the
archived `run.md` carries it as `policy` (`null` for `standard`), and the journal table has a policy
column.

### Resolution and enforcement

The resolved values are in `plan --json` under `policy`, with a `sources` map saying which layer
each one came from. `review.max_rounds` and `security.min_severity` are also written into the
recipe's own `loop` and `gate` fields in `workflow.resolved_phases`, so the dry run prices them.
`cost_cap_multiplier` scales the cap after any `cost_caps` override.

Every knob is enforced. The orchestrator never decides a loop from an agent's verdict prose: after
each review, test, qa and (under `security.mode: loop`) security round it runs
`tools/run/cli.mjs loop`, which compares the agent's count line (`FINDINGS:`, `TESTS:` + `AC:`,
`ISSUES_FOUND:`) with the policy and answers advance, loop back, or escalate. A cap, a stall
(`stall_detection`: the blocking count did not strictly fall from one round to the next) or a
count line unreadable twice in a row escalates per `on_cap` (the first unreadable round is redone);
a headless run turns `ask` into `abort`. Code that development writes after the review closed (a
`test` or `qa` loop-back, or a `security.mode: loop` remediation) goes through a review pass on that
diff before the phase re-runs. `security.mode: loop` needs `max_rounds` ≥ 2 and a gate whose
`after` is exactly `[security]`. Every round
lands in `_telemetry.json` as `loop_rounds`, next to `policy`. A knob aimed at a phase this run
does not include (absent from the recipe, removed by `skip_phases` or by a skip rule) is warned
about and ignored.

## Project Extension Manifest (`extensions:`)

Extend the SDLC process **without editing any plugin**. The `extensions.skills` array maps
fully-qualified Skill ids (`<plugin>:<skill>`) to the agents that should invoke them:

- **Pipeline agents** get matching rows rendered into their phase prompt by the orchestrator
  (Step 3b-1a), merged and de-duplicated with whatever skills the active stack profile declares for
  that role. `policy: mandatory` means the agent must invoke it; `recommended` (the default) means
  consider it.
- **On-demand agents** that run outside the orchestrator (debugger / devops / cicd / aar-analyst / project-researcher)
  obtain the same merged list with one command,
  `node ${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs expertise --role <name>`.
- `agents: "all"` targets every agent. An extension skill whose plugin is not installed is
  automatically downgraded to best-effort `recommended` — a missing optional skill never blocks a run.
- **Agent names and Skill ids are used exactly as written.** Nothing translates a renamed agent
  (ADR-0021) or a renamed Skill id (ADR-0026) at runtime, so a row naming something this
  marketplace no longer ships targets nothing. Every run reports such a row, and **`/sdlc:doctor`**
  finds them across both config files and rewrites them in place once you approve — reading two
  rename tables, one for bare agent names and one for fully-qualified `<plugin>:<skill>` ids. The
  same applies to `agents{}` keys in `.sdlc/model.local.json`. The `3.0.0` upgrade renamed all
  seven framework convention skills into the `android-foundation:` namespace, so a project carrying
  such a row needs exactly one doctor run.

Run **`/sdlc:extension`** to author these mappings step-by-step (it discovers installed agents/skills,
validates your picks, and merges idempotently), or **`/sdlc:extension --list`** to review the current
rows. Commands and hooks need no manifest: project `.claude/commands/` and `.claude/settings.json`
hooks load natively, and `post_pipeline_checks` / `phase_command_overrides` above cover phase-bound
commands.

## Framework activation

A framework listed in a foundation's `frameworks:` array (ADR-0026) activates when the resolver
detects its `dependency` in your build files — the version catalog first, then module build files
— and stays silent otherwise. **Detection is the default and you rarely need to touch it.**

### `frameworks.disable` — suppress one the resolver found

Since ADR-0026 two providers can contest the same functional aspect: Retrofit and Ktor both
enrich `network`, Dagger and Koin both `di`, Room and DataStore-Proto both `persistence`. A
project genuinely carrying both coordinates — one module migrated, one not — otherwise gets
*both* sets of guidance injected into every development and security prompt, and the only way out
would be removing the dependency from the build, which is not an option mid-migration.

```yaml
frameworks:
  disable: [ktor]        # stack ids, as `/sdlc:list-stacks` prints them
```

- Suppression happens where attachment is decided, so a disabled framework contributes **nothing**:
  no phase injection, no convention skill, no `role_expertise` rules.
- The run says so. The active-profiles banner grows a `suppressed:` row, and the machine plan
  carries `stack.suppressed_profiles` — distinct from a framework that was simply never detected.
- Listing a framework that did not detect is a silent no-op; you may name one pre-emptively.
- A name **no installed framework declares** is reported:
  `WARN: frameworks.disable 'ktorr' — no installed framework declares that stack id — ignored`.
- So is a malformed entry. `disable` is a plain list of ids; writing `- ktor: true` (the shape the
  pre-3.0 docs implied) names the offending index rather than dropping it quietly.

### There is no `frameworks.enable`

Versions `1.13.0`–`3.0.0` documented one; nothing read it ([#197]). It is not coming back.
Since ADR-0026 a framework is a row inside its foundation's own manifest, so force-activating one
whose dependency is absent means injecting guidance for a library the project does not use. To get
a framework's guidance, add its dependency. A stale `enable:` block warns rather than doing nothing
quietly.

### `default_variant` — the variant the stack's checks build

The core reads nothing from this key; the active foundation's check commands do. On Android,
`heal_checks` and `post_pipeline_checks` run `scripts/gradle-variant-check.sh`, which names one
project-qualified variant task per module — `:app:compileDevDebugKotlin`, not a bare
`compileDebugKotlin` that Gradle silently skips on an `:app` with product flavors ([#238]). Without
the key it picks each module's unflavored task, else its alphabetically first flavor; with it,
the named flavor wherever a module has it (`devDebug` and `dev` mean the same — the gates are all
Debug). A value no module has prints a `WARN` and falls back. A project whose modules declare no
variant task at all FAILS the check rather than passing it. To pin exact tasks instead, replace
the lists themselves with `heal_checks:` / `post_pipeline_checks:`. A replaced list may keep a
shipped gate by copying its line verbatim: `${CLAUDE_PLUGIN_ROOT}` in a project check list is
bound to the active foundation's directory, the same as in the foundation's own manifest.

```yaml
post_pipeline_checks:               # keep the flavor-aware compile gate, drop lint and tests
  - sh "${CLAUDE_PLUGIN_ROOT}/scripts/gradle-variant-check.sh" compile
```

[#238]: https://github.com/Nuclominus/agentic-sdlc-pluguin/issues/238

### Docs repository and worktrees

```yaml
docs_repo:
  path: docs-site          # required: the docs submodule path listed in .gitmodules (Android: .obsidian-vault)
  main_branch: main        # default: main
  remote: origin           # default: origin
worktrees_dir: .worktrees  # default: .worktrees
base_branch: develop       # default: the branch origin/HEAD points to, else main
runs_archive: sdlc/runs    # default: sdlc/runs, inside the docs repo
runs_archive_max_file_mb: 10  # default: 10; 0 means no limit
landing:
  mode: local              # default: local (merge and push locally); pr: land through pull requests
  merge_method: merge      # default: merge; squash or rebase, for every landing PR
```

The feature is active only when `docs_repo` is present and valid. Otherwise it is disabled and
`tools/land` prints the reason as a warning; an absent key is silent.

`tools/land` implements `setup`, `mark`, `land`, `abandon`, `cleanup`, `doctor`, `status`,
`archive` and `migrate-runs`.
`/sdlc:init` scaffolds a commented `docs_repo:` block when `.gitmodules` exists, and
`/sdlc:doctor` runs the doctor verb. The minimum git version is
2.33.0, the lowest version the probe tests were run on; doctor flags anything older.

Doctor finding ids: `git-version`, `worktrees-ignored`, `plans-not-ignored`, `gitmodules-without-config`,
`docs-plans-overlap`, `config-warnings`, `lock-held` (ok), `lock-unreadable`, `stale-lock`,
`parked-live-lock` (error, manual fix only), `stale-leftovers`, `failed-branches`, `docs-without-code` (error: docs on main without code), `corrupt-state`,
`archive-pending` (runs waiting to be archived), `archive-kept` (files kept out of the archive, for
review), `legacy-run-layout` (error: run records behind a committed `docs/plans` symlink), and with
`landing.mode: pr` or `pr-docs-first` `gh-auth` (error when gh is missing or not authenticated) and
`landing-pr-closed` (a `pr:*` or `docs-first:*` branch whose waiting PR was closed without merging). Its fix
commands use the absolute path of `cli.mjs`.

Every verb takes `--json` and exits `0` ok, `1` refused or failed with a reason, `2` usage error.
`land`, `abandon`, `cleanup` and `migrate-runs` exit `3` when the merge lock is busy (the holder is
named; `land` and `migrate-runs` take `--wait <sec>`, `abandon` and `cleanup` fail fast); `archive` defers the run instead and exits `0` with `deferred: true`;
`status`, `doctor` and `mark` never take the lock. The lifecycle (`setup`, the run,
the end-of-run handoff and land question, `land`, `abandon`, `cleanup`) and the gitlink rule are
described in [How it works](WORKFLOW.md#6-docs-repo-and-parallel-worktrees-opt-in).

The configuration rules:

- `docs_repo.path` must be a submodule path in `.gitmodules`.
- `docs/plans` must be git-ignored (`/docs/plans/` in `.gitignore`): run records are never
  committed in docs_repo mode, and `setup` refuses otherwise.
- `docs_repo.path` must not overlap `docs/plans`: not `docs/plans`, not inside it, and not an
  ancestor of it (`docs`, `.`). During a run `docs/plans/<slug>` is a plain git-ignored
  directory in the task worktree and must never sit inside the submodule.
- `worktrees_dir` must be a relative path inside the repository, and must be git-ignored
  (add `.worktrees/` to `.gitignore`); `setup` refuses otherwise.
- Commit and push both ignore lines (`/docs/plans/`, `/.worktrees/`) to the base branch before
  the first `setup`: task worktrees are created from `<remote>/<base_branch>`.
- With `landing.mode: local`, `land` and the run archive push straight to `<remote>/<base_branch>`
  and the docs main branch, so both need direct push rights.
- With `landing.mode: pr` (ADR-0048), `land` pushes feature branches only and lands through three
  pull requests, code first: the code PR, then a docs PR into the docs main branch, then a bump PR
  that points the gitlink at the docs main tip. It enables `gh pr merge --auto` (a direct merge
  when the repository disallows auto-merge) and returns while a PR waits for review or checks; run
  `land` again to continue. It needs `gh` installed and authenticated. The run archive still pushes
  straight to the docs main branch.
- With `landing.mode: pr-docs-first` (ADR-0049), `land` lands through two pull requests, docs
  first: the docs PR merges into the docs main branch, then `land` pushes one commit
  (`chore: pin docs submodule at <sha>`) onto the existing code PR's branch that points the gitlink
  at the docs merge, and the code PR merges carrying both. No bump PR; the code base branch never
  points at docs that do not describe it. The trade-off: between the two merges the docs main branch
  describes code that is not on the base yet, and a code PR rejected after its docs merged leaves
  them there (`abandon` warns and points at a revert). With `merge_method: squash` the pin is
  squashed into the code commit. Same `gh` needs as `pr`.
- An unknown `landing.mode` or `landing.merge_method` falls back to the default with a warning.
- `landing`, `worktrees_dir`, `base_branch`, `runs_archive` and `runs_archive_max_file_mb` are
  top-level keys, siblings of `docs_repo`. Nested under `docs_repo` they are ignored with a
  warning, and so is any other key there except `path`, `main_branch` and `remote`. The handoff
  (`status <branch> --handoff`) of a branch that can still land names the landing mode in effect
  and lists these warnings, so a nested `landing:` that leaves `land` in local mode shows before
  you confirm it.
- `runs_archive` must be a relative, ref-safe path inside the docs repo (no `..`, no segment
  starting with `-`); otherwise docs_repo is disabled with a warning.
- `runs_archive_max_file_mb` must be a number >= 0; anything else falls back to 10 with a warning
  and leaves docs_repo enabled.
- An explicit `base_branch`, `main_branch` or `remote` always wins over the derived default.
- Unparseable YAML or a `docs_repo` that is not a mapping disables the feature with a warning.

Run archive (`archive [<slug>] [--wait <sec>] [--quick]`, `/sdlc:land archive`):

- `run/cli.mjs finish` archives every sealed run it seals: every regular file of the run directory,
  at any depth and of any type (HTML reports, screenshots, test evidence), is copied to
  `<docs_repo.path>/<runs_archive>/<YYYY-MM-DD>-<slug>/` (date from the telemetry's `started_at`)
  with a generated `run.md`, committed straight onto the docs `main_branch` and pushed (ADR-0047).
  A path with a segment starting with `.` (`.checkpoint/`, `.DS_Store`) is left out; a symlink is
  never followed or copied, and each one gets a warning. An interim run keeps its dot paths
  (except `.checkpoint/` and `.DS_Store`) and its symlinks, as symlinks (a relative one that
  leaves the run made absolute), under `.git/sdlc/runs-kept/…`, so dropping the interim copy
  deletes none of them. A file larger than
  `runs_archive_max_file_mb` is left out with a warning (an interim run keeps it under
  `.git/sdlc/runs-kept/…`, like an ignored file); `run.md` and `_telemetry.json` are never held
  back for size. The archive only adds and updates files, never deletes one. `run.md` lists the
  run's artifacts: each top-level file as a link, each subdirectory as one line with its file count. The commit
  is made in the `_integration` worktree's docs checkout under the merge lock, never in your
  checkout; archive fetches and resets only that docs checkout, never the code side.
- The docs repo's `.gitignore` applies: an ignored optional file is left out with a warning (when
  its run is drained from the interim store, the file is kept under
  `.git/sdlc/runs-kept/<encodeURIComponent(branch)>/<slug>/` and the warning names that path), but
  when it ignores the archive directory, `run.md` or `_telemetry.json`, archive refuses and names
  the rule (nothing is stashed: retrying cannot help until the rule changes). Only the run being
  archived is refused that way: a run waiting in the interim store that is blocked (an ignored
  path, a symlinked target) stays there with its own warning and recorded error, and every other
  run still archives. A preserved directory with no `_telemetry.json` and no
  `.checkpoint/_started_at` (a `/sdlc:report` rollup, a leftover, a lone `_aar.md`) is not a run:
  `land`, `abandon` and `cleanup` never stash `docs/plans/rollup/`, and a drain moves such a
  directory to `.git/sdlc/runs-kept/…` (an empty one is removed) instead of archiving it. `cleanup`
  drains like `land` and `abandon`. The integration docs checkout uses `core.autocrlf=false`, and
  `run.md` with CRLF line endings is read correctly.
- Each run is published in its own commit and push: the run being archived first, then each run
  waiting in the interim store. A commit hook or the docs remote rejecting one run (secret push
  protection, a pre-receive hook) blocks only that run: it stays in the store, its reason is saved
  in `.git/sdlc/runs/<encodeURIComponent(branch)>/.<run>.error.json`, `/sdlc:doctor` names it under
  `archive-pending`, and the other runs still publish. To recover a blocked run, edit or remove the
  offending file in its copy under `.git/sdlc/runs/…/<run>/` (or move the whole copy to
  `.git/sdlc/runs-kept/`), then run `/sdlc:land archive`. Status flips go in a separate small
  commit; the journal note rides with the first run published.
- An archived run's directory is `<date>-<slug>`, or `<date>-<slug>.<n>` for a different run with
  the same slug and date; a second copy of the same run (same `started_at`) is reconciled into its
  existing directory, never published twice.
- A symlink committed in the docs repo on the way to the archive (for example `sdlc -> /elsewhere`)
  or as the journal note is refused, naming the symlink; nothing is written through it.
- Unattended archives (`--quick`) give `git commit` 20 s: a commit hook or a signing prompt that
  waits for input defers the run instead of holding the merge lock. Fetch and push get 20 s; only a
  first clone of the docs submodule gets 300 s.
- `run.md` has flat frontmatter for Dataview (`slug, branch, date, status, stack, workflow, policy,
  phases, cost_usd, wall_clock_seconds, pr_url, change_note, started_at`). `policy` is the
  orchestration policy, or `null` for `standard` (ADR-0045). The journal note is written only when
  it is missing, so one written before the policy column existed keeps its old table until you add
  `policy` to it yourself. `status` is `sealed`, then
  `landed` or `abandoned` once `land` or `abandon` finishes the branch (one extra commit);
  `migrate-runs` writes `migrated`. A status flip touches only the run whose `started_at` matches a
  local copy of that branch's run, never a same-named run of another clone or an earlier use of the
  branch name.
- Re-archiving regenerates only `run.md`'s generated keys and the block between its
  `<!-- sdlc-run:begin … -->` / `<!-- sdlc-run:end -->` markers, and overwrites only the files the
  run publishes. Other frontmatter keys, text outside the markers and any other file in the run
  directory (a teammate's notes, a migrated run's `report.html`) are kept.
- The first archive commit adds `<dirname(runs_archive)>/_journal.md` (default `sdlc/_journal.md`),
  a Dataview query over the archive. In docs_repo mode it replaces `docs/plans/_journal.md`; the
  session-recorder writes its note to `docs/plans/<slug>/_note.md` and re-archives the run.
- Re-archiving an unchanged run commits nothing.
- Archive, `/sdlc:report` and `/sdlc:aar` reach the docs remote without prompting
  (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`; a configured non-interactive `GIT_ASKPASS` is
  kept): your `GIT_SSH_COMMAND` or `core.sshCommand` is kept and only gets `-o BatchMode=yes` (left
  as-is for plink). When several archived runs share a slug, `/sdlc:report <slug>` and `/sdlc:aar`
  pick the one from this clone's branch (and run start), else the latest, with a note naming its
  branch and date. Set `core.sshCommand` where the docs submodule reads it: your global config or the
  submodule's own (`git -C <docs_repo.path> config core.sshCommand …`), not only the code repo's.
- `land` (after cleanup) and `abandon` publish every run waiting in the interim store, after the
  status flip, under the lock they hold; a failure there is a warning and never blocks them.
- `finish` (and the Stop hook that seals a forgotten run) and the session-recorder archive with
  `--quick`: when the `_integration` checkout does not exist yet or the merge lock is busy, they do
  not set it up or wait. The run is copied to the interim store
  `.git/sdlc/runs/<encodeURIComponent(branch)>/<slug>/` with a warning instead. Without `--quick`,
  the same happens when the lock stays busy for `--wait` seconds (default 30) or the push fails
  twice. The next `archive` call (with or without a slug) archives the copy and removes it only
  after the push. For a run that is already archived, the copy brings every file that is new or
  changed locally since it was archived (for example an `_aar.md` written later; the run's
  `.checkpoint/_archived.manifest` records what was published; a drain that first publishes a run also
  writes it into the run's worktree), never deleting archive files and never overwriting a
  teammate's edit of a file the run did not change. A copy without that record never overwrites an
  archived file that differs: the local version is kept under `.git/sdlc/runs-kept/…` with a
  warning naming it, and `/sdlc:doctor` lists kept files as `archive-kept`. `abandon`,
  `cleanup` and `land` copy runs there too before removing a worktree. `/sdlc:doctor` reports
  waiting runs as `archive-pending` (count, oldest, last error).

Legacy layout migration (`migrate-runs [--from <dir>] [--dry-run | --apply]`):

- A project that kept run records inside the docs repo behind a committed `docs/plans` symlink is
  halted by the resolver and flagged by `/sdlc:doctor` (`legacy-run-layout`). The default is a dry
  run that lists every move and changes nothing; `--from <dir>` names the source directory in the
  docs repo instead of following the symlink.
- `--apply` moves each run directory to `<runs_archive>/<YYYY-MM-DD>-<slug>/`, adds a `run.md`
  (date from `_telemetry.json`, else the directory's first commit date) and folds the legacy
  `_journal.md` entries into it, in one pushed commit on the docs main branch. It then removes the
  committed `docs/plans` symlink in a local commit on the main checkout's current branch (never
  pushed: push it or open a PR yourself; a dirty main checkout is refused before anything changes),
  and replaces a symlinked submodule (for example `.obsidian-vault`) in each clean worktree with a
  real submodule checkout. Run it through `/sdlc:doctor` or `/sdlc:land migrate-runs`.
- Each run directory moves whole (`git mv`, every tracked file). Everything else in the source
  directory (an `_index.md`, a `_briefs/` folder, a log, a directory that is not a run) moves beside
  the archive, into `dirname(runs_archive)`, so the legacy directory is gone afterwards; a name that
  is taken there gets a `-legacy` suffix. The legacy `_journal.md` is folded and removed, or, when
  any part of it did not parse as a `## <date> · <slug>` entry or names a run that is not there,
  kept as `_journal-legacy.md` beside the Dataview journal note (ADR-0047).
- In the same commit, links into the source directory are rewritten in every tracked `.md` of the
  docs repo, the moved files included: vault-root wikilinks (with `|alias`, `#heading`, `^block`,
  `![[…]]`) and partial-path wikilinks that Obsidian resolves by their trailing segments (also
  one that starts at a directory under the source, `[[<slug>/01-analysis]]`, `[[assets/flow.png]]`); markdown
  links, reference-style link definitions and HTML `src`/`href` attributes (relative ones
  recomputed from the file's new place, keeping a trailing `/`, an `#anchor` and the original
  percent-encoding, brackets in file names included); and vault paths in inline code (also behind
  the `docs_repo.path/` prefix). Fenced code blocks (also inside a blockquote), indented code blocks,
  basename wikilinks and `docs/plans/…` paths are left alone. A link to a file that does not exist
  after the migration, or to the source directory itself, is left as written and listed as
  `unresolved`. A link to a file under the source that does not move (a run archive inside it)
  still resolves, so it is left as written and not listed. A tracked symlink that moves, or that
  points into the source, is retargeted to the same file at its new place (`retarget symlink` in
  the dry run). An absolute symlink is left alone. One that points at the source directory itself,
  or at a file missing under it, is left as written and listed as `unresolved`. A note that is not valid UTF-8 is never rewritten and is listed with `skip`. The
  generated `run.md` and the Dataview journal note are never overwritten by a legacy file's
  rewritten text. The dry run prints the rewrites per file, the unresolved links, a `hint` for each
  note that describes the legacy layout (update its prose by hand), and each code repo file that
  names `<docs_repo.path>/<source>` (never changed).
- Any staged change in the main checkout, including a staged submodule pointer, is refused. If the
  process dies after the symlink is removed but before its commit, run
  `git restore --staged --worktree -- docs/plans .gitignore` in the main checkout and `--apply`
  again. If migrate-runs created `.gitignore` (it was not tracked before), restore only
  `docs/plans` and remove the new file with `git rm --cached .gitignore && rm .gitignore`.
- Migrated runs get `status: migrated`. When the docs repo would ignore a new `run.md`, `--apply`
  refuses before changing anything, so the legacy journal is never removed without its runs.

`setup` behaviour:

- It sets `extensions.worktreeConfig=true` in the repository config (persistent, shared by all
  worktrees) so each worktree can carry its own `submodule.<name>.ignore`.
- Config is read from the main checkout only.
- A branch equal to `docs_repo.main_branch`, to `base_branch`, or named `_integration` is refused,
  on create and on `--adopt`.
- New task branches are created with `--no-track`, so a bare `git push` never targets the base
  branch. `--from` must not start with `-`.
- Running `setup` again for a branch is allowed only after its state is `cleaned` or `abandoned`.

### Unknown keys are reported

Every top-level key in `sdlc.local.yaml` that nothing reads produces one line per run:

```
WARN: .sdlc/sdlc.local.yaml: unknown key 'skip_phase' — ignored. Supported: active_workflow, …
```

A typo used to be ignored in complete silence, which is how a dead `frameworks:` block read as
honoured for seven releases. The supported set is exactly: `active_policy`, `active_workflow`,
`base_branch`, `convention_skills_extra`, `cost_caps`, `default_variant`, `docs_repo`,
`extensions`, `extra_phase_prompts`, `frameworks`, `heal_checks`, `landing`, `phase_command_overrides`,
`post_pipeline_checks`, `runs_archive`, `runs_archive_max_file_mb`, `skip_phases`, `worktrees_dir`.

[#197]: https://github.com/Nuclominus/agentic-sdlc-pluguin/issues/197

---

<p align="center">
  <a href="COST-AND-MODELS.md">← Cost &amp; models</a> · <a href="README.md">All docs</a> · <a href="INSTALLATION.md">Installation →</a>
</p>
