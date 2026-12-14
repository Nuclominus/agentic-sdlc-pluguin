---
name: init
description: |
  Initialize SDLC config for this project — detect the winning stack profile(s), scaffold
  .sdlc/sdlc.local.yaml, and optionally seed a managed block into the project's agent-instructions
  file. Idempotent; never overwrites existing config.

  Use when the user invokes /sdlc:init, or asks in natural language to set up the SDLC pipeline for
  this project, scaffold its config, or initialize project overrides for the first time.
  UA: "налаштуй SDLC для проєкту", "згенеруй конфіг пайплайна", "перший запуск SDLC".

  Do NOT use for: diagnosing an already-initialized project (that is sdlc:doctor), running the
  pipeline (that is pipeline-orchestrator), or authoring the per-project extension manifest (that
  is /sdlc:extension).
---

# SDLC Init (`sdlc:init`)

One-time project setup. Detects the platform(s), writes a starter local-overrides file, and
reports which profile(s) the pipeline will use. Generic and platform-agnostic — the scaffolded
file uses only the neutral override fields.

## What this skill does

1. **Repo root check.** `git rev-parse --show-toplevel` should match CWD; otherwise tell the user
   to `cd` there. Create `.sdlc/` if absent.

2. **Detect stack profiles.** Reuse the resolver's stack-detection steps: resolve
   `{PLUGIN_CACHE_ROOT}`, glob `{PLUGIN_CACHE_ROOT}/**/manifest.yaml`, split by `kind`, evaluate
   each `kind: foundation` profile's `detect` rules against the project, resolve the winner per
   aspect + the PRIMARY profile. Print them and the PRIMARY profile's declared default `workflow:`
   (if any).

3. **Scaffold `.sdlc/sdlc.local.yaml` — IF ABSENT.** Never overwrite an existing file (print
   `exists — left untouched` and skip). When creating, write a commented starter template with the
   generic override fields and the detected default workflow noted:

   ```yaml
   # SDLC project overrides (generic — read by pipeline-orchestrator).
   # Uncomment and edit only what you need; delete the rest.

   # active_workflow: android-feature      # detected default for the PRIMARY profile; overrides the profile's declared workflow
   # Project-local recipes: drop custom workflow YAMLs in .sdlc/sdlc-workflows/<name>.yaml
   # (they shadow plugin recipes of the same name). Author them with /sdlc:workflow-config.

   # default_variant: devDebug             # build variant the stack's own checks target (Android: the product flavor)

   # post_pipeline_checks:                 # REPLACES the profile's defaults entirely
   #   - "./gradlew :app:testDevDebugUnitTest"   # name the module + variant; a bare testDebugUnitTest skips a flavored :app
   #   - "./gradlew :app:lintDevDebug"

   # phase_command_overrides:
   #   qa: "./gradlew connectedDebugAndroidTest"

   # extra_phase_prompts:
   #   development: "Follow our internal module-structure.md"

   # convention_skills_extra:
   #   - "local:our-conventions"

   # skip_phases:
   #   - security

   # frameworks:                           # suppress a framework the resolver DID detect
   #   disable: [ktor]                     # (mid-migration: two providers on one aspect).
   #                                       # There is no `enable` — activation follows the build.

   # extensions:                           # per-agent Skill mapping — no plugin edits needed
   #   skills:
   #     - skill: "superpowers:test-driven-development"
   #       agents: [developer]             # list of agent names, or "all"
   #       when: "before writing production code"
   #       policy: mandatory               # mandatory | recommended (default)
   ```

   Pre-fill the `active_workflow` comment with the PRIMARY profile's default workflow name so it is
   discoverable.

   **If `.gitmodules` exists**, also append a commented docs-repo block to the new file, with `path`
   taken from the first submodule listed there (`git config -f .gitmodules --get-regexp
   '^submodule\..*\.path$'`). The path must not equal, contain or sit under `docs/plans`; when the
   first submodule does (a common `docs/` submodule), say in the scaffold comment that it cannot be
   used as the docs repository without moving it, and do not offer it as the path:

   ```yaml
   # docs_repo:                            # docs submodule + task worktrees (docs/CONFIGURATION.md)
   #   path: <first-submodule-path>        # must not equal, contain or sit under docs/plans
   #   main_branch: main
   #   remote: origin
   # worktrees_dir: .worktrees
   # base_branch:                          # default: the branch origin/HEAD points to
   # runs_archive: sdlc/runs               # run records, inside the docs repo
   # runs_archive_max_file_mb: 10          # larger run files stay out of the archive; 0: no limit
   # landing:                              # how /sdlc:land lands a branch (ADR-0048, ADR-0049)
   #   mode: local                         # local | pr | pr-docs-first
   #                                       #   local: merge and push here
   #                                       #   pr: code, docs, bump PRs (needs gh)
   #                                       #   pr-docs-first: docs PR, then a pin commit on the code PR (needs gh)
   #   merge_method: merge                 # merge | squash | rebase, for every PR in the pr modes
   ```

   The block stays commented: init never switches the feature on. Like the rest of the file it is
   written only when the file is created.

3b. **(`.gitmodules` exists) Offer the `.gitignore` entries.** Worktrees live in the configured `worktrees_dir`
    (the value in `.sdlc/sdlc.local.yaml` when it already sets one, else `.worktrees/`; call it
    `<dir>`), and run records live in `docs/plans/`, which must never be committed in docs_repo
    mode. `tools/land setup` refuses unless both are git-ignored. Check each with
    `git check-ignore -q <dir>/` and `git check-ignore -q docs/plans/`; if both already succeed,
    say so and skip. Otherwise ask the user once for the missing lines (`/<dir>/`, `/docs/plans/`);
    only on an explicit yes in an interactive session append them to `.gitignore` (create the
    file if absent, never duplicate a line, never touch other lines). On no, or in a
    non-interactive session, skip the write and print the lines for the user to add.

4. **(optional, `--seed-claude-md`)** If the project's agent-instructions file (`CLAUDE.md` on
   Claude Code, `AGENTS.md` on hosts that use it) is absent, or present but has no SDLC section,
   append a short **managed block** documenting the pipeline and how to run it. Wrap it in
   `<!-- sdlc:begin -->` / `<!-- sdlc:end -->` markers and never duplicate — if the markers already
   exist, refresh between them, do not append a second block. Never touch content outside the
   markers.

5. **Report.** Print what was created vs skipped, the detected profile(s), and the next step.

## Output

```
🚀 SDLC init

Stack profiles:
  🎯 primary: android (priority=300) → default workflow: android-feature
  also installed: vanilla (0)

Wrote:
  ✅ .sdlc/sdlc.local.yaml     (starter template)
  ⏭️  <CLAUDE.md or AGENTS.md>  (not requested — pass --seed-claude-md)

Next:
  sdlc:doctor                 # verify deps + host capability
  /sdlc:extension              # (optional, Claude Code only for now) attach per-agent Skills to the pipeline
  run the pipeline for "Add a settings screen with a dark-mode toggle"
```

If `.sdlc/sdlc.local.yaml` already exists:

```
Wrote:
  ⏭️  .sdlc/sdlc.local.yaml  (exists — left untouched)
```

## Hard rules

- **Idempotent.** Create-if-absent only. Never overwrite `.sdlc/sdlc.local.yaml`; the `.gitignore` lines are appended only after approval and only once; never clobber the
  agent-instructions file's content outside the managed block.
- **Generic only.** The scaffolded file uses the platform-neutral override fields — no
  platform-specific block. Platform specifics are detected at runtime by the platform agents.
- **No pipeline run.** This skill only scaffolds and reports; it does not invoke the pipeline.
- **Reuse, don't reimplement.** Detection delegates to `tools/resolve/detect.mjs` (`resolveStack`),
  fed by `tools/resolve/manifests.mjs` — the same code the pipeline runs.

## When to use

- First time setting up a repo for the pipeline.
- After installing a stack plugin — confirm which profile wins and capture project overrides.
