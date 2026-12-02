<h1 align="center">
  <img src="assets/headers/walkthrough.svg" alt="End-to-end walkthrough" width="100%">
</h1>

<p align="center">
  <a href="../README.md">Overview</a> ·
  <a href="WORKFLOW.md">How it works</a> ·
  <b>Walkthrough</b> ·
  <a href="RECIPES.md">Recipes</a> ·
  <a href="COST-AND-MODELS.md">Cost &amp; models</a> ·
  <a href="CONFIGURATION.md">Configuration</a> ·
  <a href="INSTALLATION.md">Installation</a>
</p>

---

A complete run of the `android-feature` pipeline on a simple, realistic task. This traces every phase,
the two-pass development gate, the review loop firing once, the parallel security/test group, and the
artifacts produced. Console blocks show the orchestrator's verbatim banners; summary blocks show the
compact handoffs agents return. The last section runs two tasks in parallel worktrees with a docs
repository: [Parallel tasks with a docs repo](#parallel-tasks-with-a-docs-repo).

> **Task:** `Add a Settings screen with a dark-mode toggle that persists across launches.`

---

## 0. Invocation & detection

```
$ /sdlc:start "Add a Settings screen with a dark-mode toggle that persists across launches"

🔧 Dependency preflight: cached (all satisfied)
🔎 Stack detection:
   🎯 android  (priority=300, from android-foundation/manifest.yaml)
      matched: all[ any[settings.gradle.kts], file_glob **/*.kt ]
   ➕ additive: retrofit  (libs.versions.toml contains retrofit)
   workflow: android-feature  (declared by profile; 6 phases)
📁 Workspace: docs/plans/add-settings-dark-mode-toggle/
```

The project has `settings.gradle.kts` and Kotlin sources, so the `android` profile wins and its declared
`workflow: android-feature` is auto-selected — no `--workflow=` needed. Narrative language is detected
from the prompt (here: English).

---

## 1. business_analysis — `business-analyst` (Opus)

```
▶ Phase 1/6: business_analysis → business-analyst (opus)
```

`business-analyst` reads the brief and the codebase, applies embedded DDD to place the feature, and writes
`01-business-analysis.md` (scope, acceptance criteria, module placement, edge cases). It returns:

```
SCOPE: a Settings screen with a single dark-mode toggle; preference persisted; theme applied app-wide.
MODULE PLACEMENT: :feature:settings (new) — UI + ViewModel; persistence via :core:preferences (existing DataStore).
ACCEPTANCE:
  - toggling updates the theme immediately (no restart)
  - choice survives process death (DataStore)
  - default follows system setting on first launch
EDGE CASES: rapid toggle; system theme change while app open; migration for users with no stored pref.
OPEN QUESTIONS: none blocking.
STATUS: ready-for-development
```

---

## 2. development — `developer` (Sonnet), two passes

### Pass 1 — planning

```
▶ Phase 2/6: development → developer (sonnet)  [plan pass]
```

The agent runs Architecture Detection (it does **not** impose a stack — it reads the project's actual
DI, navigation, and persistence choices) and writes `02-development-plan.md`. Then the orchestrator stops
at the approval gate:

```
📋 Implementation plan ready for development.
   Review: docs/plans/add-settings-dark-mode-toggle/02-development-plan.md

   Plan summary:
   - :feature:settings — SettingsScreen.kt (Compose), SettingsViewModel.kt (StateFlow<SettingsUiState>)
   - :core:preferences — ThemePreferenceRepository: Flow<ThemeMode> + suspend setThemeMode()
   - app theme reads ThemeMode from a CompositionLocal driven by the repository Flow
   - navigation: add @Serializable SettingsRoute, composable<SettingsRoute> in the app NavHost

   Approve / request changes / abort?
```

→ **You approve.**

### Pass 2 — implementation

```
▶ Phase 2/6: development → developer (sonnet)  [implement pass]
```

The agent implements against the approved plan and writes `02-development.md`:

```
FILES CHANGED:
  + feature/settings/.../SettingsScreen.kt
  + feature/settings/.../SettingsViewModel.kt
  + feature/settings/.../SettingsRoute.kt        (@Serializable)
  ~ core/preferences/.../ThemePreferenceRepository.kt   (added themeMode Flow + setter)
  ~ app/.../AppNavHost.kt                          (registered composable<SettingsRoute>)
  ~ app/.../AppTheme.kt                            (theme driven by ThemeMode)
VERIFICATION: ktlint + detekt clean; unit compile-check passed. Real build CI-deferred.
STATUS: implemented
```

(The `kotlin-guard` PostToolUse hook ran on each `.kt` write, enforcing the non-negotiable patterns —
no `!!`, no `runBlocking`, no `println`/`android.util.Log` in production.)

---

## 3. review — `reviewer` (Sonnet), loop phase

```
▶ Phase 3/6: review → reviewer (sonnet)
```

Read-only review against the diff. First round finds a real issue and returns **changes requested**:

```
VERDICT: changes-requested
FINDINGS:
  - [High] SettingsViewModel collects the repository Flow on Dispatchers.IO without a
    SupervisorJob scope; a persistence error would cancel the UI state collection.
  - [Med] setThemeMode() not wrapped in runCatching; DataStore IOException would crash the toggle.
```

The orchestrator re-runs **development** (implement pass only — the plan stays approved) with these
findings injected, then re-runs review:

```
↻ review round 2/3
▶ Phase 2/6: development → developer (sonnet)  [implement pass, loop_findings applied]
▶ Phase 3/6: review → reviewer (sonnet)
```

```
VERDICT: approved
NOTES: both findings resolved; viewModelScope used with proper error handling; LGTM.
```

→ Loop satisfied in 2 rounds (cap 3). Result written to `03-review.md`.

---

## 4. [ security ‖ test ] — parallel group

```
▶ Phase 4/6: [security ‖ test] — parallel
▶ Phase 4/6: security → security-analyst (opus)
▶ Phase 4/6: test    → tester (sonnet)
```

Both agents are dispatched **in one message** (true concurrency) and both must return before `qa`.

`security-analyst` audits against MASVS/MASTG and writes `04-security.md`:

```
ISSUES_FOUND: critical=0 high=0 medium=1 low=0
MASVS:
  - [MASVS-STORAGE / MASTG-TEST storage] dark-mode pref is non-sensitive → plain DataStore is fine (no encryption needed).
  - [Med · MASVS-PLATFORM] SettingsRoute deep link not validated against an allow-list (document-only; not a current attack path).
STATUS: clean (1 documented recommendation)
```

`tester` writes unit/integration tests and `04-test.md`:

```
TESTS ADDED:
  - SettingsViewModelTest (Turbine on uiState; MockK repository) — toggle, error path, default-from-system
  - ThemePreferenceRepositoryTest — persists + emits; survives a simulated relaunch
COVERAGE (Kover): :feature:settings 92% line / :core:preferences delta +4%
STATUS: green
```

---

## 5. qa — `qa-engineer` (Sonnet)

```
▶ Phase 5/6: qa → qa-engineer (sonnet)
```

End-to-end / UI verification, writes `05-qa.md`:

```
E2E:
  - Compose UI Test: toggle flips theme immediately; semantics assert dark colors applied
  - Maestro flow: set dark → background app → relaunch → still dark (persistence across launches ✓)
A11Y: toggle has contentDescription + state; min touch target met; contrast AA in both themes
STATUS: pass
```

---

## 6. documentation — `document-writer` (Haiku)

```
▶ Phase 6/6: documentation → document-writer (haiku)
```

Assembles the PR description from all phase outputs and writes `06-documentation.md`. Because this project
uses an Obsidian vault, `document-writer` also creates `<!-- STUB -->` notes for the new module/screen/flow
(via the `manage-vault` conventions) for later filling — it never invents content.

```
PR: "feat(settings): dark-mode toggle with persistence"
  - Summary, screenshots placeholder, acceptance checklist (all ticked)
  - Security review: 0 Critical / 0 High / 1 Medium (documented)
  - Tests: unit + E2E green; coverage noted
VAULT: stubbed screens/SettingsScreen.md, modules/settings.md, business-logic/settings.md (STUB markers)
STATUS: PR ready
```

---

## Done

```
✅ Pipeline complete: add-settings-dark-mode-toggle
   phases: 6/6  ·  review loop: 2 rounds  ·  security: clean  ·  qa: pass
   artifacts: docs/plans/add-settings-dark-mode-toggle/
   telemetry: _telemetry.json (per-phase tokens / cost / skips)

   Next: review the PR; run `document-writer` (or open Obsidian) to fill the new vault stubs before merge.
```

### What this demonstrates

- **Auto-selection** of the platform workflow from the profile (`/sdlc:start` only).
- **Two-pass development** with a human approval gate between plan and implementation.
- **The review loop** firing once (changes-requested → re-implement → approved), capped and content-aware.
- **The parallel group** dispatching security and test together.
- **Platform standard injection** — security ran MASVS/MASTG, not web-OWASP, with zero core changes.
- **Compact handoffs** — each phase returns a small summary; full detail lives in `docs/plans/<slug>/`.

---

## Parallel tasks with a docs repo

The same project, now with its documentation in a separate repository attached as the submodule
`.obsidian-vault`. Two tasks run in parallel, each in its own worktree: one is landed, the other is
dropped. The lifecycle behind it is in [How it works](WORKFLOW.md#6-docs-repo-and-parallel-worktrees-opt-in).
On an Android project the docs repository is the project vault, and its path stays
`.obsidian-vault`: Android Foundation's vault checks and the documentation Definition of Done look
for the vault there, so a docs repo at any other path leaves the PR blocked on a missing vault.

### Configure once

```yaml
# .sdlc/sdlc.local.yaml
docs_repo:
  path: .obsidian-vault
  main_branch: main
  remote: origin
base_branch: develop
```

`.gitignore` must ignore `/.worktrees/` and `/docs/plans/`; `/sdlc:init` offers both lines, and
`/sdlc:doctor` checks them along with the git version (2.33.0 or newer). Commit and push both lines
to the base branch before `setup`: the task worktree is created from `origin/<base_branch>` and needs
them too.

### Create two worktrees

From the main checkout:

```
/sdlc:land setup feat/settings-dark-mode
/sdlc:land setup feat/onboarding-carousel
```

Each call creates `.worktrees/feat-settings-dark-mode` (and `.worktrees/feat-onboarding-carousel`)
from `origin/develop`, checks out `.obsidian-vault` inside it on a docs branch with the same name, and
leaves the branch at stage `setup`. Starting a run in the main checkout instead is refused:

```
⛔ docs_repo: runs happen in a task worktree, not the main checkout.
   Create one:   /sdlc:land setup feat/settings-dark-mode
   Continue in:  /work/app/.worktrees/feat-settings-dark-mode
```

### Run both pipelines

Open one session in each worktree and start the runs side by side:

```
# in .worktrees/feat-settings-dark-mode
/sdlc:start "Settings dark mode"

# in .worktrees/feat-onboarding-carousel
/sdlc:start "Onboarding carousel"
```

Each run marks its branch `in-progress`, works in its own `docs/plans/<slug>/` (git-ignored, inside
the worktree), and ends in the documentation phase: `document-writer` commits the docs as
`docs: settings-dark-mode` on the docs branch in `.obsidian-vault`, pushes the code branch and opens the
PR. It never stages the `.obsidian-vault` gitlink. The branch moves to `docs-committed`, `pr-open` and
`awaiting-decision`. When the run is sealed, its records are archived on the docs main branch under
`sdlc/runs/2026-12-02-settings-dark-mode/`; on the project's first run, before the `_integration`
worktree exists, they wait in `.git/sdlc/runs/` and the first `land` publishes them.

### The handoff and the land question

Each run ends with its handoff:

```
# Land handoff: feat/settings-dark-mode

## Where it stands
Branch `feat/settings-dark-mode` is at `awaiting-decision`.
Worktree: /work/app/.worktrees/feat-settings-dark-mode

## Runs
- settings-dark-mode

## Pull request
State: OPEN
URL: https://github.com/acme/app/pull/41
Checks: 6 passing, 0 failing, 0 pending

## Merge stage
setup → in-progress → docs-committed → pr-open → **[awaiting-decision]** → landing:docs-merged-local → landing:code-merged-local → landing:gitlink-bumped → docs-pushed → code-pushed → landed → cleaned

## Next step
/sdlc:land feat/settings-dark-mode
handoff: /work/app/.git/sdlc/land/feat%2Fsettings-dark-mode.md
```

Then the question "Land `feat/settings-dark-mode` now?" with **Land now** and **Later**. Both
branches answer **Later** here: the PRs still wait for review.

### Land the first branch

After the PR is approved, from the main checkout. `land` checks neither review nor CI, and it
pushes straight to `develop` and to the docs `main`, so you need direct push rights to both (see
[How it works](WORKFLOW.md#6-docs-repo-and-parallel-worktrees-opt-in)):

```
/sdlc:land status
branch                   | stage             | runs | docs↑ | PR         | next
feat/onboarding-carousel | awaiting-decision | 1    | 1     | OPEN 4✓ 0✗ | /sdlc:land feat/onboarding-carousel
feat/settings-dark-mode  | awaiting-decision | 1    | 1     | OPEN 6✓ 0✗ | /sdlc:land feat/settings-dark-mode

/sdlc:land feat/settings-dark-mode
```

The command shows the handoff, asks for confirmation, then runs `land`. Under the merge lock, in
`.worktrees/_integration`, it merges the docs branch into `.obsidian-vault` `main`, merges the code
branch into `develop`, and commits `chore: bump docs submodule for feat/settings-dark-mode`. All
three are local until each is clean; then it pushes docs `main` first and `develop` second, and
GitHub marks PR #41 merged. It removes the worktree and the local branch, flips the archived
`run.md` to `status: landed`, and the final handoff shows `cleaned`. Had another branch been landing
at the same time, the second `land` would exit `3` naming the lock holder; `--wait <sec>` waits
instead.

### Abandon the second branch

The carousel is dropped:

```
/sdlc:land abandon feat/onboarding-carousel
```

`abandon` first refuses, changing nothing, if the worktree or the docs checkout still holds work
that removal would destroy, such as uncommitted changes (`--discard-changes` and `--discard-docs`
override that, after an explicit confirmation). Otherwise it pushes the unpushed docs branch
`feat/onboarding-carousel` to the docs remote, so the docs work is never lost, copies the run
records out of the worktree, removes the worktree, keeps the code branch, and archives the run
with `status: abandoned`. Nothing reaches docs `main`
except the run record. The code PR stays open until you close it.

### What is left

Both runs sit in the docs repository under `sdlc/runs/`, one `landed` and one `abandoned`, and
`/sdlc:report` counts both. `/sdlc:land status --all` still lists the two branches as history,
because the state lives in the git common dir, not in the removed worktrees.

---

<p align="center">
  <a href="WORKFLOW.md">← How it works</a> · <a href="README.md">All docs</a> · <a href="RECIPES.md">Recipes →</a>
</p>
