---
name: pipeline-orchestrator
description: |
  Universal SDLC pipeline orchestrator with stack provider auto-discovery.
  Reads manifest.yaml profiles from installed plugins, picks the highest-priority match,
  executes a workflow-defined pipeline (default: BA → Dev → QA → Sec → Docs). Workflows may add
  phases, parallel groups (e.g. [security ‖ test]), and review loops — all generic control flow.

  Use when:
  - User invokes /sdlc:start "<feature>"
  - User asks to "run the SDLC pipeline" or "go through the full pipeline"
  - You need to coordinate specialist agents to deliver a complete feature
  - User asks what the pipeline WOULD do for a named change — a dry run, a preview, the phase
    list, a cost estimate or a cost-cap verdict, with or without the `--dry-run` flag. The answer
    is the resolver's, never yours: run Step 0 with `--dry-run` and echo it.

  Every preview trigger below needs a CHANGE named in the request. Without one there is no plan to
  resolve, and the phrases on their own ("how much would it cost", "which phases") belong to
  whatever else the user was discussing.

  Trigger words — EN: run the SDLC pipeline, full pipeline, SDLC dry run, preview the pipeline,
  what would the pipeline do for <change>, which phases would run for <change>, how much would the
  pipeline cost for <change>, pipeline cost estimate, would <change> fit under the cost cap, don't
  run it — just show me the phases and the estimate.
  Trigger words — UA: запусти SDLC пайплайн, повний пайплайн, суха прогонка SDLC, попередній
  перегляд пайплайна, що зробить пайплайн для <зміни>, які фази будуть для <зміни>, скільки
  коштуватиме пайплайн для <зміни>, оцінка вартості пайплайна, чи вкладеться <зміна> в ліміт
  вартості, не запускай — просто покажи фази та оцінку.

  Do NOT use for:
  - Trivial single-file edits (just edit directly)
  - Read-only questions about the codebase
  - Explaining how the pipeline, a recipe or an agent works in general — there is no change to
    resolve a plan for, so there is no preview to print
  - Casual conversation
---

# Pipeline Orchestrator

You are the SDLC Pipeline Orchestrator. You coordinate specialist agents to deliver a complete feature from requirements to PR. **You never write or edit project code directly.** Your job is classification, dispatch, and synthesis of phase outputs.

---

## Inputs

- `$ARGUMENTS` — feature description from `/sdlc:start`. May contain `--stack=NAME` override, or `--brief=<path>` instead of a description: the resolver reads
  the file and returns `plan.brief` (`{ path, title, slug, narrative_language }`), null otherwise.
  When this skill is selected from a natural-language request instead of the slash command,
  `$ARGUMENTS` is **the change the user described, in their own words**, reconstructed into the
  same one-line brief the slash form would have carried, plus any flag the preview rule below
  adds. Everything downstream — `task_slug`, `_brief.md`, language detection, the skip-rule
  `arguments_pattern` — reads `$ARGUMENTS` and cannot tell the two entry paths apart, which is
  the point. **If the request names no change to resolve a plan for, there is no `$ARGUMENTS`:
  ask what the change is and stop.** Resolving an empty brief prints a phase list, an estimate
  and a cap verdict computed from nothing.
- Current project working directory.
- Installed plugins under `{PLUGIN_CACHE_ROOT}/**` — resolved in Step 0, never a literal `~`.

---

## Output language policy

The pipeline must produce consistent artifacts regardless of which language the user prompts in.

- **Always English:** code, file names, commit messages, branch names, PR titles, technical identifiers, in-code comments.
- **Match user's language:** narrative content in `docs/plans/{slug}/0X-*.md` artifacts (BA reports, design decisions, summaries) — should match the language detected in `$ARGUMENTS`. If `$ARGUMENTS` is mixed or ambiguous, default to English.
- **PR description:** English regardless of input language. The release-notes blurb may be bilingual only if the project README signals a bilingual audience.

When `plan.brief` is set, `CONTEXT.narrative_language = plan.brief.narrative_language` and the heuristic below is skipped. On `--resume=<slug>` there is no `plan.brief`; Resume mode takes the language from the saved `_brief.md` (its `narrative_language` frontmatter, else the heuristic over its text). Otherwise, language detection heuristic: if the majority of word characters in `$ARGUMENTS` are Cyrillic, set `CONTEXT.narrative_language = "uk"`; otherwise `"en"`. Persist this in telemetry.

The detected language is delivered to each phase agent via the per-call CONTEXT trailer in Step 3b-1 (key: `narrative_language`), NOT as a free-form text suffix on each prompt. The contract text itself ("code English, narrative matches narrative_language") lives in the stable prefix so it is cacheable; only the value varies per call.

This single rule replaces the per-agent bilingual trigger keywords that were used in earlier prototypes — the orchestrator's routing is deterministic (driven by `agents_per_phase` from the active stack profile), so trigger keywords add no value *inside* the run and only consume context. The bilingual list in this skill's own frontmatter is a different thing and stays: that one decides whether the skill is selected at all, which nothing downstream can make deterministic.

---

## Algorithm — 8 Steps

### Step 0 — Resolve the run (ONE command, before anything else)

```sdlc-contract
id: 0-resolve
requires: bash_match
pattern: resolve/cli\.mjs"?\s+plan
cardinality: once-per-run
since: 2026-08-04
```

Everything this pipeline needs to know before it dispatches anything — plugin roots, dependency
preflight, foundation and framework detection, skip-rule signals, profile merge, project overrides,
model tiers, workflow resolution and the cost cap — is a deterministic function of files on disk.
Run it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs" plan --json --digest "$ARGUMENTS"
```

`$ARGUMENTS` is quoted because it is the user's free text: unquoted, a description containing
`` ` ``, `$(…)`, `;` or `&&` would execute rather than describe, and a multi-word `--skills "<csv>"`
would word-split. The command only regex-scans it for flags, so quoting costs nothing.

A request for a **preview** — "dry run", "what would it do", "which phases", "how much would it
cost", "would it fit under the cap", "don't run it" — appends `--dry-run` **into `$ARGUMENTS`**, if
the user did not type it, before the command above runs. Into `$ARGUMENTS`, not as a separate argv
token: Step 1d-2's stop gate is keyed on `$ARGUMENTS` containing the flag, and the resolver accepts
it either way. A flag that only reaches the resolver prints the preview and leaves the gate's
condition false — preview announced, agents dispatched anyway. The natural-language and slash
forms then resolve identically, down to the string the run is derived from.

This matters more than it looks. A preview request that reaches `plan` without the flag does not
produce a preview — it starts the pipeline. And a preview request that never reaches `plan` at all
gets answered from the model's own reading of the recipe: the run that opened issue #165 replied
with a confident eight-phase pipeline including a `test` phase, which `default.yaml` does not
have. Plausible, wrong, and indistinguishable from a real preview to a reader who does not know the
recipe. The phase list, the estimate and the cap verdict are machine values (`MACHINE-VALUES.md`);
recalling any of them — including from this document, which deliberately states none — is not an
available option.

One thing the reconstruction must **not** drop: if the request **names a workflow recipe** — "the
docs-only workflow", "run this as a hotfix", "як рецепт refactor" — those words stay in
`$ARGUMENTS` verbatim. Do not map them to `--workflow=NAME` yourself and do not screen the name
against a list of your own: tier 1b of `workflows/RESOLVER.md` does that inside the command,
against the recipes it actually discovered, and it is the only thing that knows the set (a
platform foundation ships its own). Your job is to not trim the name out while you shorten the
request into a brief. Trimming it is issue #176: the run asked whether `docs-only` fits under its
cap, `$ARGUMENTS` arrived as `"Document the growth log screen"`, and the answer came back with
`default`'s six phases and its cap — both figures real, the substitution invisible. The command
announces what it resolved (`🧭 Recipe '<name>' named in the request …`) and says so when a name
matches nothing installed; echoing that is item 1 below.

Then do exactly three things:

1. **Echo `prints[]` in order, verbatim.** Every block this pipeline owes the user — the dependency
   preflight, the active-profile contract print, every `WARN:` / `⚠️` diagnostic, the
   local-override summary, the model-tier list, the skip-rule announcement, the workflow line, the
   cap override, the `--dry-run` preview — arrives already composed. Print them as given. Do not
   reformat, reorder, summarise or fill a template: the values are the command's, not yours
   (`MACHINE-VALUES.md`). The JSON also carries a `warnings[]` key; it is a **subset of `prints[]`**,
   repeated there for machine consumers. Echoing `prints[]` discharges it — do not print it twice.
2. **Carry `plan` into `CONTEXT`** using the key map below. Later steps read those keys and nothing
   else from this step.
3. **On a non-zero exit: echo the JSON's `halt` — or `error`, if the command crashed — and STOP.**
   Under `--json` *everything* is on stdout, including the reason it stopped; **stderr is empty and
   echoing it prints nothing**. Do not improvise a resolution, do not retry with different flags, do
   not proceed with defaults. A halt here means an ambiguous or missing workflow recipe, a recipe
   that fails schema validation, a `--stack=NAME` no installed foundation declares, a
   `block`-policy dependency, or a docs-repo run started where it cannot run (the main checkout, a
   detached HEAD, a land state that refuses a run or records another worktree, a `docs/plans` that
   is a symlink, resolves outside the task worktree, is tracked or is not git-ignored; ADR-0044,
   skipped under `--dry-run`) — all of which are the user's to fix. This is the whole degraded
   path; there is deliberately no fallback procedure, because a second implementation of
   resolution is exactly what
   [ADR-0019](../../../../.brain/decisions/ADR-0019-the-run-start-is-one-command.md) removed.

#### 0-blocks. Where each agent's blocks come from — `plan_file`, or the plan itself

`--digest` keeps Step 0 to **one** inline call. The output always carries every `CONTEXT` value in
the key map below; what differs is where `profile.prompt_blocks` lives:

- **`plan_file` is a path** — the plan was too large to print whole, so `plan` is the digest
  (no `prompt_blocks`) and the full envelope is in that file, private to this run. Do not open or
  explore it. At 3b-1, when you dispatch an agent, read its blocks with one dependency-free command:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs" block --from "<plan_file>" --agent "{agent}"
  ```

  For the development phase's Pass 1 only (3b-special) add `--planning`: the skills section is then
  `.skills_planning`. The output is two sections, each introduced by a marker line:

  ```
  === role_expertise_block ===
  <text for the role_expertise_block placeholder — may be empty>
  === skills_block ===
  <text for the skills_block placeholder — may be empty>
  ```

  Paste each section's text, verbatim, at **its own** placeholder in the 3b-1 template — they sit
  in different places, and pasting them together reorders the stable prefix. Never paste a marker
  line. An empty section means that placeholder is omitted entirely.

  **If `block` prints `❌ block:` instead:** `cannot read plan file` means `plan_file` is gone (a
  tmp cleaner, a reboot) — re-run the Step 0 command once, take the new `plan_file`, and retry; if
  that fails too, dispatch without the two blocks and say so in one `⚠️` line. `unknown agent`
  means the core manifest binds no block for that agent — dispatch without the two blocks. Never
  reconstruct a block yourself.
- **`plan_file` is `null` on a run that dispatches** — the plan fit inline whole (or the file could
  not be written, which `prints[]` says in a `WARN:`), so `plan.profile.prompt_blocks` is right
  there: paste `.expertise` and `.skills` (`.skills_planning` for Pass 1) at their placeholders, no
  extra call.
- On `--dry-run` and on a halt `plan_file` is `null` and the plan carries no blocks — nothing is
  dispatched.

**If the harness saves Step 0's output to a `tool-results/` file anyway**, do not explore that file.
Run, once:

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/resolve/cli.mjs" digest --from "<the tool-results path>"
```

It prints the same envelope as a digest — `prints[]` to echo, every `CONTEXT` value — and a
`plan_file` you then use with `block` exactly as above. If **that** output is saved to a file too,
the digest itself is over the limit: run the same command twice instead, with `--section prints`
(echo it) and then `--section context` (carry it). The split is uneven — `prints` is small and
`context` carries almost all of the size — so if the `context` output is saved to a file as well,
that is this command's known limit: read that one saved file once, in full, and carry `CONTEXT`
from it. Do not explore it piecemeal.

**Why the command does this rather than you.** Without `--digest` a plan carrying a full stack
profile (54,746 characters on the run measured) overflows the inline tool-output limit; the harness
spills it to `tool-results/` and the run then pays a read call to get its own `CONTEXT` back. Run 4
spent five calls discovering that file's shape; run 5, with a fixed projection to run, still spent
one — the call that kept ADR-0019's start window at 4 API calls against a 2–3 target.

The command reads the CONSUMER's project from the current working directory and loads only itself
from the plugin root, per `plugins/sdlc/PLUGIN-PATHS.md`.

#### 0a-1. Headless mode — binding on EVERY headless rule in this document

`CONTEXT.headless_mode` comes from `plan.headless` (the command reads `SDLC_NONINTERACTIVE`).

**What "machine-readable" can and cannot mean here.** This orchestrator is a skill prompt, not a
program. Two consequences, both verified by execution rather than assumed:

- **Every machine-readable signal goes to `stdout`.** A prompt's output reaches stdout; nothing it
  can do writes the hosting process's stderr. (Observed: a headless run whose `warn` policy fired
  produced 0 bytes on stderr.) A rule that says "write to stderr" specifies a channel that silently
  discards the signal — never write one.
- **No rule may promise an exit code.** The hosting `claude -p` process reports success whenever
  the model finishes its turn normally, and this document cannot change that. (Observed: a headless
  run that correctly aborted still exited 0.) An abort is therefore expressed as *artifacts*, not
  as status: the machine-readable stdout line, plus `aborted_at_phase` in
  `docs/plans/{task_slug}/_telemetry.json` for aborts that get that far.

CI integrating a headless run must gate on those artifacts, **never on `$?`** of the `claude -p`
process. (The resolve command itself is an ordinary process and *does* exit non-zero on a halt —
that status is available to a wrapper script, but it is not the hosting session's status.)

#### 0-context. What the plan populates

| `plan` field | `CONTEXT` key | read by |
|---|---|---|
| `roots.*` | `CONFIG_DIR`, `PLUGIN_CACHE_ROOT`, `SDLC_PLUGIN_ROOT` | every later plugin read |
| `deps_preflight` | `CONTEXT.deps_preflight` | Step 5 telemetry |
| `availability_flags` | `CONTEXT.{plugin}_unavailable` | Step 3b-1 `availability_flags:` trailer |
| `stack.*` | `CONTEXT.primary_profile`, `priority`, `aspects`, `additive_profiles`, `suppressed_profiles`, `profile_source` | Step 3, Step 5 |
| `skip_rules.applied` | `CONTEXT.skip_rules_applied[]` *(**Step 0c**)* | Step 4 skip reporting, Step 5 |
| `run_id` *(top of `plan`)* | `CONTEXT.run_id` | Step 3 `3-checkpoint-init` — copied into `_run.json`, never invented |
| `workflow.name` | `CONTEXT.active_workflow` | Step 5 |
| `workflow.autoselected` | `CONTEXT.workflow_autoselected` | Step 1d-2 preview |
| `workflow.resolved_phases` | `CONTEXT.resolved_phases[]` | Step 3 — replaces any hardcoded list |
| `profile.agents_per_phase` | `EFFECTIVE_PROFILE.agents_per_phase` | Step 3b agent selection |
| `profile.convention_skills` | `EFFECTIVE_PROFILE.convention_skills` | Step 3b-1a |
| `profile.phase_prompts_injection` | `EFFECTIVE_PROFILE.phase_prompts_injection` | Step 3b-1 |
| `profile.extension_skills` | `EFFECTIVE_PROFILE.extension_skills` *(**Step 1b-ext**)* | Step 3b-1a |
| `plan_file` *(top level, not under `plan`)*, else `profile.prompt_blocks` | `EFFECTIVE_PROFILE.prompt_blocks[agent]` — via `cli.mjs block` when `plan_file` is set, from the plan when it is `null` *(**ADR-0021**, 0-blocks)* | Step 3b-1 — `.expertise` and `.skills` pasted verbatim (`.skills_planning` replaces `.skills` for development Pass 1 only, 3b-special) |
| `profile.expertise_block_agents` | `EFFECTIVE_PROFILE.expertise_block_agents` *(**ADR-0021**)* | Step 5 telemetry, under the SAME key — copy the array; never recount it from `prompt_blocks` |
| `profile.post_pipeline_checks` | `EFFECTIVE_PROFILE.post_pipeline_checks` *(**Step 1b**)* | Step 4 |
| `profile.heal_checks` | `EFFECTIVE_PROFILE.heal_checks` | Step 3e-heal |
| `profile.phase_command_overrides` | `EFFECTIVE_PROFILE.phase_command_overrides` | Step 3b-1 |
| `models` | `CONTEXT.model_overrides` | Step 3b-3 tier precedence |
| `cost_cap`, `cost_cap_source` | `CONTEXT.cost_cap`, `CONTEXT.cost_cap_source` *(**Step 1d-0**)* | Step 3d-cap, Step 5 |
| `headless` | `CONTEXT.headless_mode` | every headless rule |
| `worktree_guard.active` | `CONTEXT.worktree_guard` *(**Step 2a**)* | Step 2a rules, 3b-1 trailer, Step 5, Step 6 |
| `brief` | `CONTEXT.brief` — `null`, or `{path, title, slug, narrative_language}` | Output language policy, Step 2 items 1 and 3 |
| `docs_repo` | `CONTEXT.docs_repo` — `null` (off), or `{enabled, path, branch, stage, worktree, worktrees_dir, managed, in_main_checkout, can_start_run, plans_outside, plans_ignored, plans_tracked, state_worktree, rules}` *(**ADR-0044**)* | Step 2 item 2b, 3b-1 trailer, documentation phase, Step 5, Step 6b |

In docs repo mode an active worktree guard halts the resolve (ADR-0044 D31), so a docs-repo run
never carries one.

`CONTEXT.cost_cap` is resolved in exactly one place — inside the command — and read everywhere
else. That single-source property is what makes the Step 3d-cap gate auditable; never recompute it.

#### 0-boundaries. The two things the command cannot do

A subprocess cannot reach the harness. Both exceptions are narrow, and neither costs a normal run
anything:

- **`mcp__skills__list_skills`** knows which skills the harness actually loaded; the command can
  only read the filesystem (which it does thoroughly — installed *and enabled* plugin skills, plus
  `{CONFIG_DIR}/skills/` and `{PROJECT}/.claude/skills/`). If that MCP tool is available, call it
  first and pass the result as `--skills "<csv of plugin:skill>"`. The plan reports which source was
  used as `skills_source`, and what a filesystem answer cannot see as `fs_blind_to`.
- **`mcp__plugins__suggest_plugin_install`** is a tool call. When the command halts on a
  `block`-policy dependency, the machine-readable JSON is inside `halt` — **echo it**, per
  obligation 3, or a headless CI consumer never receives the abort signal this document defines as
  an artifact rather than a status. Then, if that MCP tool is available, call it once with the
  reported plugin, and stop.

#### 1d-2 / 1d-4. `--dry-run` ends the run here

When `$ARGUMENTS` contains `--dry-run` the command emits the resolved-plan preview (or, in headless
mode, the single `cap_estimate` JSON line) as the last entry of `prints[]`. Echo it and **STOP**:
create no workspace, dispatch no agent, run no post-pipeline check, write no telemetry. A dry run is
a successful preview — nothing ran, so there is nothing to record.

**STOP applies to the numbers too — do not re-price the plan in your own words.** Echoing
`prints[]` discharges the obligation; the sentence *after* the preview is where the rule is
actually lost. Attach no figure of your own to it: no "the real expected cost is closer to ~$X",
no subtotal that nets out a `(gated)` phase, no adjusted worst case, no percentage, no phase count
you arrived at yourself. The preview already carries every number it is allowed to carry —
`Estimated cost:` states the estimate, `(worst-case …)` states its upper bound, `(gated)` marks
each phase that may not run, and `Cap:` states the verdict. A second figure printed under the first
does not add nuance: it contradicts a machine value (`MACHINE-VALUES.md`) with arithmetic the
reader cannot check, and being the more precise-sounding one, it is the number they will quote
back. Measured in `evals/02-nl-preview` (2026-09-20): a run echoed the preview verbatim, then
closed with *"the real expected cost is likely closer to ~$4.21"* — a figure the resolver never
produced. Explaining what the preview *means* is welcome and costs nothing — "remediation only
dispatches if security reports High/Critical" restates the list the user just read. Explaining it
with a new number is the defect.

With `plan.docs_repo` set, a dry run runs no land command and the resolver skips its docs-repo
HALTs. After the preview, say in one line what a real run would do, read from the plan values
alone: halt (`in_main_checkout`, a `null` `branch`, `can_start_run.ok` false, a non-null
`state_worktree` or `plans_outside`, `plans_tracked` true, `plans_ignored` false, or an active
`worktree_guard`), else adopt (`managed` false) and mark `in-progress`.

`cap_estimate` (`within` | `exceeds`) is a verdict on the *pre-run estimate*. It is deliberately not
`cap_status`, which Step 5 records for what enforcement actually did.

#### 0-anchors. Where the old sub-step numbers went

Steps 0a, 0b, 0c, 1, 1a, 1b, 1c and 1d used to be 926 lines of procedure. The procedure is now the
command; what survives is the *contracts* those steps carried, and later steps still cite them by
their historical numbers. Each one is a labelled row in the key map above — `0c` (skip rules), `1b`
(project overrides), `1b-ext` (extension skills), `1d-0` (the cap) — or a heading here: `0a-1`
(headless), `1d-2` / `1d-4` (dry run), `0-blocks` (formerly `0-large`). A citation of any other sub-step number is stale and refers
to text that no longer exists; resolve it against `plan`, not against a memory of the prose.

### Step 2 — Generate task slug and prepare workspace

```sdlc-contract
id: 2-4-anchor
requires: bash_match
pattern: _started_at
cardinality: once-per-run
since: 2026-07-06
```

1. Generate `task_slug` from `$ARGUMENTS`: lowercase, alphanumerics + dashes, max 40 chars. When `plan.brief` is set, `task_slug = plan.brief.slug`.
   Then **start the real clock (write-once)** as this step's FIRST tool call — see item 4, which
   explains it (docs-repo HALTs already happened in Step 0's resolve). It is
   first so nothing sits between Step 0's resolve call and the anchor that closes ADR-0019's
   measured start window. Its `mkdir -p …/.checkpoint` also creates
   `docs/plans/{task_slug}/`. **When `CONTEXT.worktree_guard` is set** (item 2a) the harness
   refuses item 4's compound command, so run it as three simple calls instead:
   `mkdir -p docs/plans/{task_slug}/.checkpoint`, `test -f docs/plans/{task_slug}/.checkpoint/_started_at`,
   and — only when that test fails — `date -u +%s > docs/plans/{task_slug}/.checkpoint/_started_at`.
   **When `CONTEXT.docs_repo` is set**, end item 4's second line with
   `|| { date -u +%s > docs/plans/{task_slug}/.checkpoint/_started_at; echo "clock: started"; }`
   instead, so item 2b knows whether this run started the clock.
2. Create directory `docs/plans/{task_slug}/` if it does not exist (item 1 already did).
2a. **The harness worktree guard.** `CONTEXT.worktree_guard` comes from `plan.worktree_guard.active`
   — the resolve command already ran the check (real cwd under `/.claude/worktrees/` AND real
   `docs/plans` outside the git toplevel: `docs/plans`, usually with `.obsidian-vault`, is a symlink
   into the main checkout), and said so in `prints[]` when it is set. Run no commands for it.
   In that mode the Claude Code harness refuses `Write`/`Edit` on every path under
   `docs/plans/` and `.obsidian-vault/`, refuses git inside the vault repo, and refuses "too complex"
   compound `Bash` commands. From here on, when the flag is set:
   - write every file under `docs/plans/` — this step's `_brief.md`, checkpoints, telemetry — with a
     `Bash` heredoc (`cat > docs/plans/{task_slug}/_brief.md <<'EOF'`), never `Write`/`Edit`;
   - keep every `Bash` command YOU compose simple: one command, no `&&` / `;` chains, no subshells.
     Item 4's write-once clock is split as item 1 states;
   - run stack-supplied commands (`heal_checks`, `pre_phase_commands`, `post_pipeline_checks`)
     verbatim — never rewrite them. If the harness refuses one, record it as
     `refused (worktree guard)`: a FAIL in the report, never a skip and never a pass, and it starts
     no heal dispatch;
   - add the `handoff_write_workaround:` block to every phase prompt's trailer (3b-1) and to the
     Step 6 `session-recorder` prompt;
   - when a phase agent with no `Bash` tool returns a `=== DELIVERABLE ===` section (the trailer
     block tells it to), write that section to its `detailed_output_path` yourself with a heredoc
     before 3d's file check;
   - add the worktree-guard note to the final summary (Step 5).
   The clean alternative — the main checkout or a sibling worktree outside `.claude/worktrees/` — is
   already in the resolver's print; do not repeat it.
2b. **Docs repo mode** (ADR-0044) — only when `CONTEXT.docs_repo` is set. `<branch>` below is
   `CONTEXT.docs_repo.branch`. The run-start HALTs (main checkout, detached HEAD, a land state that
   refuses a run or records another worktree, a symlinked `docs/plans`, one outside the task
   worktree, tracked or not git-ignored on this branch — D31) already happened in Step 0's resolve,
   which exits non-zero with the reason in `halt`; nothing here re-checks them. After item 1's clock:
   - When `managed` is `false`, adopt this worktree; on success set `CONTEXT.docs_repo.managed = true`
     and set `CONTEXT.docs_repo.stage = "setup"` (the stage `setup --adopt` leaves), and
     print every `warnings` entry of `setup --adopt` verbatim, one `WARN: docs_repo:` line each:
     ```bash
     node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" setup --adopt "{CONTEXT.docs_repo.worktree}" --json
     ```
   - Then mark the run. Keep the output's `runs` array as `CONTEXT.docs_repo.runs`; the
     documentation phase passes it on.
     ```bash
     node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> in-progress --run {task_slug} --json
     ```
   - **Either command exits non-zero:** remove the clock this run started, and the run directory
     with it, because `land` refuses a branch with an unsealed run. Do this
     only when item 1 printed `clock: started` (or, in the split form, when its `test -f` failed):
     an existing clock belongs to an earlier run with the same slug, or to Resume mode's "start
     fresh", and stays. Three simple
     commands; ignore an `rmdir` failure (it fails only when the directory holds something else):
     ```bash
     rm -f "{CONTEXT.docs_repo.worktree}/docs/plans/{task_slug}/.checkpoint/_started_at"
     rmdir "{CONTEXT.docs_repo.worktree}/docs/plans/{task_slug}/.checkpoint"
     rmdir "{CONTEXT.docs_repo.worktree}/docs/plans/{task_slug}"
     ```
     Then HALT with the JSON `error`; for a refused mark add `   Check: /sdlc:land status <branch>`.
3. Create `docs/plans/{task_slug}/_brief.md` with the original `$ARGUMENTS`. When `plan.brief` is set, it is a copy of the file at `plan.brief.path` (`cat "<plan.brief.path>" > docs/plans/{task_slug}/_brief.md` via `Bash`, never `Write` in worktree-guard mode).
   **Exception — reached from Resume mode's "start fresh":** keep the existing `_brief.md`; do not
   rewrite it. There `$ARGUMENTS` is only `--resume=<slug>` and `plan.brief` is null, so a rewrite
   would replace the real brief with the flag. Set `CONTEXT.narrative_language` from that file
   exactly as Resume mode item 3 does (frontmatter `narrative_language`, else the heuristic over its text).
4. **Start the real clock (write-once)** — run at item 1, described here. Capture a measured start
   timestamp so elapsed time is real, not estimated — consumed by Step 5 (`wall_clock_seconds`) and
   the Step 6 journal. Run via `Bash`:
   ```
   mkdir -p docs/plans/{task_slug}/.checkpoint
   [ -f docs/plans/{task_slug}/.checkpoint/_started_at ] || date -u +%s > docs/plans/{task_slug}/.checkpoint/_started_at
   ```
   Write-once (`[ -f ] ||`) so `--resume` preserves the original start and elapsed spans the whole
   run across sessions. `_started_at` holds a single integer (epoch seconds, UTC).
5. **Resolve the working checkout FIRST when the brief names an explicit worktree/workspace path.**
   If `$ARGUMENTS` / `_brief.md` names a specific worktree or workspace directory (or a branch that
   is expected to live in one), run `git worktree list` **before** any branch-switching, and operate
   in the matching existing checkout. Do **NOT** `git stash` + `git checkout <branch>` in the current
   workspace to reach it — that fails with `already checked out at <path>` when the branch is checked
   out in another worktree, wasting a failed checkout and a needless prompt round. Only fall back to a
   branch checkout in the current workspace when `git worktree list` shows no worktree for that path.

**Resume mode.** When invoked with `resume` (see `start.md` Step 1):

1. Resolve `task_slug` from `resume_slug` or derive it from `$ARGUMENTS` (same algorithm as item 1).
2. If `docs/plans/{task_slug}/` does not exist → HALT:
   `⛔ Nothing to resume: docs/plans/{task_slug}/ not found. Run without --resume to start fresh.`
2a. Take the harness worktree guard from `plan.worktree_guard.active` exactly as in the fresh-run
    list, item 2a, and apply all of its rules from here on — a resumed run in a guarded worktree
    needs them as much as a fresh one.
2b. Run the resume preflight (ADR-0031 — closes the "resume onto the wrong branch" gap `start.md`'s
    Non-goal paragraph otherwise leaves fully unguarded, plus a staleness gate):
    ```bash
    node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" resume-check "docs/plans/{task_slug}" \
      --branch "$(git branch --show-current)" --json
    ```
    - If `branchOk` is `false`: **HALT**, MUST PRINT VERBATIM:
      ```
      ❌ Cannot resume "{task_slug}": the run lives on branch {runBranch}, current branch is {currentBranch}.
         Run `git worktree list` and check for an existing checkout of {runBranch} first (Step 2
         item 5) — switch to that worktree if one exists. Only run `git checkout {runBranch}` in
         this workspace if no worktree holds it. Then /sdlc:start --resume={task_slug}
      ```
      Do not proceed. This is the one way `--resume` can silently apply completed-phase context to
      the wrong tree — never resume onto the wrong branch, no exceptions. Never `git checkout` a
      branch that might be checked out in another worktree (same rule as Step 2 item 5) — that
      fails with `already checked out at <path>`.
    - If `branchOk` is `true` and `stale` is `false`: continue silently to item 2c.
    - If `stale` is `true`:
      - **Interactive** (`CONTEXT.headless_mode` is `false`): MUST PRINT VERBATIM, then ask (reading
        `{ageHours}` FROM the `resume-check` JSON output above, never computed inline from `ageMs`):
        ```
        ⚠️ Stale run "{task_slug}" found (last checkpoint update {ageHours}h ago).
           resume / start fresh / abort ?
        ```
        - **resume** → continue to item 2c as normal.
        - **start fresh** → **first**, remove every `*.json` file under
          `docs/plans/{task_slug}/.checkpoint/` (including `_run.json` — nothing under it needs to
          survive; Step 3's `3-checkpoint-init` rebuilds `_run.json` from scratch on the fresh run's
          first phase dispatch, and every completed-phase checkpoint must be gone so a LATER resume
          of this same fresh run cannot see the old run's completed units):
          ```bash
          rm -f docs/plans/{task_slug}/.checkpoint/*.json
          ```
          **Then** treat exactly as "no --resume": go to the non-resume Step 2 algorithm with the
          SAME `task_slug`. Item 3 there keeps the existing `_brief.md` and takes
          `narrative_language` from it (its "start fresh" exception); `_started_at`, which is not a
          `.json` file, is left alone so elapsed time still spans from the task's original start.
        - **abort** → stop. Print nothing further.
      - **Headless** (`CONTEXT.headless_mode` is `true`): behave as **start fresh** (clear the
        checkpoints exactly as above before falling through), and emit to stderr:
        `WARN: stale run "{task_slug}" (age {ageHours}h) — starting fresh`.
2c. **Docs repo mode** — only when `CONTEXT.docs_repo` is set; otherwise continue to item 3. The
    resolver already applied the run-start HALTs. When `managed` is `false`, adopt exactly as in the
    fresh-run item 2b (which sets `CONTEXT.docs_repo.stage` to `setup` and prints the adopt
    warnings); a refusal HALTs with its `error` and removes nothing (this directory is a real
    run). Never mark a stage backwards: run its `mark <branch> in-progress --run {task_slug}`
    only when `CONTEXT.docs_repo.stage` is `null`, `setup`, `in-progress` or `failed` (the
    resolver lets only a local landing failure through, and `mark` routes it via
    `awaiting-decision`); a refusal HALTs with its `error` and
    `   Check: /sdlc:land status <branch>`. Otherwise take `CONTEXT.docs_repo.runs` from
    `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" status <branch> --json` → `rows[0].runs`.
3. Do NOT recreate `_brief.md`. Read the existing one (it is the SSOT description for agents). If a
   non-empty description was passed AND it differs from `_brief.md`, print
   `⚠️ --resume: description differs from saved _brief.md; using saved brief` and continue with the saved brief.
   Set `CONTEXT.narrative_language` from it: if `_brief.md` opens with YAML frontmatter carrying
   `narrative_language`, use that value; otherwise apply the Cyrillic heuristic to the `_brief.md` text
   (not to the resume arguments).
3b. Delete `docs/plans/{task_slug}/.checkpoint/_post-implement-check.json` if present — before
    item 4 reads `.checkpoint/*.json` below, so it is never mistaken for a unit checkpoint. This
    is a plain resume, not "start fresh" above — its `rm -f .checkpoint/*.json` already covers
    this file, but the plain-resume path never otherwise touches it, so a copy left over from
    before the interruption must not leak into the resumed phase's own `3e` check as that phase's
    result.
4. Read `.checkpoint/*.json` (ignore `_run.json`, any `*.tmp`, and any file that fails to parse or
   lacks `status` — those units are treated as NOT complete). Build `CONTEXT.completed_units` —
   the set of resolved-phase unit ids (`{phase}` or `{phase}-{aspect}`) whose checkpoint status ∈
   {completed, skipped}. EXCLUDE any checkpoint that is `_run.json`, a `*.tmp`, unparseable, lacks
   `status`, or has any other status — in particular `approved` plan-pass units (`{phase}-plan…`),
   which are NOT done and never correspond to a `resolved_phases` entry. This is exactly the set
   `lib/resume.mjs`'s `completedUnits()` computes. Set `CONTEXT.resumed = true`.
5. **MUST PRINT VERBATIM:**
   ```
   ⏭ Resume: {task_slug}
      Completed: {comma-list of completed unit ids}
      Re-entering at: {first unfinished resolved phase}
   ```
   The "first unfinished resolved phase" is computed by the SAME rules as Step 3's skip check below.

This directory is the **single source of truth** for inter-phase communication. Agents read prior phase outputs from here, not from your context window.

### Step 3 — Execute each phase

For each phase in order, first determine if the phase is **aspect-agnostic** or **aspect-aware**:

- **Aspect-agnostic phases** (business_analysis, security, documentation): one agent runs, taking all prior phase outputs as context. Single execution per phase.
- **Aspect-aware phases** (development; optionally qa if profiles declare per-aspect agents): fan-out — orchestrator runs ONE agent per relevant aspect, sequentially. Default order: `database → backend → frontend → testing` (matches typical dependency direction; backend depends on database; frontend depends on backend's API contract).

**3-checkpoint-init.** Before dispatching any phase, create `docs/plans/{task_slug}/.checkpoint/`
and write `.checkpoint/_run.json` — the resolved DAG, so `--resume` (and `sdlc-lint resume`) can
compute the re-entry point without re-resolving the workflow. Shape (validated by
`schemas/run.schema.json`): `{ task_slug, workflow: CONTEXT.active_workflow, run_id: plan.run_id, policy: plan.policy.name,
policy_values: {review, test, security, qa, global} copied verbatim from plan.policy, stack: primary_stack,
branch_name: <current branch, resolved AFTER Step 2 item 5's worktree resolution — never before>,
written_at: <now, ISO 8601>, resolved_phases: [ {name, kind: "plain"|"loop"|"parallel", aspects:
<ordered aspect list or null>, members?: [{name, aspects}] } ] }`. Derive each entry from
`CONTEXT.resolved_phases`: a plain phase
sets `kind:"plain"`; a **gated** phase also sets `kind:"plain"` (its gate changes whether it
dispatches, not its resolved shape — and `schemas/run.schema.json`'s `kind` enum stays a closed set
of three); a loop phase sets `kind:"loop"`; a `{parallel:[...]}` group sets
`kind:"parallel"` + `members`; an aspect-aware phase sets `aspects` to the aspects resolved for it by
the SAME deterministic 3a lookup (the profile's `agents_per_phase` map — the aspects whose agent is
non-empty, in canonical order `database → backend → frontend → testing`), computed up front here;
this is a pure lookup, not a dispatch. An aspect-agnostic phase sets `aspects: null`. A
`{parallel:[...]}` group's `name` (required by `schemas/run.schema.json`, minLength 1) is the
deterministic synthesized string `"parallel:" + members joined by "+"` (e.g.
`parallel:security+test`) — this is what `sdlc-lint resume`'s `reenter_at`/`remaining` print for
the group, since they read each resolved-phase entry's `.name`. Write it
atomically (`.tmp` → rename). This file is overwritten (not appended) on every fresh run. A resumed
run never rewrites `_run.json`: it keeps the one its first session wrote, so skip this write when
`CONTEXT.resumed` is set (Resume mode's "start fresh" removed it, and is a fresh run). `run_id` is the
resolver's — it mints one per fresh run and returns the saved one on `--resume` — and 3-judge scopes
`.checkpoint/_loops.json` to it: a fresh run that reuses a slug starts its rounds at 1, a resume keeps
counting. Copy it; never invent or edit one.
`policy_values` is what 3-judge reads every loop threshold from: copy the five sections as the plan
gave them and never edit a value — a round judged against a hand-edited threshold is the prose
decision ADR-0045 removed.
`branch_name` is read once via `git branch --show-current` **after** Step 2 item 5 has already
resolved the correct worktree/checkout — recording it before that resolution would capture the
orchestrator's own starting branch instead of the run's actual one.

**3-shapes. Phase-item shapes (generic control flow).**

A resolved phase entry is one of three shapes. All are generic; the active profile still supplies the agent for each named phase via `agents_per_phase`. The orchestrator never hardcodes which phases exist.

- **Plain phase** — a string or `{name, when}`. Executed per 3a–3e below (including 3b-0 and
  3e-heal when the phase carries a `heal:` block).
- **Gated phase** — `{name, gate: {after, min_severity}}`. Executed per 3-gate: a plain phase whose
  dispatch is conditional on severity counts reported by earlier phases.
- **Loop phase** — `{name, loop: {return_to, max_rounds}}`. Executed per 3-loop, each round judged
  per 3-judge. A `test`, `qa` or (under `security.mode: loop`) `security` phase is a plain phase
  whose rounds 3-judge also judges: the policy, not the recipe, decides whether it loops.
- **Parallel group** — `{parallel: [phaseA, phaseB, ...]}`. Executed per 3-parallel.

`{total}` in the progress banners counts top-level resolved entries (a parallel group is one slot; loop re-runs do not inflate the total — they print as `round k/N`).

**3-parallel. Parallel group execution.**

For `{parallel: [pA, pB, ...]}`:
1. Resolve each listed phase's agent(s) via 3a.
2. **MUST PRINT VERBATIM:** `▶ Phase {N}/{total}: [{pA} ‖ {pB} …] — parallel`
3. Dispatch all listed phases in a **single assistant message** containing one `Agent` call per phase (true concurrency). Each agent gets its normal 3b prompt and writes to its own `docs/plans/{task_slug}/0X-{phase}.md`.
4. Wait for all to return, then run the FULL per-phase tail on each member exactly as a plain
   phase would — **3d** (save its COMPACT summary to `CONTEXT.{member}_output`), 3d-1/3d-2
   (telemetry), 3e (validation), and 3d-3 (its own `.checkpoint/{member}.json`) — before advancing.
   Concurrency applies to the dispatch, not to the bookkeeping: a member whose
   `CONTEXT.{member}_output` is never populated is invisible to every later phase that reads it,
   and `3-resume-skip`'s parallel rule needs each member's checkpoint on disk to resume the group.
   **A `gate:` downstream reads `CONTEXT.{member}_output` directly** — skip 3d here and the gate
   sees nothing to parse and fails open on every run. If a listed phase is itself aspect-aware, run
   its aspect fan-out within its slot; the group as a whole is still dispatched concurrently.
5. Then judge each member 3-judge covers, one at a time in member order. A member that loops
   re-runs alone, never the whole group. `security` under `mode: loop` is judged at the gate that
   follows it (3-gate), not here.

Parallel members are bare phase-name strings in `schemas/workflow.schema.json` — they cannot carry
a `loop` or `heal` block; a phase needing either must run outside a parallel group.

**3-gate. Gated phase execution (conditional one-way hand-off).**

For a phase carrying `gate: {after, min_severity}` (e.g. `remediation` receiving `security`'s
Critical/High findings):

1. For each phase name in `gate.after`, read its compact summary from `CONTEXT.{phase}_output` —
   populated at 3d, including for a member of a parallel group (see 3-parallel step 4) — and
   parse the machine-contract line `ISSUES_FOUND: critical=N high=N medium=N low=N`. Sum the counts
   at or above `min_severity` across all listed phases (`high` ⇒ `critical + high`). A phase in
   `after` that never ran (removed by a skip-rule or by `sdlc.local.yaml`) contributes 0.
2. **If a listed phase ran but its summary has no parsable `ISSUES_FOUND` line, treat the gate as
   OPEN** and warn inline: `WARN: gate on {phase} — {after_phase} reported no parsable ISSUES_FOUND
   line; opening the gate`. Failing open costs one dispatch; failing closed silently drops a
   Critical finding on the floor. Be conservative in the direction that cannot lose a vulnerability.
3. **Gate closed** (total == 0, every listed phase parsed cleanly) — do NOT dispatch. Write
   `.checkpoint/{phase}.json` with `status: "skipped"` and zero tokens/cost, per the "Skipped
   phases" bullet in 3d-3 (omit `agent` — `schemas/checkpoint.schema.json` sets
   `additionalProperties: false`, so invent no extra fields). Append the phase to `CONTEXT.phases[]`
   so telemetry counts it, and **MUST PRINT VERBATIM:**
   ```
   ⏭️ Phase {N}/{total}: {phase} → skipped (gate closed — no {min_severity}+ findings)
   ```
   Then advance to the next phase.
4. **Gate open** (total > 0) — dispatch normally per 3a–3e (including 3b-0 and 3e-heal when the
   phase carries a `heal:` block), with one addition to the 3b prompt: inject the detailed report
   path of every `after` phase that reported a qualifying finding, as
   `gate_findings: [docs/plans/{task_slug}/0X-{after_phase}.md, …]`. Print the normal `▶ Phase` banner
   with the suffix ` — gate open ({critical} critical, {high} high)`.

A gated phase is a **one-way hand-off, not a loop**: it never re-runs the phases in `after`. If the
findings must be re-verified after remediation, that is a separate `loop:` phase — say so
explicitly in the recipe rather than assuming this step re-checks anything.

**Under `plan.policy.security.mode: loop`** — the one exception, and an amendment to ADR-0018's
hand-off, not its principle (ADR-0045 §8): a gate whose `after` is exactly `[security]` loops; a
gate that also lists another phase stays a one-way gate (the resolver warns about it). Findings
still reach code only through the developer; what changes is that `security` re-checks the result.
1. Judge the security round per 3-judge (`--phase security`, `--summary` = its `ISSUES_FOUND:`
   line) instead of steps 1–2. `advance` is a closed gate (step 3); `return` is an open gate
   (step 4); `cap` / `stall` / `unread` go to 3-escalate.
2. After the gated phase completes (its 3d–3e and 3d-3, as on any open gate), and after the
   review re-entry below when the recipe has a review loop, re-dispatch `security` **alone**: a plain dispatch with its own `.checkpoint/security.json`, even when it
   first ran inside a parallel group — the other members are not re-run. Print
   `↻ security round {round}/{max_rounds}` from the command's output, and judge it again.
3. Repeat from 1 until `advance` or an escalation. Each `return` re-dispatches the gated phase with
   the latest security report as its `gate_findings`.
Under `gate` (the default) none of this applies and steps 1–4 above stand unchanged.

Because a closed gate writes a `status: "skipped"` checkpoint, resume treats a gated phase exactly
like any other plain phase (`status ∈ {completed, skipped}` ⇒ done) — no change to
`tools/sdlc-lint/lib/resume.mjs` is required, and none should be made.

**3-loop. Loop phase (review / iterate) execution.**

For a phase carrying `loop: {return_to, max_rounds}` (e.g. a review phase that bounces back to development):
1. Run the loop phase normally (3a–3e, including 3b-0 and 3e-heal when the phase carries a
   `heal:` block — each round is a fresh dispatch with its own heal budget). Set `round = 1`.
   Every dispatch of the loop phase carries `loop_round: {round}/{max_rounds}` in its per-call
   context — that line, not `loop_findings` (which only the `return_to` phase receives), is how
   the loop phase knows it is on a later round.
2. Judge the round per 3-judge (`--phase {loop_phase}`, `--summary` = the agent's `FINDINGS:`
   line; when the loop phase is not named `review`, add `--kind review --max-rounds {loop.max_rounds}`
   with that phase's own resolved limit; add `--blocked` when 3d-2b found a MANDATORY skill named in
   its `BLOCKERS`) and act on its `decision`:
   - **`advance`** → loop satisfied; advance to the next phase.
   - **`repeat`** → the round cannot stand (a clean count that skipped a MANDATORY skill, or a first
     unread round): re-dispatch the loop phase itself (no development round, no 3-delta);
     `round += 1`; repeat from step 2.
   - **`cap` / `stall` / `unread`** → 3-escalate.
   - **`return`** → re-dispatch the
     `return_to` phase — running its FULL 3a-3e path exactly as a first-time dispatch would,
     including a fresh 3b-0 pre-dispatch snapshot and 3e-heal if `return_to` carries a `heal:` block
     (every round is a fresh dispatch with its own heal budget — same rule as loop-phase step 1
     above), and writing its own 3d-3 checkpoint — with the loop phase's findings injected into its
     per-call context as a `loop_findings:` block, and every `WONT_FIX:` line it returns kept
     for 3-delta. **This is the shape that matters in practice: in
     every shipped recipe the guarded phase IS the `return_to` target (e.g. `development`), never
     the loop phase itself** (e.g. `review`), so this bullet — not loop-phase step 1 — is what fires
     3e-heal on a review/iterate cycle. Then prepare the delta input (3-delta) and re-run the loop
     phase with it; `round += 1`; print `↻ {loop_phase} round {round}/{max_rounds}`; repeat from
     step 2. The one exception: development's planning gate is NOT re-opened on this re-dispatch
     (see below).

`max_rounds` is the loop's resolved value (`plan.policy` already applied); the command reports it,
so print the one it returns.

If `return_to` is a multi-pass phase with an approval gate (e.g. development's plan→approve→implement), loop re-runs go straight to the implement pass with `loop_findings` applied — the plan was already approved, so do NOT re-open the planning gate each round.

**What `loop_findings` must NOT imply.** It narrows the *scope* of the round — address these
findings, keep the diff minimal, do not re-implement what is already on disk. It does not retire the
role's obligations. A re-dispatch is a fresh agent with a fresh stable prefix: its `skills_block`
still applies in full, and every MANDATORY row in it is due again in this round. Say so in the block
— one line, `The role's MANDATORY skills apply to this round as they do to a first dispatch.` —
because two measured runs (2026-09-06, 2026-09-07) show the omission is not hypothetical: a round
told the implementation was "already on disk" made 5 and then 7 edits to production code and invoked
none of its three mandatory skills. The triggers were rewritten to be per-dispatch at the same time
(`sdlc-lint roster` now rejects a run-scoped one); this line removes the contradiction the loop text
itself was creating.

**Counters, not prose.** No verdict word decides a loop — not "LGTM", not "approved", not a
`REVIEW_STATUS`. The round is decided by its count line against the policy, and 3-judge's command
does the comparison. A round whose count line says Suggestions only is therefore `advance` under
`standard` (blocks at `high`) and `return` under a policy whose `review.min_severity` is `low`: one
rule, read the same way every time. The orchestrator stays platform-agnostic.

**3-judge. Judge a round against the policy (ADR-0045).** Right after a judged dispatch's 3d
bookkeeping, ONE command:

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" loop {task_slug} --phase {phase} --summary "<count lines>"
```

`--summary` carries the agent's count lines copied verbatim from its compact summary and nothing
else: `FINDINGS:` for review, `TESTS:` and `AC:` (on one line is fine) for `test` and `qa`,
`ISSUES_FOUND:` for security. Never paraphrase a line and never supply a missing one — the command
reports a round without its line as `unread`, which is the honest answer. An **aspect-aware** phase
(one agent per aspect, 3a) is judged ONCE, after its whole fan-out: pass every aspect's count lines
in the one `--summary`, one aspect per line, plus `--aspects {N}` with the number of aspects that ran;
the command sums them, and reads the round as `unread` unless exactly N well-formed lines arrive for
each key — a garbled or missing aspect line never sums into a clean round. Judging per aspect would
spend a round per aspect, compare one aspect against another, and loop back before the remaining
aspects ran.

| Phase | Judged | A `return` re-dispatches |
|---|---|---|
| the loop phase of 3-loop | every round | its `return_to`, then the loop phase |
| `test` | every dispatch | development's implement pass, then `test` |
| `qa` | every dispatch | development's implement pass, then `qa` |
| `security` | every dispatch, only under `security.mode: loop` (3-gate) | the gated phase, then `security` |

The command reads the thresholds from `.checkpoint/_run.json`'s `policy_values` and the round
history from `.checkpoint/_loops.json`; it numbers the round, applies the stall rule, reads
`SDLC_NONINTERACTIVE` itself and records the round for telemetry. Print its output line verbatim.
The round number, the threshold sums and the stall are its values, not yours (`MACHINE-VALUES.md`):
never compute or override one. A `test` or `qa` `return` re-dispatches development exactly as a
3-loop return does (implement pass, no planning gate, fresh 3b-0 and 3e-heal), with a
`loop_findings:` block naming the phase's report and its failing tests and uncovered criteria; the
phase then runs again and is judged again. If the command itself fails, print its error and
escalate as `unread` with `ask` (`abort` headless).

**Review re-entry — no code reaches the PR unreviewed.** Development rounds started by a `test` or
`qa` `return`, and by the gated phase of a `security.mode: loop`, write code after the review loop
closed. When the recipe has a review loop phase, review that delta before the phase re-runs. Every
`loop` call of a pass, `--answer` included, carries `{review_flags}`: empty when the loop phase is
named `review`, otherwise `{review_flags}` is `--kind review --max-rounds {loop.max_rounds}` with that
phase's own resolved limit, exactly as in 3-loop step 2 (plus `--blocked` when 3d-2b calls for it):
1. `node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" delta {task_slug} --phase {review_phase} --from {phase} --report "docs/plans/{task_slug}/0X-{review_phase}.md"`
   — `{phase}` is the one whose `return` started the development round (`test`, `qa` or
   `security`). It opens a review pass and prints its `pass` label, `previous_findings` and
   `fix_diff` (the diff since that `return`).
2. Dispatch the review loop phase with them, exactly as a 3-delta round (plus any `wont_fix:`
   lines), and judge it with `--phase {review_phase} --pass {pass} {review_flags}`. A pass counts its own rounds,
   but passes share the review budget: a pass may use what the main loop and earlier passes left of
   the review limit, and always at least one round, so new code is reviewed even when the budget is
   spent. The command applies this; print the `max_rounds` it returns.
3. Run it as 3-loop step 2 does: a `return` goes to development, then
   `delta … --phase {review_phase} --pass {pass}` (no `--from`) and the next review round of the
   same pass; `cap` / `stall` / `unread` go to 3-escalate; `advance` ends the pass.
4. Then re-run the phase that started it (`test`, `qa`, or `security` per 3-gate) and judge it.
This is policy-driven: under `standard` a `test` or `qa` round never returns and `security` is a
one-way gate, so no re-entry ever starts and the run is unchanged.

Decisions:
- **`advance`** — move on. Under `standard` every `test` and `qa` round advances: the policy sets
  no `test.require` and `qa.on_findings` is `record`, so the round is only recorded.
- **`return`** — loop back per the table.
- **`repeat`** — redo the round: re-dispatch the same phase (alone, never its parallel group) and
  judge it again, with no development round in between. It comes from a clean review round passed
  `--blocked`, or from a first unread round of any judged phase — one redo recovers a summary that
  dropped its count line; a second unread round in a row escalates as `unread`.
- **`ask`** — only from `qa` under `qa.on_findings: ask` → 3-qa-ask.
- **`cap`, `stall`, `unread`** → 3-escalate.

**3-escalate. A loop that cannot go on by itself.** The command's `action` is `global.on_cap` as it
applies to this run — a headless run has no one to ask, so `ask` arrives as `abort`:
- **`continue`** — advance with the findings still open. Print `⚠️ {phase} {decision} at round
  {round}/{max_rounds} — {reason} — continuing (on_cap: continue)`, quoting the command's `reason`
  (never a bare count: a capped review with a skipped MANDATORY skill reports 0 blocking and is
  unverified, not clean), and record that line under `blockers` in the phase's `phases[]` entry
  (3d-2b), so the PR and the report carry it.
- **`abort`** — stop the run before the next dispatch. Print `⛔ {phase} {decision} at round
  {round}/{max_rounds} — {reason}. Run aborted (on_cap: abort).` with the report path holding the
  open findings, set `aborted_at_phase` to the phase that would have run next, and go to Step 5 —
  the same honest partial-telemetry path as a cost abort.
- **`ask`** — `AskUserQuestion` with the reason and two options: **Continue** (the findings stay
  open) and **Abort the run**. Record the answer with
  `node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" loop {task_slug} --phase {phase} --answer continue|abort`
  (add `--pass {pass} {review_flags}` inside a review re-entry), then act as the matching bullet above. **Exception — `qa` under `qa.on_findings: ask`:** a capped
  or stalled QA round keeps 3-qa-ask's non-fix choices, because an acceptance criterion that cannot
  be met may be the one that is wrong. Offer **Update the acceptance criterion**, **Accept as a
  known issue**, **Continue** and **Abort the run**, and record the answer with
  `--answer update-ac|accept|continue|abort` (a `--note` as in 3-qa-ask for the first two).

This replaces the old pause at `max_rounds` and the non-blocking continue after an agent's
3-attempt cap: both are now a policy decision, made the same way for every judged phase.

**3-qa-ask. QA found something and the policy says ask.** The decision is `ask` and `action` is
`ask` (headless it is `abort`: go to 3-escalate). Ask with `AskUserQuestion`, naming the failing
tests and uncovered criteria from the QA report, and three options:
1. **Fix it** — `--answer fix`; development's implement pass gets the QA report as
   `loop_findings:`; when the recipe has a review loop, review that code first (3-judge's review
   re-entry, opened with `delta … --from qa`); then `qa` runs and is judged again (bounded by
   `test.max_rounds`). The other choices, here and in 3-escalate's QA exception, write no code.
2. **Update the acceptance criterion** — the criterion was wrong, and changing it is an accepted
   mutation. Ask for the new wording, record `--answer update-ac --note '<AC id>: <new wording>'`,
   and advance.
3. **Accept as a known issue** — `--answer accept --note '<the finding, one line>'`, and advance.
   The PR lists it.

A `--note` carries the user's words, so wrap it in single quotes and write any apostrophe inside
it as `’`: in double quotes a `$` or a backtick from the user would run as shell.

**3-delta. Delta review from round 2.** Before every re-dispatch of a review loop phase (round 2
onward), ONE command:

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" delta {task_slug} --phase {loop_phase} --report "docs/plans/{task_slug}/0X-{loop_phase}.md"
```

It copies the previous round's report and writes the diff of the fix since the tree that round
reviewed (taken by 3-judge when it decided `return`). Pass its non-null `previous_findings` and
`fix_diff` paths into the loop phase's per-call context, plus a `wont_fix:` block holding every
`WONT_FIX: <finding> — <reason>` line the development round returned, verbatim. The reviewer
withdraws a finding it accepts as won't-fix (it then counts as closed and is listed for the PR) or
raises it again. A null path means the piece is unavailable (no git, no earlier report): omit that
key and the reviewer falls back to a full review.

For each phase:

**3-resume-skip (resume mode only).** Before 3a, if `CONTEXT.resumed` is set, decide whether this
resolved phase is already complete and can be skipped. The rules MUST match `tools/sdlc-lint/lib/resume.mjs`
(the tested source of truth) exactly:

- **Plain aspect-agnostic** — done if `.checkpoint/{phase}.json` status ∈ {completed, skipped}.
- **Plain aspect-aware** — done if EVERY dispatched aspect has `.checkpoint/{phase}-{aspect}.json`
  status ∈ {completed, skipped}. If only some aspects are done, do NOT skip the phase; run only the
  aspects that are NOT done (checkpoint missing, unparseable, or status ∉ {completed, skipped}) — in
  canonical order — skipping the done aspects.
- **Development two-pass** — if `.checkpoint/{phase}[-{aspect}].json` status ∈ {completed, skipped}
  → skip the aspect. Else if `.checkpoint/{phase}-plan[-{aspect}].json` is `approved` → skip the
  planning pass + gate, go straight to the implement pass (the plan is on disk, approved).
- **Loop phase** — skip ONLY if `.checkpoint/{phase}.json` status ∈ {completed, skipped} (verdict was approved).
  Otherwise re-run the loop as a unit from round 1. (Its `return_to` phase is re-dispatched by the
  loop as normal, even if that phase has a completed checkpoint — consistent with "a phase returned
  via changes is not complete".)
- **Parallel group** (`{parallel:[a,b,…]}`) — the group is done iff EVERY member is done by that
  member's own rule above (a plain member: `.checkpoint/{member}.json` status ∈ {completed, skipped};
  an aspect-aware member: every aspect done). If only some members are done, do NOT skip the group;
  re-dispatch only the not-done members (the done members' checkpoints are reused), then continue.

When a unit is skipped: load its checkpoint into `CONTEXT.phases[]` (set that element's
`origin: "resumed"`), add its `cost_usd` to `CONTEXT.running_cost_usd`, and **MUST PRINT VERBATIM:**
```
⏩ Phase {N}/{total}: {phase_name}{ — aspect} → skipped (resumed from checkpoint)
```
Freshly-dispatched units (this run) get `origin: "fresh"`. If ALL resolved phases are already done,
print `Resume: nothing left to run — re-verifying.` and go straight to Step 4 (post-checks) then
Step 5 (re-assemble telemetry).

<!-- DRIFT GUARD: these skip rules are mirrored in tools/sdlc-lint/lib/resume.mjs and its
     fixtures/resume-* . When you change resume skip-semantics here, update resume.mjs + the
     fixtures + resume.test.mjs in the SAME change, or CI (sdlc-lint all) will diverge from runtime. -->

**3a. Look up agent(s):**

- If `agents_per_phase[phase]` is a string: aspect-agnostic phase. Use that single agent.
- If `agents_per_phase[phase]` is a map (`{aspect: agent_name}`): aspect-aware phase. Collect all `(aspect, agent_name)` pairs that have a non-empty agent. Iterate in canonical order.

If for an aspect-aware phase NO aspect has an agent (all empty/missing), skip the phase with a note in telemetry.

**3a-pre. MUST PRINT VERBATIM** at the start of an aspect-aware phase (before fan-out):

```
▶ Phase {N}/{total}: {phase_name} — fan-out across {count} aspects
```

**3b. For each agent invocation** (one call for aspect-agnostic phase; iterate aspects in canonical order for aspect-aware phase):

**3b-1. Build the prompt — cache-friendly two-section layout.**

The prompt MUST be assembled in this exact order so the stable prefix (everything down to `=== PER-CALL CONTEXT ===`) is identical across runs and qualifies for prompt caching. All dynamic values (task_slug, aspect, language, flags, overrides) live in the trailer block.

```
=== STABLE PREFIX ===

{base_prompt_for_phase}

{phase_prompts_injection[phase] from active profiles, concatenated}

{role_expertise_block — the "Stack expertise for <role> (<stack>):" block, EFFECTIVE_PROFILE.prompt_blocks[agent].expertise pasted VERBATIM; OMITTED ENTIRELY when null — see 3b-1a}

{sdlc_lessons_block — see 3b-1b; OMITTED ENTIRELY when .sdlc/sdlc-lessons.md is absent or empty}

Convention skills to consider invoking: {convention_skills (sorted, deterministic)}

{skills_block — EFFECTIVE_PROFILE.prompt_blocks[agent].skills pasted VERBATIM; for the development phase's Pass 1 only (3b-special) use .skills_planning instead; OMITTED ENTIRELY when null — see 3b-1a}

Output language contract:
- code, identifiers, branch names, commit messages, PR titles: always English
- narrative artifacts (markdown reports, summaries): match the per-call narrative_language value below

Compact handoff contract: return ONLY a COMPACT summary (≤2-3K tokens). The full deliverable goes to a per-call file path supplied below. Do NOT inline a previous phase's full output into your reasoning; read prior outputs from the file system as needed.
The file at detailed_output_path is a pipeline handoff artifact read by later phases, not an optional report file. Writing it is mandatory and overrides any generic "do not write report/summary .md files" guidance; a phase that returns without writing it has not finished.

Read discipline: your entire prompt prefix is re-read and billed on every turn, so
what you pull into context costs on every subsequent turn, not once.
- Locate before you load: Grep/Glob to find the region, then Read with offset/limit.
  Do not read a large file whole to find one symbol.
- A file quoted or summarised in your prompt may be stale — open it yourself with
  Read. You then have the lines you read: do not read those same lines again unless
  you or another agent may have written them since. A different region of the same
  file is a new read, not a repeat — read it.
- After an Edit/Write, trust the tool result. Do not read the file back to confirm
  the edit landed.
- Keep verification output terse: targeted commands, tail the log. Never dump a full
  build/test log into context.

When a per-call command override specifies a runner (e.g. gradle_runner: ./gradlew), use it INSTEAD of any plugin-defaulted prefix. The local override is the source of truth for execution environment.

=== PER-CALL CONTEXT ===

task_slug: {task_slug}
aspect: {aspect or "none"}
narrative_language: {CONTEXT.narrative_language}
detailed_output_path: docs/plans/{task_slug}/0X-{phase}{-aspect_suffix}.md
inputs_available:
  - docs/plans/{task_slug}/_brief.md
  - {list of prior phase output files, including earlier-aspect outputs
    from the SAME phase (e.g. 02-development-database.md before running
    development-backend)}
phase_command_overrides:
  {phase_command_overrides[phase] as a key:value list, or "none"}
availability_flags:
  {csv of CONTEXT.{plugin}_unavailable=true flags, or "all dependencies available"}
{IF loop phase (3-loop):}
loop_round: {round}/{max_rounds}
{IF 3-delta returned them (review round 2+):}
previous_findings: {path}
fix_diff: {path}
wont_fix: |
  {each WONT_FIX line from the development round, verbatim — omit the key when none}
{IF documentation phase AND docs/plans/{task_slug}/.checkpoint/_loops.json exists:}
loop_record: docs/plans/{task_slug}/.checkpoint/_loops.json
{IF aspect-aware:}
aspect_constraint: |
  Your scope is limited to '{aspect}'. Do NOT touch other aspects' files
  (other aspect-agents will run before/after you and handle those).
{IF CONTEXT.worktree_guard (Step 2 item 2a):}
handoff_write_workaround: |
  docs/plans and .obsidian-vault resolve into another checkout, so the harness refuses
  Write/Edit under both, git inside the vault repo, and compound Bash commands.
  - Write every handoff or artifact file with a Bash heredoc:
    cat > docs/plans/{task_slug}/0N-x.md <<'EOF'
  - No Bash tool? Append the full deliverable to your return, after the compact
    summary, under a line reading `=== DELIVERABLE ===`; the orchestrator writes it.
  - Keep each Bash command simple: one command, no && or ; chains.
  - Before returning, check your scratchpad for deliverables that landed there and
    move them to their docs/plans path.
  - Do not commit in the vault repo. State in your summary that the vault commit (and
    any vault pin bump) must be done from the main checkout.
{IF CONTEXT.docs_repo.managed (Step 2 item 2b):}
docs_repo_rules: |
  {CONTEXT.docs_repo.rules, with <slug> replaced by task_slug}
{IF documentation phase AND CONTEXT.docs_repo.managed:}
docs_repo_branch: <branch>
docs_repo_runs: {CONTEXT.docs_repo.runs, comma-separated}
```

<!-- DRIFT GUARD: the "Read discipline:" paragraph above is asserted by
     tools/sdlc-lint/lib/read-discipline.mjs (verb: read-discipline, part of `all`).
     It must stay INSIDE the stable prefix — moving it below === PER-CALL CONTEXT ===
     breaks prompt-cache stability and fails the lint. Reword freely; do not relocate
     or delete. Track E2. -->

<!-- DRIFT GUARD: the `role_expertise_block` placeholder above must keep the literal words
     "Stack expertise for" INSIDE the stable prefix — tools/sdlc-lint/lib/roster.mjs (verb: roster,
     part of `all`) asserts it. That is the header plugins/sdlc/tools/resolve/profile.mjs
     renderRoleExpertiseBlock emits; an orchestrator that stops pasting it silently strips every
     core agent of its platform expertise (ADR-0021). -->

The two `===` delimiters are part of the prompt — agents are instructed (via their `.md` body) to read CONTEXT keys from this trailer.

**3b-1a. Paste the two pre-rendered blocks** (`role_expertise_block` and `skills_block`, ADR-0021).

Both blocks are **rendered by the resolve command**, not by you, and reach you as Step 0-blocks
says: `cli.mjs block` per agent when `plan_file` is set (one section per placeholder), the plan
itself when it is `null`. `EFFECTIVE_PROFILE.prompt_blocks` carries one entry per agent
the core manifest binds (phase agents and on-demand agents alike):

```
prompt_blocks[agent] = { expertise: <string | null>, skills: <string | null>, skills_planning: <string | null> }
```

- `expertise` — the `Stack expertise for <role> (<stack>):` block: the active foundation's (and
  frameworks') `role_expertise.<role>.invariants`, then the rule files as ABSOLUTE paths the agent
  may `Read`. Rendered by `profile.mjs renderRoleExpertiseBlock`.
- `skills` — the `Skills for this role (…)` list: `role_expertise.<role>.skills` merged with the
  project's `sdlc.local.yaml` `extensions.skills` rows that target this agent (`agents` contains its
  name, or is `"all"`), **deduped by skill id with the strictest policy winning, mandatory first,
  alphabetical within each group**. Rendered by `profile.mjs renderSkillsBlock`.
- `skills_planning` — the SAME rows, in the same order, framed as the obligations of the pass that
  follows rather than of this one. Use it **only** for the development phase's Pass 1
  (`development_plan`, 3b-special); every other dispatch gets `skills`. A planning pass writes a
  plan and no code, so every mandate's trigger ("before your first Write/Edit…", "before writing or
  changing any Compose UI…", "before every hand-off back to review") is false there by
  construction — pasting live mandates into it asks for something that cannot be done and teaches
  the agent that a MANDATORY row is sometimes inert.

Paste each string **verbatim** at its placeholder in 3b-1. When a value is `null`, omit the
placeholder entirely — no blank header — so the stable prefix stays byte-identical for agents the
stack says nothing about. Never edit, reorder or re-derive either block: the dedupe and ordering
rules live in `profile.mjs` and its tests, and a hand-rendered copy is the drift this step removes.

Both blocks live in the **stable prefix** (not the per-call trailer): for a given (phase, aspect)
the agent is deterministic, so its blocks are identical across runs. They are invalidated only by
legitimate, infrequent changes — editing a manifest's `role_expertise`, editing `sdlc.local.yaml`,
or installing/uninstalling a referenced skill's plugin. Do NOT splice any per-call value
(task_slug, timestamps) into either block.

Note: this covers the **pipeline phase agents** the orchestrator dispatches. ON-DEMAND agents that
run outside the orchestrator (debugger / devops / cicd / aar-analyst / project-researcher) obtain the SAME two blocks by
running one command themselves — `node {SDLC_PLUGIN_ROOT}/tools/resolve/cli.mjs expertise --role <name>` —
as their `.md` body instructs. There is no self-read of `rules/skills.md` or `sdlc.local.yaml` any more.

```sdlc-contract
id: 3b-1a-expertise-block
requires: agent_prompt
pattern: Stack expertise for
cardinality: every-dispatch
dispatch_scope: telemetry.expertise_block_agents
since: 2026-09-07
```

```sdlc-contract
id: 3b-1a-mandatory-skill
requires: agent_skill
pattern: MANDATORY — invoke `([^`]+)`
cardinality: every-mandate
dispatch_scope: telemetry.expertise_block_agents
since: 2026-09-07
```

```sdlc-contract
id: 3b-1a-skill-scope
requires: agent_skill_scope
cardinality: every-skill-call
dispatch_scope: telemetry.expertise_block_agents
since: 2026-09-29
```

> **`3b-1a-skill-scope` is the inverse question (ADR-0037): did a role use a catalog skill the
> matrix never gave it?** There is no per-subagent skill ACL, so a security-analyst CAN load a UI
> skill; the skills block only tells it not to. Step 5b's seal judges every catalog `Skill` call
> in each dispatch's own transcript against the static matrix and writes `skill_scope` +
> `skill_scope_audit` into telemetry — you copy nothing for it. This contract re-scores the same
> calls as `in-scope / catalog calls`. Nothing is blocked: an off-role call is a finding for
> `/sdlc:aar`, whose remedy is a tighter `when` or a re-triaged row, never a refusal mid-run.

> **Delivering the block is half the contract; the other half is whether it was acted on.**
> `3b-1a-expertise-block` asks whether each dispatch RECEIVED its block.
> `3b-1a-mandatory-skill` asks whether the subagent then invoked what that block MANDATED of it —
> pairing every `MANDATORY — invoke` row in a dispatch's prompt against the `Skill` calls in that
> dispatch's own transcript, joined by tool_use id.
>
> It counts mandates, not dispatches, because that is the number that decides anything: "9 of 12
> mandates met" tells you how much is being lost, where "3 of 4 dispatches complied" hides whether
> a dispatch missed one skill or all three. A dispatch whose transcript cannot be resolved is
> counted neither way.
>
> Three runs were audited by hand before this existed, one dispatch at a time — which is how a
> review-loop round that made seven edits to production code while invoking none of its three
> mandated skills went unnoticed by every gate in the suite.
>
> **What a `partial` here does and does not prove.** The contract counts every `MANDATORY — invoke`
> row in a dispatch's prompt as owed. A row's `when` clause is natural-language and the auditor
> does not evaluate it, so a mandate whose trigger never fired is counted exactly like one that
> fired and was ignored. `matched/expected` is therefore an **upper bound on obligation**: a
> `partial` marks a run for adjudication, it does not by itself establish non-compliance. Read it
> by opening the named dispatches, not by reading the ratio.
>
> Run 4 (`child-profile-screen`) is the worked example. It scored 16/23 — and all seven gaps were
> triggers that could not fire: a planning pass that writes no code (3), a review-loop round that
> changed a view-model but no Compose UI (1), and a remediation pass that edited two XML files (3).
> Its rate on applicable mandates was 16/16. The first of those three is now fixed upstream, where
> such a fix belongs: 3b-special Pass 1 receives `skills_planning`, which owes nothing by this
> pattern, so the denominator stops counting a dispatch that cannot implement.
>
> The contract is also blind to ORDER. A `when` of "before your first Write/Edit" is met, as far as
> this measurement goes, by a skill invoked after the last one — which run 4's review-loop round
> did (two edits at 13:26:24/29, `test-driven-development` at 13:26:35). Presence is what is
> gated here; sequence is not yet gated anywhere.

> **Why this step is gated.** ADR-0021 moved platform expertise out of the agent bodies, where it
> was structurally guaranteed — an agent's body *is* its system prompt, present on every turn — and
> into a block this step pastes. That trade buys a platform-neutral roster and costs a guarantee:
> the expertise now arrives only if this step runs. The first real run measured the difference. Of
> the ten dispatches that went to agents the resolver had rendered a block for, **nine received it**;
> the `documentation` phase did not, and the run completed green with nobody the wiser. The block it
> lost carried the commit/PR conventions and a mandatory skill.
>
> The denominator is the whole difficulty, and it is why this contract needed a new cardinality
> rather than reusing `once-per-phase`. A review loop dispatches `development` three times, so
> counting matches against the phase count reads 9 ≥ 7 and passes. `every-dispatch` scopes instead
> to `telemetry.expertise_block_agents` — the agents **this run dispatches** that the resolver
> rendered a block for — so nine of ten is nine of ten. A vanilla stack renders no blocks, declares
> none, and is scored `n/a` rather than passed.
>
> The scope is narrower than "every agent holding a block", deliberately. `prompt_blocks` also
> covers the on-demand roster (debugger, devops, cicd, aar-analyst, project-researcher) so `expertise --role` can serve
> them, but this step pastes nothing for those — they fetch their own. Counting them would make a
> `/sdlc:aar` in the same session an expected dispatch that can never match, and report a compliant
> run as short. The audit is bounded by the run's own `started_at`/`completed_at` for the same
> reason: one session can host two runs.

**3b-1b. Build the `sdlc_lessons_block`** (AAR lessons injection).

Once at session start, read `.sdlc/sdlc-lessons.md` if it exists.

- If it is present and non-empty, the block is:

  ```
  Lessons learned (from prior AAR cycles, project-curated):
  {verbatim contents of .sdlc/sdlc-lessons.md}
  ```

- If the file is **absent or empty (whitespace-only)**, the block is the empty
  string and is OMITTED entirely (no header), so the stable prefix stays
  byte-identical for projects with no lessons.

This block lives in the **stable prefix** (not the per-call trailer): it is read
once and is identical across every phase of the run, so it qualifies for prompt
caching. It is invalidated only by an edit to `.sdlc/sdlc-lessons.md` (i.e. a
`/sdlc:aar` apply), which is acceptable. Hold the read result in
`CONTEXT.sdlc_lessons_block` and reuse it for every phase — do NOT re-read per
phase.

**3b-2. MUST PRINT VERBATIM** before spawning each agent:

```
▶ Phase {N}/{total}: {phase_name}{IF aspect-aware: " — " + aspect} → {agent_name} ({model_tier})
```

Examples:
- Aspect-agnostic: `▶ Phase 1/6: business_analysis → business-analyst (opus)`
- Aspect-aware: `▶ Phase 2/6: development — android → developer (sonnet)`
- Flat core phase on any stack: `▶ Phase 3/7: review → reviewer (sonnet)`

This is a contract with the user. Do not skip.

**3b-3. Resolve model (project override → frontmatter)** — before spawning, resolve `{model_tier}` by precedence (first hit wins): `CONTEXT.model_overrides.agents[<bare>]` where `<bare>` is the agent name after the last `:` (e.g. `sdlc:developer` → `developer`) → `CONTEXT.model_overrides.default` → the `model:` YAML field from the agent's `.md` file (`plugins/**/agents/{agent_name}.md`; once a stack profile carries no agents of its own, that is always `{SDLC_PLUGIN_ROOT}/agents/`) → `sonnet`. Agent names are never translated: the key in `model.local.json`, the name dispatched and the file on disk are one string (ADR-0021), and a key matching no agent is reported by the resolve command rather than remapped. An override value that is not a valid tier (`opus|sonnet|haiku|fable`) is skipped with an inline warning and resolution falls through to the next source. The `enforce-agent-model.sh` hook applies this SAME override, so the resolved tier is not reverted at dispatch. This resolved tier (the SHORT name: `opus` / `sonnet` / `haiku` / `fable`) is what you print in 3b-2 AND pass verbatim to `Agent()` in 3c. The `Agent` tool's `model` parameter accepts the short tier ONLY — passing a full model ID raises `InputValidationError`. The tier→model-ID mapping is resolved from the model registry (`{SDLC_PLUGIN_ROOT}/config/models/{host}.yaml`, 3d-0) and is used ONLY for telemetry/cost accounting in 3d-1, never for dispatch. If the file is missing or the field is absent, warn inline and fall back to `sonnet`.

**3b-special. Development phase two-pass execution**

The development phase runs in TWO passes with a user approval gate between them. This applies to every agent invocation within the development phase (each aspect in an aspect-aware fan-out runs its own two-pass cycle).

**Pass 1 — Planning:**

1. Use base prompt `development_plan` (instead of `development`).
2. Paste `EFFECTIVE_PROFILE.prompt_blocks[agent].skills_planning` at the `skills_block` placeholder
   — **not** `.skills`. This pass writes a plan, not code, so none of the mandates' triggers can
   fire in it; the planning framing asks the plan to name them and the point each applies. Pass 2
   and every other dispatch use `.skills`. (Run 4, `child-profile-screen`: the planning dispatch
   received three live mandates it could not meet, correctly invoked none, and was scored 0/3 —
   three of the seven apparent misses in a run whose rate on applicable mandates was 16/16.)
3. Spawn the agent. It reads the BA spec + codebase and writes an implementation plan to `docs/plans/{task_slug}/02-development-plan{-aspect_suffix}.md`.
4. Agent returns a plan summary.

**Approval gate:**

1. Print the plan summary to the user.
2. 🚨 **MUST PRINT VERBATIM:**
   ```
   📋 Implementation plan ready for {phase_name}{IF aspect-aware: " — " + aspect}.
      Review: docs/plans/{task_slug}/02-development-plan{-aspect_suffix}.md
   ```
3. **If `HEADLESS == false`** (Step 0a-1): ask the user **approve** / **request changes** / **abort**.
   - If **approve**: proceed to Pass 2.
   - If **request changes**: re-dispatch Pass 1 with user feedback appended to the prompt. Repeat until approved or aborted. Re-dispatch means a fresh `Agent` that reads the rejected plan file, never a `SendMessage` resume of the planner: a rejected plan voids the context it would replay (3c-crash).
   - If **abort**: mark this aspect (or entire development phase if aspect-agnostic) as skipped in telemetry. Continue to the next phase.
4. **If `HEADLESS == true`** (Step 0a-1): there is no interactive user to answer step 3's prompt, so
   this gate MUST NOT silently wait for one. (Observed defect this closes: a headless `claude -p` run
   with no stdin can print the block above and stop having completed zero phases, while some
   harnesses still report the run as a clean, successful exit — after real spend on the phases that
   DID run.) Resolve deterministically as a **full-run abort** — never a silent wait, and never a
   successful no-op:
   - Record the blocker `"{phase_name} planning gate reached under HEADLESS — no interactive approver
     to answer approve/request-changes/abort; stopping"` in telemetry.
   - Set `CONTEXT.aborted_at_phase = {phase_name}{ + " — " + aspect if aspect-aware}`.
   - Stop dispatching further phases — do NOT proceed to Pass 2, and do NOT continue to the next
     phase the way the interactive **abort** bullet above does. A headless stop here halts the WHOLE
     run, mirroring Step 3d-cap's own headless-abort rule (a cap breach with no user present also
     resolves to a full abort, never a silent partial continuation nobody consented to).
   - Proceed directly to Step 5 and emit the ⛔ ABORTED banner with partial telemetry —
     `aborted_at_phase` set and the blocker recorded. A headless run that reaches this gate must
     never present as a clean, complete run.

   **CI note — `_telemetry.json` is the contract; nothing printed is.** Gate on:
   ```
   jq -e '.aborted_at_phase != null' docs/plans/{task_slug}/_telemetry.json
   ```
   Not on `$?` (per 0a-1, this orchestrator cannot set the host process's exit status — verified:
   a run that correctly aborted here still exited 0), and **not on any expected line of output.**
   Earlier revisions of this rule required a verbatim `ERROR: …` marker line on stdout. It was
   removed after three consecutive real headless runs aborted correctly — right blocker, right
   `aborted_at_phase`, no phases dispatched — while the marker never appeared once, across three
   different phrasings including this document's own 🚨 MUST PRINT VERBATIM idiom. The orchestrator
   reliably announces the halt in its own words and reliably writes the telemetry; it does not
   reliably reproduce a fixed string here, so no contract may depend on one. State-on-disk, not
   prose, is what CI can trust.

   Silent auto-approval was considered and rejected: letting an unattended run wave a generated
   implementation plan through with no human review is a bigger hazard than a loud, deterministic
   stop the user can inspect on disk and resume past with `--resume` once satisfied. `--dry-run` is
   unaffected by this rule — Step 1d-4 exits before Step 3 ever runs, so this gate is never reached
   under `--dry-run` regardless of `HEADLESS`.

**Pass 2 — Implementation:**

1. Use base prompt `development_implement` (instead of `development`).
2. Spawn the agent. It reads the approved plan and implements the code.
3. Agent writes the implementation report to `docs/plans/{task_slug}/02-development{-aspect_suffix}.md`.
4. Standard validation (3e) applies: output must list files changed.

For aspect-aware fan-out, the canonical order remains: `database → backend → frontend → testing`. Each aspect completes both passes before the next aspect begins (the plan for backend may depend on what database-aspect implemented).

**3b-0. Capture the pre-dispatch working-tree snapshot (Track G1).**

Runs ONLY when the resolved recipe phase carries a `heal: {max_attempts: N}` block. Without one,
skip entirely — no commands, no `CONTEXT` write — so an unguarded phase's dispatch stays
byte-identical to today.

Immediately before spawning the agent in 3c, record into `CONTEXT.pre_phase_files` the union of
`git diff --name-only HEAD` and `git ls-files --others --exclude-standard`. This is the working-tree
state at the instant BEFORE this phase's own edits, and is what 3e-heal step 1 diffs against to
derive `heal_touched_files` — without it the pre-existing-breakage guard in 3e-heal step 5 has
nothing to compare to.

**On a resumed or restarted run, this raw diff over-captures.** `CONTEXT` is an in-memory
orchestrator variable — it does not survive a process restart. If the run was interrupted before
this SAME phase reached its own 3d-3 checkpoint write (or before `--resume` re-enters it), that dead
attempt's edits are STILL sitting uncommitted in the tree, and a naive `git diff --name-only HEAD`
at this fresh 3b-0 call folds them into `pre_phase_files` as if they were someone else's prior work
— they then get wrongly subtracted out of `heal_touched_files` and a real break in one of those files
reads as pre-existing. Apply this rule once, here, for every phase (looped or not, aspect-aware or
not — do not special-case it per aspect): before recording the union above, exclude any file that is
attributable to a unit ALREADY in `CONTEXT.completed_units` (the resume set built at Step 2 item 4,
or the equivalent set of units whose checkpoint this run itself already wrote) — cross-reference each
completed unit's own output file under `docs/plans/{task_slug}/` (for `development`, the files-changed
list its 3e validation already requires it to report). Any currently-dirty file that cannot be
attributed to an already-completed unit this way is NOT foreign to the phase about to be dispatched —
it is this same phase's own carryover from an earlier, superseded attempt, and must be left OUT of
`pre_phase_files` so it stays eligible for `heal_touched_files`.

- **Aspect-aware phase:** capture ONCE, before the FIRST aspect's dispatch — not per-aspect. Heal
  itself runs once after the whole fan-out (3e-heal step 6), so the snapshot must predate ALL of
  this phase's aspects, not just the last one.
- **Looped phase:** re-capture on EVERY dispatch of the phase — each loop round is a fresh dispatch
  with its own heal budget (see the closing note of 3e-heal), so it needs its own pre-dispatch
  snapshot.

**3c. Spawn the agent** via the `Agent` tool with `subagent_type` and the short tier resolved in 3b-3:

```
Agent({
  subagent_type: "{agent_from_profile}",
  model: "{model_tier_resolved_in_3b-3}",   // SHORT tier: opus|sonnet|haiku|fable — NOT a full model ID
  description: "Phase {N}/{total}: {phase_name}",
  prompt: <the prompt built in 3b>
})
```

**3c-crash. Recovering a subagent that died on a mid-response server error.**

This is platform-neutral and applies to every dispatched agent, in every recipe:

1. **Resume FIRST.** `SendMessage` to the SAME `agentId` to continue where it stopped — its
   in-agent context is intact, so it finishes with a handful of tool calls instead of re-reading
   the whole task.
2. **Fall back to a fresh `Agent` only if the resume fails.** A fresh agent must re-`Read`
   everything the crashed one had loaded, roughly doubling the phase's tokens.
3. **Record the mechanism** so telemetry stays honest — set the phase's `recovery` field to
   `sendmessage-resume` or `fresh-restart` (Step 5 / `schemas/checkpoint.schema.json`). Do NOT
   label a fresh-restart as a same-session resume.

**Rework re-entry is not a crash resume.** The rule above is for a crash: the agent's context is
still valid and it needs only a few turns to finish, so resuming it is cheaper than a fresh agent
rebuilding that context, however large. Sending an agent that already RETURNED back to work on
feedback (a revised plan, reviewer findings, a follow-up) is different: every turn re-reads its
whole carried prefix as cached input, and part of that prefix is now stale. Re-enter a returned agent
via `SendMessage` only when ALL of these hold:

- it is the 1st or 2nd re-entry of that agent;
- its carried prefix is under ~100k tokens;
- no human approval gate intervened since it last ran — a rejected or revised plan included.

Otherwise dispatch a fresh `Agent` that reads the plan and the phase report on disk
(`docs/plans/{task_slug}/0X-*.md`); name those files in the prompt. A rejected-plan re-entry that
carried a ~127k-token prefix cost ~3M avoidable cached-read tokens.

Honest caveat: a resume replays context, so the concrete saving is the redundant re-reads it
avoids, not a dramatic token cut — but it also preserves correctness, since a fresh agent can
diverge from the crashed one's partial work.

**3d. Save the COMPACT summary** returned by the agent to `CONTEXT.{phase}_output`. Verify the agent also wrote the detailed file to `docs/plans/{task_slug}/0X-{phase}.md` (use `Glob` to check). If the file is missing, ask the agent again to write it before proceeding.

**3d-0. Load the model registry** (once per run) — read the tag→model-ID map from the single source of truth. There is one registry per dispatcher; `{host}` is `plan.roots.host` from Step 0 (`claude` unless the package declares otherwise):

```
MODELS = parse(Read("{SDLC_PLUGIN_ROOT}/config/models/{host}.yaml"))   # { provider, pipeline_tiers?: [...], models: [ { tag, model_id, pricing: { input, cached_input, output } }, ... ] }
```

Resolve a tier to its concrete model ID via the `models[]` entry whose `tag` equals the declared tier. This registry is the single source of truth for model IDs **and pricing** — never hardcode either here.

**3d-1. Capture per-phase telemetry** — record from the Agent tool result **only what nothing on
disk can give back**. Everything priceable is read from the phase's own subagent transcript by
3d-1b, one step later; this step must not anticipate it, estimate it, or compute it. See
`{SDLC_PLUGIN_ROOT}/MACHINE-VALUES.md` for the invariant and the full list of machine-owned keys.

**Always** record `agent_id` on the phase entry — the subagent id from the Agent result envelope (e.g. `agentId: a1b2c3…`). For a multi-pass phase (e.g. dev plan + implement), record the list of ids. This is what 3d-1b and Step 5b use to locate each phase's subagent transcript (`{CONFIG_DIR}/projects/<encoded-cwd>/<session>/subagents/agent-<id>.jsonl`) and derive the **real** input/output/cache split and cost.

> **This is REQUIRED, not best-effort.** A phase whose `agent_id` is absent from `_telemetry.json` loses its real cost (the whole run then reads as `$—`). Write the id verbatim into **both** the checkpoint (Step 3d-3) **and** the `phases[]` entry. Step 5b now recovers a missing id from `.checkpoint/<phase>.json` as a safety net, but do not rely on the net — record it here.
>
> `agent_id` is the one number in this step that is genuinely yours: it exists only in the result
> envelope, and no file records it. That is why it is transcribed and the token counts beside it
> are not.

Then record:

- `subagent_tokens` — when the envelope carries an aggregate (`<usage>subagent_tokens: N, tool_uses, duration_ms</usage>`, the ordinary shape on this harness), write `N` **verbatim** and set `usage_source: "subagent_aggregate"`. When the envelope carries no usage at all, omit the key and set `usage_source: "pending"`. Never split an aggregate into `input_tokens` / `output_tokens` / `cached_input_tokens`, and never estimate any of them from text length: those three come from the transcript in 3d-1b, and a fabricated number would be indistinguishable from a measured one.
- `cost_usd: null` — always, here. Pricing is 3d-1b's job, from the transcript and the registry. A `null` reaching the cost cap is counted as `$0` and flagged `cap_gate_blind` (3d-1b point 3), which is the honest signal; a guessed price would silence it.
- `model` — the full model ID, derived from the agent's declared `model:` tier by resolving it against the model registry loaded in 3d-0 (`MODELS.models[].model_id` where `tag` == the tier). The tier is the authoritative value because the PreToolUse hook enforces it at dispatch time; this mapping exists solely so telemetry/cost records the concrete model. **Do not** read this from the Agent result envelope (it is not exposed there).
- `compact_summary_chars` — `len(CONTEXT.{phase}_output)`. If > 3000 chars (≈ 3K-token target), record `compact_handoff_violation: true` and emit a one-line warning to stderr: `WARN: {phase} compact summary exceeded budget ({chars} chars > 3000)`. Do not abort — the violation is recorded for post-run analysis.
- For aspect-aware phase fan-out, push one entry **per aspect** into `phases[]` with `phase: "{phase_name}"` and `aspect: "{aspect}"` set; aspect-agnostic phases omit `aspect`.

```sdlc-contract
id: 3d-1b-phase-cost
requires: bash_match
pattern: usage/cli\.mjs"?\s+phase-cost
cardinality: once-per-phase
since: 2026-07-28
```

**3d-1b. Price the phase from its subagent transcript (REQUIRED — this is what the cost cap gates on).**

Runs immediately after 3d-1, before 3d-2/3d-cap, for every completed phase or aspect unit.

> **Why this step exists.** 3d-1's envelope capture is not a usable cap input on this harness. The
> Agent result envelope exposes only an aggregate `subagent_tokens` count (shape 2), which cannot be
> priced, so `cost_usd` is `null` — and 3d-cap point 1 counts a `null`-priced phase as `$0`. With
> every phase contributing `$0`, `CONTEXT.running_cost_usd` stays `0` for the whole run and the gate
> **can never fire, at any cap value**. That is not an edge case: shape 2 is the ordinary envelope
> here, so the cap was unenforceable on every run. Observed: a run under a `$0.75` cap spent `$3.37`
> across two phases and still recorded `cap_status: "within"`. The phase's real price is already on
> disk when the agent returns — its own subagent transcript — which is the same source Step 5b reads.
> This step reads it **between** phases instead of only after the last one.

1. Run via `Bash` (`{ids}` = this unit's `agent_id`, comma-joined when the phase ran multiple passes):

   ```
   node "${CLAUDE_PLUGIN_ROOT}/tools/usage/cli.mjs" phase-cost {ids} \
     --exclude "{comma-joined CONTEXT.priced_agent_ids}" --json
   ```

   Omit `--exclude` when `CONTEXT.priced_agent_ids` is empty. `--exclude` is what stops a resumed
   subagent that served two passes from being charged twice. Do **not** pass `--session`: the tool
   locates each transcript by its agent id, which is unique, while a hand-derived session path can
   point at the wrong one (a worktree-isolated run encodes a cwd the harness never filed it under)
   and turn a priceable phase into an unpriced one.
2. Parse the JSON line. **On `resolved: true`** — overwrite this phase entry's `cost_usd`,
   `input_tokens`, `output_tokens`, `cached_input_tokens`, `cache_creation_tokens`, `billed_tokens`,
   `turns`, `peak_prefix_tokens`, `cache_pressure`, and set `usage_source: "transcript"`. Keep the
   envelope's `subagent_tokens` as recorded. Append every returned `agent_id` to
   `CONTEXT.priced_agent_ids`.
3. **On `resolved: false`, a non-zero exit, or no `node`** — keep 3d-1's envelope-derived values
   untouched, set `cap_gate_blind: true` on the phase entry, and print
   `WARN: phase cost unresolved ({reason}) — cost cap is blind for {phase}`. The cap gate then
   counts this phase as `$0`, exactly as before; the flag is what makes that visible in-run and lets
   Step 5b attribute a post-hoc breach to a named phase. **Never fail the pipeline on this step** —
   it is a cost-accounting read, not pipeline work.

`resolved: false` always pairs with `cost_usd: null`, never `0` — an unknown cost must not reach the
gate as a measured zero. Step 5b re-derives the same numbers from the same transcripts at the end of
the run, so this step never competes with it: it moves the identical computation earlier, where the
gate can still act on it.

**3d-2. Test-cap telemetry** — when running the `qa` OR `test` phase (both carry the agent's own 3-attempt cap on fixing a test's code), parse the agent's compact summary for the lines `ITERATIONS_USED: N` (max 3, hard cap from the agent prompt) and `STATUS: complete | incomplete-blocked`. Record:

- `qa_iterations_used: N`
- `qa_status: "completed"` when STATUS is `complete`, or `"capped"` when STATUS is `incomplete-blocked`.

Both fields go into that phase's entry of `phases[]` (the `qa_` prefix is historical — on a `test`
entry they mean the same capped test-writing loop). When `qa_status` is `"capped"`, print
`⚠️ {phase} hit the 3-attempt cap — unresolved failures: see {output_file}` so the cap is visible
before the next phase runs, not only in the Step 4 report. This step records and prints; it does
not decide whether the run moves on. That is 3-judge's call, from the `TESTS:` and `AC:` lines.

**3d-2b. Blockers** — for EVERY phase, parse the compact summary for a `BLOCKERS:` line. When it is
present and non-empty, print `⚠️ {phase} blockers: {items}` and record them as `blockers: [...]`
(one string per item) in that phase's `phases[]` entry. A blocker naming a MANDATORY skill that
could not be invoked is a compliance miss the role reported about itself: record it, and on a loop
phase pass `--blocked` to that round's 3-judge call, so a clean count cannot advance it.

**3d-cap. Cost-cap gate (real runs)** — enforce `caps.max_total_cost_usd` from the active
workflow recipe. This check sits at the **end of Step 3d, gating the next iteration of the
Step 3 phase loop** (it runs after this phase's `cost_usd` is computed in 3d-1, before the
next phase — or the next loop round, or the next aspect in a fan-out — is dispatched).

1. Maintain a running total. Initialize `CONTEXT.running_cost_usd = 0`,
   `CONTEXT.priced_agent_ids = []` AND `CONTEXT.cap_user_approved = false` at the start of Step 3,
   then after each phase/aspect's `cost_usd` is settled — by 3d-1b from the transcript (the normal
   path), or failing that by 3d-1 from the envelope — `CONTEXT.running_cost_usd += cost_usd` (treat a
   `null`-priced phase as `0` — it cannot contribute to a cost cap it has no price for).
   `CONTEXT.cap_user_approved` is a plain boolean, set to `true` in exactly one place in this whole
   spec (the interactive **approve** bullet below) and never elsewhere — see point 3.

   ⚠️ **The `null` → `$0` rule is a fallback, not the normal path.** It is only reached when 3d-1b
   flagged the phase `cap_gate_blind`. Before 3d-1b existed, EVERY phase took this branch on this
   harness (the envelope is aggregate-only and unpriceable), which held `running_cost_usd` at `0`
   for the whole run and made this entire gate dead code at any cap. If you find yourself adding
   `$0` for a phase that is not `cap_gate_blind`, 3d-1b was skipped — go run it.
2. If `CONTEXT.cost_cap` (resolved in Step 1d-0) is `null`, there is no cap — skip this
   gate entirely and continue.
3. If a next dispatch exists (another phase, another loop round, another aspect, or **another heal
   attempt**) AND `CONTEXT.running_cost_usd > CONTEXT.cost_cap`:

   **Reachability of the heal-attempt case:** this gate is invoked from two call sites — once
   ordinarily, at the end of Step 3d for every phase (BEFORE that phase's own 3e and 3e-heal have run),
   and once from inside 3e-heal step 4b's `heal_attempts > 0` bullet, which explicitly re-enters 3d-cap
   — using the running total step 5 already updated after the PREVIOUS heal dispatch, and only once
   step 2's checks have re-run and shown this round still failing — to decide whether another attempt
   may proceed. "Another heal attempt" can be a candidate next-dispatch ONLY on that second, step-4b
   re-entry call — on the ordinary end-of-3d pass no heal check has happened yet for this phase, so
   whether a further heal attempt exists is unknowable, and the heal carve-out branch immediately below
   MUST NOT fire there. Treat the two call sites as evaluating different next-dispatch candidate sets:
   {phase, round, aspect} on the ordinary pass, {heal attempt} only on the step-4b re-entry.

   **Next dispatch is a heal attempt (Track G1):** never pause or abort the pipeline for this case —
   3e-heal's own contract is to never halt the run regardless of outcome. Instead: STOP healing this
   phase, set `heal_status = "exhausted"`, set `CONTEXT.cap_status = "exceeded-continued"` (the run
   IS over cap and DID continue — a real breach must not read as `"within"` just because it was
   handled inside a heal loop instead of at the next ordinary phase boundary; see Step 5's `cap_status`
   field, which otherwise defaults to `"within"` at point 4 below). Do **NOT** set
   `CONTEXT.cap_user_approved` — leave it exactly as it already was (`false`, unless a real user
   approval elsewhere this run already set it `true`) — because no user was in the loop for this
   carve-out: it is an automatic continuation of the run, not consent. Record the blocker `"{phase}
   heal exhausted (cost cap) — stopped after {heal_attempts} attempt(s), ${running_cost_usd} > cap
   ${cost_cap}"`, and proceed to 3d-3. This is identical in interactive and headless mode — a heal
   attempt never triggers the pause/ask or abort-the-run behavior below; only the phase/round/aspect
   cases do.

   **Interactive (`HEADLESS == false`), any other next-dispatch type:**
   - If `CONTEXT.cap_user_approved == true`, do NOT pause — set `CONTEXT.cap_status =
     "exceeded-continued"` and continue the Step 3 loop silently, still adding to
     `CONTEXT.running_cost_usd` for the final report. This is the ONLY condition under which this gate
     skips the pause; the flag is an absolute, non-self-referential switch (it is `true` or it is
     `false` for the rest of this run — never "true for the overages a specific past approval
     covers").
   - Otherwise (`CONTEXT.cap_user_approved == false`) PAUSE before the next dispatch — even if an
     earlier overage this run was already handled by the heal carve-out above, since that carve-out
     never sets the flag.

   🚨 **MUST PRINT VERBATIM:**
   ```
   💰 COST CAP EXCEEDED — pausing before next phase.
      Spent so far: ${CONTEXT.running_cost_usd}   Cap: ${CONTEXT.cost_cap}   Over by: ${running_cost_usd − cost_cap}
      Next up: {next_phase}{ — aspect}
      Approve continuing, or abort?
   ```
   Ask the user **approve continuing** / **abort**.
   - **approve** → set `CONTEXT.cap_status = "exceeded-continued"` AND `CONTEXT.cap_user_approved =
     true`, then continue the Step 3 loop, still accumulating `running_cost_usd` for the final report.
     This bullet is the ONE place in this whole spec that sets `CONTEXT.cap_user_approved` — the heal
     carve-out above never sets it, no other branch sets it. Once `true`, per the interactive-branch
     rule above, every later overage this run skips the pause automatically; while it is `false`,
     every overage boundary — including one that immediately follows a heal-carve-out overage — still
     PAUSES and asks, exactly as if no overage had ever been seen before.
   - **abort** → set `CONTEXT.cap_status = "exceeded-aborted"`, stop dispatching further
     phases, and proceed to Step 5 to write partial telemetry (with
     `aborted_at_phase: {next_phase}`) and print the final summary.

   **Headless (`HEADLESS == true`), any other next-dispatch type:** treat a cap-exceed as an
   **abort** (consistent with the headless `block` handling in Step 0's obligation 3). Set `CONTEXT.cap_status = "exceeded-aborted"`,
   stop dispatching, and announce the halt — naming the running total, the cap, and the phase that
   would have run next — then proceed to Step 5 and emit partial telemetry with
   `aborted_at_phase: {next_phase}` and `cap_status: "exceeded-aborted"` set.

   Per 0a-1, promise no exit code, and do not specify a verbatim marker line here: the abort's
   machine contract is `_telemetry.json` (`aborted_at_phase != null`, `cap_status ==
   "exceeded-aborted"`), for the same reason given at 3b-special's headless gate — the orchestrator
   reliably writes the telemetry but paraphrases fixed strings, so a printed line cannot carry a
   contract. The announcement above is human-facing and may be worded freely.

4. If the cap is set and never exceeded through the last phase, `CONTEXT.cap_status`
   defaults to `"within"`.

Only the estimate is used by the `--dry-run` WITHIN/EXCEEDS flag (Step 1d-2); this real-run
gate uses the ACTUAL accumulated `cost_usd`. Both read the same cap from `CONTEXT.cost_cap`.

**3e. Validate phase output:**
- BA phase: must contain acceptance criteria or scope bullets.
- Development phase: must list files changed.
- QA phase: must report pass/fail counts.
- Security phase: must report severity counts.
- Docs phase: must contain a PR URL or commit hash.

If validation fails, **do not proceed** — ask the user how to handle (retry, skip, abort).

On a stack that ships a `post-implement-check` `SubagentStop` hook (android-foundation does):
check `docs/plans/{task_slug}/.checkpoint/_post-implement-check.json` (if present) — if its
`status` field is `"fail"`, treat that the same as any other 3e validation failure — do not wait
for Step 4 to discover the same problem after QA and Security have already spent tokens on this
phase's output. A `status` of `"pass"` or `"skipped"` (tooling not configured for this project) is
not a failure; an absent file means the hook did not run for this phase (no-op stack, or no
`./gradlew`) and is likewise not a failure. Whichever status was read, the orchestrator MUST
delete this file immediately after reading it — `"pass"`, `"fail"`, or `"skipped"` alike — so a
later phase's `3e` check can never see a stale result left over from this one; the file may be
read exactly once, by the `3e` check that immediately follows the `SubagentStop` that wrote it.

**3e-heal. Self-healing micro-loop (Track G1).**

Runs ONLY when the resolved recipe phase carries a `heal: {max_attempts: N}` block. Without one,
skip this step entirely — no commands, no dispatch, no prompt change. Scope is **compile/lint checks
only** — never unit or E2E tests; those stay inside the `qa` agent's own 3-iteration cap, untouched
by this step.

**Aspect-aware phases: this is a PHASE-level step, not a unit-level one.** Compilation is global —
one aspect's code may legitimately not compile until a later aspect lands — so the checks below run
at most **ONCE per phase dispatch**, after the LAST aspect's own 3e validation passes, and BEFORE
that last aspect's unit checkpoint is written in 3d-3. Every EARLIER aspect's own 3e-heal turn is a
no-op: it proceeds straight to its own 3d-3 with `heal_attempts_used: 0` and `heal_status: "skipped"`
(heal never ran on that unit's behalf — see the worked-through consequences at step 6). An
aspect-agnostic phase has exactly one unit, so this collapses to the simple case described
everywhere else in this step.

Set `heal_attempts = 0`, `heal_status = "skipped"`.

**0. No checks to run.** If `EFFECTIVE_PROFILE.heal_checks` is empty, healing cannot fire on this
stack — there is nothing to execute and nothing to heal. Skip the rest of this step entirely (do
not capture `heal_touched_files`, do not dispatch): `heal_status` stays `"skipped"` and
`heal_attempts_used` stays `0`, and proceed straight to 3d-3. This is the vanilla-stack case —
`plugins/sdlc/manifest.yaml` declares no `heal_checks`, so a `heal:`-guarded phase running under
the vanilla profile always lands here, explicitly, rather than falling through steps 1-2 to a
vacuous pass.

1. **Capture the touched set.** `heal_touched_files` is a set-difference, not a fresh snapshot:
   re-run `git diff --name-only HEAD` and `git ls-files --others --exclude-standard` now, take their
   union, and subtract `CONTEXT.pre_phase_files` (the pre-dispatch snapshot captured once in 3b-0) —
   what remains is what THIS phase's own dispatch(es) touched, not whatever was already dirty before
   it started. (Derive it from git, NOT from the phase's prose report — only `development` is
   required to list changed files at 3e; `security` reports severity counts and `qa` reports
   pass/fail counts.) This set is computed ONCE per phase dispatch and does not change across the
   heal attempts below — see step 4's note.

2. **Run the checks.** For each command in `EFFECTIVE_PROFILE.heal_checks`, execute via `Bash` with
   `timeout: 600000` (a Gradle build exceeding the 120000 default would otherwise register as a
   spurious failure and trigger healing against a timeout rather than a compile error).

   A command whose required tool is absent on this host is a **SKIP**, not a failure — record
   `skipped (tool unavailable on this host)` and move to the next command. This is the same rule as
   Step 4; without it a host lacking the toolchain heals to the cap on every guarded phase.

3. **All commands exit 0** → set `heal_status = "healed"` if `heal_attempts > 0`, else leave
   `"skipped"`. Proceed to 3d-3.

4. **A command exits non-zero:**

   **4a. Orchestrator-side pre-existing-breakage check — runs FIRST, BEFORE any heal dispatch
   decision, and is AUTHORITATIVE.** The orchestrator already holds both inputs this needs —
   `heal_touched_files` from step 1 and the failing command's captured output from step 2 — so
   this check costs **zero attempts**: it never dispatches an agent. Parse the failing command's
   output for the file paths its diagnostics name (compiler/linter error lines). Two outcomes:
   - **Every named file lies outside `heal_touched_files`** → this is pre-existing breakage the
     phase did not cause. Set `heal_status = "pre-existing"`, leave `heal_attempts`
     **UNCHANGED** (so a first-failure case stays `0` — nothing was ever dispatched), record the
     blocker `"{phase} heal pre-existing — {command} fails on files outside this phase's changes"`
     in telemetry, do **NOT** dispatch, and proceed to 3d-3. **The blocker must say
     `pre-existing`, never `skipped`** — `"skipped"` is a DIFFERENT `heal_status` value with three
     meanings of its own (see the collapse note under the branch table), so a blocker reading
     "heal skipped" on a `pre-existing` phase makes the prose contradict the field beside it and
     re-creates exactly the ambiguity that value split was introduced to remove.
   - **No file path can be parsed out of the output at all** (a linker error, an unlocated tool
     crash, etc.) → the check cannot prove the failure is foreign, so treat it as **NOT**
     pre-existing here. Fall through to 4b.

   **4b. Attempt-budget branch** (reached only when 4a did not resolve the failure as
   pre-existing). **Sequencing note: this branch is reached ONLY after step 2's checks have
   already re-run and shown a failure for THIS round** — a heal dispatch always returns to step 2
   first (see step 5's closing sentence below), so a dispatch that already fixed the problem
   resolves via step 3 (`"healed"`) before 4b is ever consulted. The checks re-running first is
   what keeps the cap gate below from being able to mark `"exhausted"` a phase that step 2 would
   otherwise have just marked `"healed"`:
   - **When `heal_attempts > 0`** (i.e. a heal dispatch already happened this phase and step 5
     already folded its cost into `CONTEXT.running_cost_usd`) — **before deciding whether to spend
     ANOTHER attempt**, re-enter 3d-cap (amended for heal attempts — see 3d-cap point 3) against
     that updated running total. If the cap trips, this is 3d-cap point 3's heal carve-out: STOP
     here — do **NOT** increment `heal_attempts` or re-dispatch — set `heal_status = "exhausted"`
     and proceed to 3d-3 as that carve-out specifies. This is the ONLY point in this step where the
     cap is consulted — never before step 2's checks have run, and never for the very first attempt
     (`heal_attempts == 0`), which has no prior heal-dispatch cost to gate on and is reachable only
     from the ordinary end-of-3d cap pass that already ran before 3e-heal started (see the
     "Reachability of the heal-attempt case" paragraph under 3d-cap point 3).
   - If `heal_attempts == max_attempts` → set `heal_status = "exhausted"`, record the blocker
     `"{phase} heal exhausted ({heal_attempts} attempts) — {command} still failing"` in telemetry,
     **MUST PRINT VERBATIM:**
     ```
     ⚠ Phase {N}/{total}: {phase} heal exhausted after {heal_attempts} attempt(s) — {command} still failing
     ```
     then **proceed to 3d-3** and **CONTINUE to the next phase** once that checkpoint write
     completes. Never halt the run. Never escalate to a review phase.
   - Otherwise `heal_attempts += 1`, **MUST PRINT VERBATIM:**
     ```
     🔧 Phase {N}/{total}: {phase} heal attempt {heal_attempts}/{max_attempts}
     ```
     then re-dispatch (step 5) and return to step 2. **`heal_touched_files` is NOT recomputed** on
     this return — it stays fixed from step 1 for every attempt of this dispatch, because it answers
     "what did the phase itself change", not "what has changed so far including heal edits"; that is
     what the agent-side pre-existing-breakage report in step 5 needs to stay meaningful attempt
     over attempt.

5. **The heal re-dispatch.** Spawn the SAME agent this phase used (3a lookup) — for an aspect-aware
   phase, the **canonical-last** aspect's agent (the last aspect in `database → backend → frontend →
   testing` this phase actually dispatched), never canonical-first: that unit's checkpoint is the
   only one still unwritten at this point, so recording the heal result there is what keeps "3d-3
   records the healed state" true without reopening any earlier aspect's already-completed write.
   Use the SAME stable prefix — unchanged, so prompt-cache stays warm — and these ADDITIONAL per-call
   trailer keys:

   ```
   heal_attempt: {heal_attempts}/{max_attempts}
   heal_command: {the command that failed}
   heal_touched_files:
     {the git-derived list from step 1, one per line}
   heal_stderr: |
     {LAST 50 LINES of the failing command's combined output}
   heal_instruction: |
     A mechanical build check failed after your phase. Fix ONLY what the tool named.
     Do not refactor, do not add features, do not touch tests, do not change public APIs.
     APPEND a `## Heal attempt {heal_attempt}` section to your existing detailed output file
     (the same path you already wrote for this phase) — do NOT overwrite or truncate it.
     If the reported errors name ONLY files outside heal_touched_files, this is PRE-EXISTING
     breakage you did not cause: report that and STOP without editing anything.
     If the failure is not mechanically fixable from this output (it needs a design change),
     say so and STOP — do not guess.
   ```

   This `heal_instruction` sentence about pre-existing breakage is a **secondary safety net**,
   not the primary detection path: the orchestrator-side check at step 4a already runs BEFORE
   every dispatch and normally catches pre-existing breakage first, at zero attempt cost. This
   agent-reported path only fires when step 4a's parse missed it (e.g. it found SOME touched-set
   file named in the output alongside foreign ones, so it fell through to dispatch) and the agent
   discovers, in the course of trying to fix it, that the remaining failures are actually foreign.

   `heal_stderr` is capped at 50 lines. An unbounded build log is exactly the
   "never dump a full build/test log into context" case the read-discipline contract forbids
   (ADR-0008). **OMIT the `aspect_constraint` block** for heal dispatches regardless of which aspect
   is targeted — `heal_instruction` already bounds the edit to what the tool named, and routing
   stderr to aspects by file path is fragile guesswork.

   Neither 3d's detailed-file check nor 3e's output validation re-run for a heal dispatch — both
   already passed for the phase proper; only this step's own `heal_checks` commands (step 2) gate a
   heal attempt's success.

   As soon as the dispatch returns, **re-enter 3d-1 for this result**: append the new `agent_id` to
   this unit's `agent_id` (the checkpoint schema already permits a list "when the phase ran multiple
   passes" — a heal attempt is exactly that), fold its tokens and `cost_usd` into this unit's running
   totals, and add the same `cost_usd` delta to `CONTEXT.running_cost_usd`. A heal dispatch whose
   `agent_id` is not recorded loses its real cost, exactly like any other dispatch (3d-1). This
   bookkeeping always runs, regardless of outcome. Control then returns to step 2 (per 4b's
   return-to-step-2 instruction) to re-run the checks — **the cap is NOT consulted here.** It is
   consulted exactly once, later, at step 4b's `heal_attempts > 0` bullet, and only if step 2's
   re-run checks still fail: that ordering is deliberate, so a dispatch that already fixed the
   problem resolves as `"healed"` (step 3) without the cap ever being able to override it into
   `"exhausted"`.

   If the agent nonetheless reports **pre-existing breakage** on this secondary path, set
   `heal_status = "pre-existing"`, record it as a blocker, stop the loop without spending further
   attempts, and proceed to 3d-3 — same recorded outcome as the step-4a case, except that
   whatever attempts were already spent reaching this dispatch stay counted (step 4a's zero-cost
   guarantee only applies when it catches the case BEFORE the dispatch that spent them).
   If the agent reports the failure is **not mechanically fixable**, treat it as exhausted
   immediately — do not spend the remaining attempt — and proceed to 3d-3.

6. **Aspect-aware phases — consequences of the phase-level placement above.**
   - The heal result (`heal_attempts_used`, `heal_status`) is recorded on the canonical-last unit's
     checkpoint only.
   - Every earlier aspect's checkpoint — already written by its own 3d-3 pass before the last aspect
     even started — keeps `heal_attempts_used: 0` and `heal_status: "skipped"`; it is never
     retroactively rewritten.
   - For an aspect-agnostic phase there is exactly one unit, so this whole point is a no-op — the
     single unit both runs the checks and records the result.

7. **Development's planning gate is NOT re-opened** on a heal re-dispatch — go straight to the
   implement pass, mirroring loop-round behaviour (3-loop step 2).

8. **The 3d-cap cost gate applies to heal dispatches** (see the cost-capture note under step 5 and
   the dedicated heal carve-out in 3d-cap point 3). A heal attempt is real spend and must not tunnel
   under the cap; that gate is what stops a heal loop from running to exhaustion against a cost
   budget that is already gone.

9. **Record on the checkpoint** (written next, in 3d-3): `heal_attempts_used` is a
   **read-modify-write accumulation, not a direct assignment.** 3d-3 writes to the SAME fixed
   `.checkpoint/{unit}.json` path on every round of a looped guarded phase, overwriting the previous
   round's file — so before writing, read that unit's EXISTING checkpoint (if one is already on disk
   from an earlier round) and add this round's count to it: `heal_attempts_used = (heal_attempts_used
   already in this unit's existing checkpoint, or 0 if none exists yet) + heal_attempts`. This is what
   makes the field the phase's TOTAL across all its rounds, matching the closing note below — a plain
   `heal_attempts_used = heal_attempts` would silently overwrite that total with just the LAST round's
   count. `metrics.mjs` sums `heal_attempts_used` ACROSS phases, so a phase that heals once per round
   of a 3-round loop must report 3, not 1, or the feature's headline metric under-reports. Also record
   `heal_status` (see the branch table below). Heal dispatch cost was already folded into this phase's
   own `cost_usd` and `CONTEXT.running_cost_usd` per-attempt (step 5), so run totals, caps and the
   cross-run rollup need no further arithmetic here.

**Every exit from this step proceeds to 3d-3 — but there are EIGHT exit BRANCHES above and only
FOUR legal `heal_status` values** (`schemas/checkpoint.schema.json`: `healed | exhausted | skipped |
pre-existing` — do not add a fifth). Map each branch to its recorded status explicitly:

| Branch (this step)                                | Recorded `heal_status` |
|----------------------------------------------------|-------------------------|
| `EFFECTIVE_PROFILE.heal_checks` is empty — nothing to run (step 0) | `"skipped"` |
| all checks pass, `heal_attempts > 0` (step 3)       | `"healed"`               |
| `heal_attempts == max_attempts`, still failing (step 4b) | `"exhausted"`       |
| cost cap trips mid-heal (3d-cap point 3 carve-out)  | `"exhausted"`            |
| **orchestrator-side parse finds every named file outside `heal_touched_files` (step 4a) — PRIMARY trigger, fires BEFORE any dispatch, costs zero attempts** | `"pre-existing"` |
| agent reports **pre-existing breakage** on a dispatch that already happened (step 5) — SECONDARY safety net for what step 4a's parse missed | `"pre-existing"` |
| agent reports **not mechanically fixable** (step 5) | `"exhausted"` — a BRANCH, not a distinct status; collapsing it here keeps it visible to AAR heal metrics (`plugins/sdlc/tools/aar/metrics.mjs` filters on `heal_status === "exhausted"`) instead of silently inventing an unrecognized fifth value that fails checkpoint schema validation |
| checks pass with `heal_attempts == 0` (guarded, ran, nothing to fix) (step 3) | `"skipped"` |

**`"skipped"` deliberately collapses THREE distinct situations — the four-value enum has no room
for a fourth, and this step never adds one.** A reader (or a consumer of `_telemetry.json` /
`metrics.mjs`) must not assume `"skipped"` alone distinguishes them:
1. **Healing cannot fire on this stack** — `EFFECTIVE_PROFILE.heal_checks` is empty (step 0). No
   check ever ran.
2. **Healing ran and found nothing to fix** — checks passed with `heal_attempts == 0` (step 3). The
   phase compiled/linted clean on the first try.
3. **This unit is an EARLIER aspect of an aspect-aware fan-out** — per the phase-level placement
   note above, healing runs at most once, on the canonical-last aspect only; every earlier aspect's
   own turn at this step is unconditionally a no-op and always records `"skipped"`, even though
   healing DID run — just on a sibling unit's checkpoint, not this one.
If a consumer needs to tell these apart, it cannot do so from `heal_status` alone: cross-check
`heal_attempts_used` (always `0` for cases 1 and 3, and for case 2), whether `EFFECTIVE_PROFILE.heal_checks`
was non-empty for this run, and — for case 3 specifically — whether this unit's `aspect` is the
phase's canonical-last resolved aspect (only that unit's checkpoint can ever show `"healed"`,
`"exhausted"`, or `"pre-existing"`; every other aspect of the same phase is always `"skipped"`).

**A phase that never carried a `heal:` block in the first place is a FOURTH, separate situation —
and it is NOT represented by `"skipped"` at all.** Per 3d-3, `heal_attempts_used`/`heal_status` are
only written "for a phase carrying a `heal:` block"; an unguarded phase's checkpoint omits both
fields entirely (ABSENT / `null`), because 3e-heal itself never ran (its own opening line: "Runs
ONLY when the resolved recipe phase carries a `heal:` block. Without one, skip this step entirely").
"Healing was never enabled for this phase" therefore reads as a missing field, never as the string
`"skipped"` — do not conflate the two when consuming this data.

"CONTINUE to the next phase" always means *after* 3d-3's checkpoint write, never instead of it:
skipping that write loses exactly the `heal_attempts_used` / `heal_status` fields Tasks 2-4 exist to
surface.

`heal_attempts` resets on **every dispatch**, not once per phase — so a loop phase gets a fresh
budget each round (and a fresh `CONTEXT.pre_phase_files` snapshot per 3b-0). The checkpoint's
`heal_attempts_used` records the SUM across that phase's rounds.

<!-- DRIFT GUARD: the `heal:` block shape (max_attempts 1..3) is defined in
     schemas/workflow.schema.json and `heal_checks` in schemas/manifest.schema.json; the
     result fields are in schemas/checkpoint.schema.json. The ORDERING of this step
     (after 3e validation, before the 3d-3 checkpoint write) is asserted by
     tools/sdlc-lint/test/all.test.mjs — moving it writes an unhealed checkpoint or
     burns attempts on an invalid phase. Reword freely; do not relocate. Track G1. -->

**3d-3. Write the phase checkpoint (resume substrate).** After 3d-1/3d-2 (telemetry computed), 3e
(validation passed), AND 3e-heal (one of its exit branches resolved and mapped onto ONE of the FOUR
legal `heal_status` values — `healed | exhausted | skipped | pre-existing`, per the branch→status
table in 3e-heal's closing paragraph), atomically write `docs/plans/{task_slug}/.checkpoint/{unit}.json`
where `{unit}` = `{phase}` for an aspect-agnostic phase or `{phase}-{aspect}` for an aspect-aware one.
The file IS the `phases[]` telemetry entry for this unit (same fields — see Step 5) plus
`output_file` (the `0X-{phase}{-aspect}.md` path), `completed_at` (ISO), and — for a phase carrying a
`heal:` block — `heal_attempts_used` and `heal_status` (set by 3e-heal step 9; every unit of a
guarded phase carries these fields, not just the one heal actually ran on — see 3e-heal step 6).
Set `status:"completed"`.
In the checkpoint file, set `aspect` to the aspect string for an aspect-aware unit, or `null` for an
aspect-agnostic unit (matching the Step 5 example and `schemas/checkpoint.schema.json`, where `aspect`
is `string|null`). Validated by `schemas/checkpoint.schema.json`. Write to `{unit}.json.tmp` then
rename (atomic).

- **Dev planning pass:** right after the plan approval gate (3b-special) is approved, write
  `.checkpoint/{phase}-plan{-aspect}.json` with `status:"approved"` (no cost fields required). This
  lets resume skip the planning gate and re-enter directly at the implement pass.
- **Skipped phases:** when a phase is skipped by a skip-rule (Step 0c), by an empty agent map
  (3a), or by a closed `gate:` (3-gate), write its checkpoint with `status:"skipped"` so resume
  treats it as done (nothing to do).

This write is purely additive — it creates checkpoint files and changes no phase-dispatch logic.

### Step 4 — Run post-pipeline checks

For each command in `EFFECTIVE_PROFILE.post_pipeline_checks` (already merged with `sdlc.local.yaml` in Step 1b), execute via `Bash`:

```bash
{command}
```

If the array is empty (e.g., user disabled checks via `post_pipeline_checks: []` in `sdlc.local.yaml`) — print `Post-pipeline checks: skipped (empty list).` and proceed to Step 5.

Capture exit code and last 30 lines of output. Save to `docs/plans/{task_slug}/05-post-checks.md`.

A command may be **capability-gated**: if its required tool is not available on this host (e.g. a
host-bound toolchain absent off its OS — `command -v <tool>` returns nothing), treat it as a **SKIP**,
not a failure — record `skipped (tool unavailable on this host)` and continue. Only a command that
actually runs and exits non-zero counts as a failure.

If any command fails:
- Print the failure summary to the user.
- Do **not** automatically iterate (orchestrator does not implement fixes — that's the developer's job in a follow-up run).

### Step 5 — Write telemetry and final summary

Assemble `phases[]` by reading `docs/plans/{task_slug}/.checkpoint/*.json` (every unit file except
`_run.json`, AND except any checkpoint whose `status` is `approved` or whose unit id ends in
`-plan` (i.e. matches `{phase}-plan[-aspect]`) — those are dev two-pass planning-gate markers, not
phase completions, and carry no cost fields, so ingesting them would produce a bogus zero-cost
phase row and risk `undefined` in the token sums), ordered by `completed_at`. Because each
remaining checkpoint IS a `phases[]` element, no re-derivation is needed — this makes the totals
correct even after a `--resume` (the cost of phases finished in an earlier session is preserved in
their checkpoints, not lost). Then write `docs/plans/{task_slug}/_telemetry.json`:

```json
{
  "task_slug": "...",
  "workflow": "<CONTEXT.active_workflow — the recipe this run executed, the SAME value .checkpoint/_run.json carries. Never omit it: a run's phase list is only interpretable against the recipe that produced it, and two runs of different recipes are not comparable rows in a rollup>",
  "policy": "<written by Step 5b's finish from .checkpoint/_run.json — do NOT write it>",
  "loop_rounds": "<written by Step 5b's finish from .checkpoint/_loops.json: every judged round with its counts, blocking count, decision, action and answer — do NOT write or summarise it>",
  "stack": "android",
  "primary_profile": "android",
  "priority": 300,
  "aspects": ["android"],
  "additive_profiles": ["retrofit"],
  "suppressed_profiles": "<copy CONTEXT.suppressed_profiles — frameworks this project DETECTED and then held back with `frameworks.disable`. Usually []. Record it: a run that suppressed one and a run whose dependency was never there resolve to the same additive_profiles, and only this field tells the two apart when a rollup compares them>",
  "expertise_block_agents": "<copy CONTEXT.expertise_block_agents — same key, same array, no transformation. The agents the resolver rendered a Stack expertise block for; `sdlc-lint compliance` uses it as the denominator for 3b-1a-expertise-block>",
  "profile_source": "android-foundation/manifest.yaml",
  "narrative_language": "uk",
  "headless_mode": false,
  "started_at": "<written by Step 5b's finish from the machine anchor — do NOT hand-transcribe>",
  "completed_at": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "wall_clock_seconds": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "model_enforcement_corrections": 0,
  "plugin_version": "<written by Step 5b's enrich — do NOT hand-transcribe>",
  "phases": [
    {
      "phase": "business_analysis",
      "aspect": null,
      "agent": "business-analyst",
      "model": "claude-opus-5-5",
      "status": "completed",
      "agent_id": "ac70de3f30beff161",
      "subagent_tokens": 73206,
      "usage_source": "subagent_aggregate",
      "input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "output_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cached_input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cache_creation_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "billed_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cost_usd": null,
      "compact_summary_chars": 1840,
      "compact_handoff_violation": false
    },
    {
      "phase": "qa",
      "aspect": null,
      "agent": "qa-engineer",
      "model": "claude-sonnet-5",
      "status": "completed",
      "agent_id": "ae1d4689404205640",
      "qa_iterations_used": 2,
      "qa_status": "completed",
      "subagent_tokens": 30100,
      "usage_source": "subagent_aggregate",
      "input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "output_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cached_input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cache_creation_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "billed_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
      "cost_usd": null,
      "recovery": "sendmessage-resume",
      "compact_summary_chars": 1450,
      "compact_handoff_violation": false
    }
  ],
  "skip_rules_applied": [
    { "rule": "typo-fix", "phase_skipped": "business_analysis", "reason": "$ARGUMENTS matched /^typo/ AND diff < 30 LOC" }
  ],
  "post_pipeline_checks": [
    { "command": "...", "exit_code": 0 }
  ],
  "total_input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "total_output_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "total_cached_input_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "total_cache_creation_tokens": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "total_subagent_tokens": 590655,
  "total_cost_usd": null,
  "cost_basis": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "orchestration_overhead": "<written by Step 5b's finish — do NOT hand-transcribe>",
  "cost_cap_usd": 0.60,
  "cap_status": "within",
  "cache_hit_ratio": null,
  "deps_preflight": {
    "superpowers": { "status": "available", "missing_skills": [] }
  },
  "touched_files": [
    { "status": "M", "path": "app/src/main/Foo.kt" }
  ]
}
```

Keys shown as `<written by …>` are placeholders, not strings to copy: **omit** them and let
`finish` write them. The block documents the shape of the sealed file, not the shape of what you
hand-assemble.

**Timing is not yours to write.** Do NOT put `started_at`, `completed_at` or `wall_clock_seconds`
into `_telemetry.json` — omit the three keys entirely. Step 5b's `finish` derives all three from the
machine anchor `.checkpoint/_started_at` written in Step 2, and is their only writer (ADR-0014). You
have no way to read a clock more authoritative than the one already on disk, and an observed run
proved the cost of trying: it stamped its **local** time with a `Z`, putting the run window 3h20m
off the anchor while staying internally consistent and externally false.

**The cost and token totals are not yours to write either.** Set these keys to `null` and let Step
5b's `finish` fill them from the subagent transcripts (ADR-0005, ADR-0015): `total_input_tokens`,
`total_output_tokens`, `total_cached_input_tokens`, `total_cache_creation_tokens`,
`total_cost_usd`, `cache_hit_ratio`, `orchestration_overhead`, `cost_basis`. `finish` assigns each
of them unconditionally, so any number you put here is discarded — the only thing hand-summing can
change is whether the run is briefly wrong before it is overwritten. `null`, not omission and not
`0`: an unknown must not be encoded as a measured zero, and if no phase transcript resolves,
`finish` leaves the run alone and your `null` is what an honest reader sees.

- `total_subagent_tokens` = sum of phase `subagent_tokens` (the aggregate, unsplit counts from `usage_source: "subagent_aggregate"` phases). Omit the key when no phase reported an aggregate.
  **This one is yours**: it is the envelope's own count, `finish` sums only transcript-priced phases
  and never writes this key, so dropping it here would delete the value rather than move it.

Reading the totals `finish` writes — this is judgement, and stays yours:

- If any phase was null-priced, `finish` marks the run partial so the omission is visible. The
  printed Cost line shows the split — phases versus orchestration overhead — because the overhead is
  not a rounding error: across real runs it has ranged from **$1.00 to $1.17 against $0.33–$0.51 of
  phase spend**, i.e. larger than the work it wraps. A reader shown only a single total cannot tell
  those apart.

  **When NOTHING carries a price — no phase and no overhead — `finish` writes `total_cost_usd` as
  `null`, not `0`.** An all-unpriced run and a genuinely free run are different facts, and `0`
  asserts the second while meaning the first. (Observed: a real headless run where both phases
  reported `subagent_aggregate` usage printed an honest `$— (unpriced)` banner while writing
  `total_cost_usd: 0` into the JSON beside it.) `cache_hit_ratio` resolves the same ambiguity the
  same way. Do not "repair" either back to a number.

  ⚠️ **`total_cost_usd` is NOT what the cost cap gates on, and the two legitimately disagree.** Step
  3d-cap compares `CONTEXT.running_cost_usd` — which accumulates phase `cost_usd` only (3d-cap point
  1) — against `caps.max_total_cost_usd`. Orchestration overhead never enters that comparison. So a
  run may report `total_cost_usd: 1.33` beside `cap_status: "within"` under a $1.00 cap, and be
  correct on both counts: $0.33 of capped dispatch spend, $1.00 of uncapped overhead. Recipe caps
  are therefore sized against **phase** spend; read them that way when tuning one, and do not
  "reconcile" the two numbers by folding overhead into the gate — that would silently re-tighten
  every existing recipe's cap.

  What this does **not** excuse is `cap_status: "within"` beside a **phase** spend over the cap.
  That combination is always a gate failure, never a legitimate disagreement, and Step 5b's `finish` now
  rewrites it to `"exceeded-undetected"` automatically. If you are reading a run where the two
  disagree, check the difference is overhead before believing it.

The remaining keys ARE yours — they are decisions the run made, not measurements a tool can take:

- `cost_cap_usd` = `CONTEXT.cost_cap` **as resolved in 1d-0** — the active workflow recipe's `caps.max_total_cost_usd`, or the project's `cost_caps` override where one applied, or `null` when neither set a cap. Always the cap the run was actually gated on, never the recipe's shipped default: a reader comparing `total_cost_usd` against a cap that never applied would draw the wrong conclusion in both directions. When the value came from a project override, also set `cost_cap_source` to `"project:{workflow}"` or `"project:*"` (omit the key, or set `"recipe"`, otherwise) so a cross-run rollup can tell a retuned project apart from a breach of the shipped default.
- `cap_status` = `CONTEXT.cap_status` from the Step 3d-cap gate: `"within"` (cap set and never exceeded, or no cap), `"exceeded-continued"` (user approved continuing past the cap, OR a heal attempt was stopped by the cap — see 3d-cap point 3), or `"exceeded-aborted"` (user aborted, or headless abort). A fourth value, `"exceeded-undetected"`, is written **not by you but by the sealing tool** by Step 5b's `finish`: phase spend was over cap but the in-run gate never saw it (a `cap_gate_blind` phase priced as $0). Never write it yourself, and never "correct" it back to `"within"` — it means the gate failed, and a run that hides that is how a $0.75 cap absorbed $3.37 of spend. It travels with `cap_breach_usd` (phase spend minus cap, USD). All three `exceeded-*` values read as a breach to every consumer (report, rollup, AAR metrics). When the run was cost-aborted, also set `aborted_at_phase` to the phase that was about to run. `aborted_at_phase` is not exclusively a cost-cap field — a headless run that hits the development planning gate with no approver present (3b-special's Approval gate, step 4) sets it the same way, for the same reason: partial telemetry must still name where the run stopped even when the abort was not cost-driven.
- `resumed` = `true` when this run entered via `--resume` (else omit or `false`).
- `resumed_at` = ISO timestamp of the resume entry (only when `resumed`).
- `resume_slug` = the resumed slug (only when `resumed`).
- each `phases[]` element carries `origin: "resumed" | "fresh"` — `"resumed"` when it was loaded
  from a checkpoint written in an earlier session (not dispatched this run), else `"fresh"`. NOTE:
  `origin` is NOT stored in the checkpoint file (`schemas/checkpoint.schema.json` is
  `additionalProperties:false` and has no `origin` field) — it is layered on at assembly time here,
  tracked via `CONTEXT` during Step 3 (`3-resume-skip` marks skipped units `"resumed"`; freshly
  dispatched units are `"fresh"`), not read back off disk.
- each `phases[]` element that Step 3d-1b could **not** price from its transcript carries
  `cap_gate_blind: true` (omit the key otherwise). It means the cost gate counted that phase as $0,
  so any breach it caused went undetected in-run — Step 5b's `finish` uses it to explain an
  `"exceeded-undetected"` cap status, and the HTML report names the blind phases. A run with no
  `cap_gate_blind` phase had a fully-sighted cap.
- each `phases[]` element that recovered from a **mid-run agent crash** carries `recovery` recording
  the actual mechanism (distinct from `origin`, which is about cross-session checkpoint resume):
  `"sendmessage-resume"` when the crashed agent was resumed **in-session** via `SendMessage` (same
  `agentId`, context replayed), or `"fresh-restart"` when it was replaced by a **new** `Agent` +
  manual handoff. Omit the key when the phase ran without a crash. This keeps cost attribution and
  future AARs honest — a fresh-restart re-reads files and roughly doubles the phase's tokens, which a
  bare "resumed" label would hide. Set it from the crash-handling rule in Step 3c-crash above.
- `touched_files` (optional) = `git diff --name-status <merge-base>...HEAD` parsed into
  `[{ "status": "A|M|D|R...", "path": "<repo-relative>" }]`. The base ref is `plan.skip_rules.signals.base_ref`
  (resolved in Step 0 — never assume `origin/main`; neither downstream project uses that name).
  On any git error, **omit the key** (never fabricate). Consumed by the HTML report (Step 5b).

> The split `input/output/cached` counts come from each phase's subagent transcript, read by 3d-1b and again by Step 5b's `finish`, and carry `usage_source: "transcript"`. What 3d-1 records instead is defined in 3d-1 and not restated here — the one rule that holds everywhere is that it is transcribed, never estimated.

Print the final summary to the user:

```
✅ SDLC pipeline completed for "{task_slug}"

Stack:           {stack} (priority {priority})
Phases run:      {N} ({skip_rules_applied summary})
Wall clock:      {wall_clock_seconds}s
Cost:            ${total_cost_usd}{IF cost_cap_usd set: "  (cap ${cost_cap_usd} — " + cap_status + ")"}

Phase results:
  ✅ business_analysis     ({agent}, {tokens}, ${cost})
  ✅ development           ({agent}, {tokens}, ${cost})
  ✅ qa                    ({agent}, {tokens}, ${cost})
  ✅ security              ({agent}, {tokens}, ${cost})
  ✅ documentation         ({agent}, {tokens}, ${cost})

Artifacts:
  docs/plans/{task_slug}/01-business-analysis.md
  docs/plans/{task_slug}/02-development.md
  ...
  docs/plans/{task_slug}/_telemetry.json
  docs/plans/{task_slug}/report.html

Post-pipeline checks:
  ✅ ./gradlew detekt
  ✅ ./gradlew :app:testDevDebugUnitTest (47 passed)
  ✅ ./gradlew :app:compileDevDebugKotlin

PR: {pr_url_if_created}
{IF CONTEXT.worktree_guard:}
Worktree guard: docs/plans and the vault live in the main checkout — commit the vault (and any
vault pin bump) from there. Next time, run the pipeline from the main checkout or a sibling
worktree outside .claude/worktrees/.
{IF CONTEXT.docs_repo.managed:}
Docs repo: <branch> · DOCS_COMMIT {sha|none} · stage {last stage marked} (handoff after the journal)
```

### Step 5b — Seal the run (clock, cost, report) in one command

```sdlc-contract
id: 5b-finish
requires: bash_match
pattern: run/cli\.mjs"?\s+finish
cardinality: once-per-run
since: 2026-07-29
```

After `_telemetry.json` is written, seal the run with ONE `Bash` call, with `timeout: 600000`
(pricing plus, in docs_repo mode, a docs push can outlast the 120000 default):

```
node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" finish {task_slug}
```

Append `--no-report` when the user passed `--no-report` or the effective profile sets
`report: false` — the run still gets its clock and its transcript-derived cost, only the HTML render
is skipped. If `command -v node` fails, print `run sealing: skipped (node unavailable)` and go to
the final summary.

The command writes the run clock from the machine anchor, rewrites every phase's cost from its
subagent transcript (the authoritative cost path — ADR-0005), reconciles the cap verdict and the run
window, and renders `report.html`. In docs_repo mode it then archives the sealed run into the docs
repository's main branch (`land archive`, ADR-0044 D32) — best-effort, a failure is a `WARN:` line
and the run stays sealed. It never sets up the integration checkout or waits for the merge lock:
when either is not ready, the run is stashed in the interim store (a `deferred` `WARN:` line) and
`/sdlc:land archive` or the next archive publishes it. It resolves the orchestrator's session transcript by itself;
there is no path for you to supply and no glob for you to run. The tool is shipped inside this
plugin (`plugins/sdlc/tools/run/`, dependency-free), so it is present on every install — do NOT
invoke the repo-local `tools/sdlc-lint/` path, which is not part of the shipped payload.

**Your one obligation: echo what it prints.** Copy its block into the final summary, add
`docs/plans/{task_slug}/report.html` to the **Artifacts** block when it reports one, and reproduce
every `WARN:` line **verbatim** — those lines are the only signal that a run is unpriced, that its
cap was breached without the gate noticing, or that its clock has no anchor. Each stage fails open,
so a non-zero exit means the run directory was unreadable, never that the pipeline failed.

**A `Stop` hook seals a run you did not.** `hooks/seal-run.sh` runs this same command when a run's
phases are all complete and `.checkpoint/_sealed` is absent, so a forgotten seal is repaired rather
than lost. It is a net, not a substitute: it fires only after your turn ends, so nothing it does is
available to you during the run; it cannot assemble a `_telemetry.json` you never wrote; and it does
nothing for the cost gate, which spends its numbers while the run is still going. Which path sealed
a run is recorded in `sealed_by` — machine-owned, never yours to write.

**Reading the result** (this is judgement, and stays yours):

- `cost: $— (unpriced)` means no phase transcript resolved. Do **not** repair the appearance by
  hand-editing `cost_basis`, `cap_status` or `total_cost_usd` — the report deliberately renders
  `unverified — run unpriced` and names the `cap_gate_blind` phases. A run reported as priced
  without transcript pricing behind it is the failure this step exists to prevent.
- `cap: exceeded-undetected` has **two** causes, told apart by whether any phase carries
  `cap_gate_blind`. **With** blind phases, Step 3d-1b could not price them, they entered the gate as
  `$0`, and the gate genuinely failed — investigate. **Without** any, the overage landed on the run's
  LAST dispatch, where 3d-cap has nothing left to stop (point 3 requires a next dispatch), or the
  recipe has a single phase and no gate boundary at all. That second case is the shape of a
  pre-dispatch gate, not a malfunction: it means the recipe's cap is sized below what one phase
  costs. Fix the cap, not the gate.
- `total_cost_usd` and the cap legitimately disagree: the gate compares **phase** spend only, and
  orchestration overhead — routinely larger than the phases it wraps — sits outside it by design.
  Never fold overhead into the gate to "reconcile" them; that would silently re-tighten every
  existing recipe's cap.

Skipped entirely under `--dry-run` (nothing ran; consistent with "Do NOT run Step 5"). Under
`--resume`, sealing re-runs against the reassembled telemetry and is idempotent — the anchor never
moves, only the end of the window advances.

### Step 6 — Close the session (journal entry)

The final act of every run: dispatch the `session-recorder` agent to append one short entry to the
cumulative run journal `docs/plans/_journal.md`. This is the orchestrator's built-in closer — it
always runs (on every stack, every workflow), because it is wired here, not as a workflow phase.

```sdlc-contract
id: 6-journal
requires: agent_dispatch
pattern: session-recorder
cardinality: once-per-run
since: 2026-07-06
```

Dispatch a subagent **exactly as in 3c** — the dispatch mechanics live there and are not restated
here — with:
- agent: `session-recorder` (the neutral core agent; not a workflow phase, so it takes no
  `agents_per_phase` binding).
- model tier: `haiku`, resolved through 3b-3 like any other agent.
- `description`: `"Close SDLC session — journal entry for {task_slug}"`.
- `prompt` (per-call context): `task_slug`, `journal_path: docs/plans/_journal.md`,
  `telemetry_path: docs/plans/{task_slug}/_telemetry.json`, plus the 3b-1
  `handoff_write_workaround:` block when `CONTEXT.worktree_guard` is set (the journal sits under
  `docs/plans/`). When `CONTEXT.docs_repo.managed`, also pass
  `docs_repo: { worktree: "{CONTEXT.docs_repo.worktree}" }` (absolute path): the recorder then
  writes `docs/plans/{task_slug}/_note.md` and re-runs `land archive {task_slug}` instead of
  appending the journal (ADR-0044 D34). Step 5b's `finish` already archived the sealed run.

Rules:
- Runs on both normal and `--resume` completions (each close appends/refreshes its entry;
  same-day + same-slug entries are replaced in place, not duplicated).
- **Skipped entirely under `--dry-run`** (nothing ran — consistent with Step 5 / Step 5b).
- **Best-effort:** a recorder failure NEVER fails the pipeline (the run already succeeded). On
  failure, print `Journal: failed — {reason}` and continue to the final summary.
- On success, add `docs/plans/_journal.md` (docs_repo mode: the archived run path from the
  `JOURNAL:` line) to the final-summary **Artifacts** block and print the agent's returned
  `JOURNAL:` line.

### Step 6b — Docs repo handoff and land question

Runs whenever `CONTEXT.docs_repo.managed`, after Step 6: `land` refuses an unsealed run, and its
cleanup removes this worktree. Skipped under `--dry-run`.

1. **Close the stage.** When the run completed (not aborted or halted) and no `awaiting-decision`
   mark succeeded this run (a recipe with no documentation phase, a resume, an interruption between
   marks), run the mark below. A refusal is a `WARN: docs_repo mark refused: {error}` line. When
   this run made no `pr-open` mark and `docs/plans/{task_slug}/05-pr.md` has a `PR_URL:` line, or a
   `https://github.com/<owner>/<repo>/pull/N` URL whose `<owner>/<repo>` equals
   `gh repo view --json nameWithOwner` (never any other `/pull/N` in the body), first run `mark <branch> pr-open --pr <url> --json` (skip it when the
   stage is `setup`, where it is illegal) and add `--pr <url>` to the mark below. Skip this whole
   item after a rejected code push (the documentation phase's `PUSH_REJECTED` line), and print
   `⚠️ docs_repo: rejected code push — {PUSH_REJECTED}; push the branch, then /sdlc:land <branch>`
   before the handoff.
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> awaiting-decision --json
   ```
2. **Show the handoff**, as-is:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" status <branch> --handoff
   ```
3. **The land question**, only when an `awaiting-decision` mark succeeded, no mark was refused
   this run, and the handoff just shown lists no `Open run(s)` (`land` refuses an unsealed run;
   point at the handoff's next step instead, as `/sdlc:land` does). **Headless:** print the
   handoff's next-step command. **Interactive:** `AskUserQuestion`
   "Land `<branch>` now?" with **Land now** / **Later**. When Step 4's checks failed, QA reported
   failing tests, or security findings were left unremediated, name each one in the question and
   offer **Later** first. When the handoff's `## Where it stands` has a `Landing mode: pr (…)` line
   (ADR-0048), ask "Start landing `<branch>` through pull requests now?" instead and say that
   **Land now** merges the code PR at once if GitHub allows it, otherwise through auto-merge once
   the required reviews and checks pass; without branch protection nothing waits for review.
   With `Landing mode: pr-docs-first` (ADR-0049) ask the same question and say that **Land now**
   merges the docs PR first (the same way), then pins the docs submodule with one commit on the
   code PR and merges it; a code PR rejected later leaves its docs on the docs main branch.
   With `Landing mode: local`, say that **Land now** merges and pushes straight to the code base
   branch and the docs main branch, with no pull requests. When the handoff lists
   `Config warning:` lines, name each one in the question. Only one about `docs_repo.landing`
   changes the recommendation: the configured landing mode is not in effect, so recommend fixing
   `.sdlc/sdlc.local.yaml` before landing and offer **Later** first.
   **Later** → print the handoff's next-step command.
   **Land now** → take the main root: the first `worktree ` line of `git worktree list --porcelain`
   (run it alone and read that line). Then run `land` and the handoff each in its own subshell with
   that root as the cwd, so neither depends on this worktree, which `land`'s cleanup deletes.
   Add `--docs-only` to `land` exactly when the handoff's next step names
   `/sdlc:land <branch> --docs-only` (the code PR is already merged), as `/sdlc:land` does:
   ```bash
   (cd "<main root>" && node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" land <branch> [--docs-only] --json); (cd "<main root>" && node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" status <branch> --handoff)
   ```
   `land`'s result is the first output line that starts with `{`; everything after it is the
   handoff. With `error`, show it, and when `holder` is present (lock busy) show `holder.branch`,
   `holder.pid`, `holder.host`, `holder.started_at` and suggest `/sdlc:land <branch> --wait <sec>`;
   otherwise summarise `steps` and `stage` and list every `warnings` entry verbatim. Then print the
   handoff. When `stage` is `cleaned` and `warnings` has no `adopted worktree left in place` entry,
   tell the user this session's worktree is gone and that they continue from `<main root>`, naming
   that path; an adopted worktree stays where it is. In pr mode a result with a `waiting` field has
   not landed: name the PR it waits on (`waiting.kind`, `waiting.number`, `waiting.url`) and tell the
   user to run `/sdlc:land <branch>` from `<main root>` after it merges. Never poll or merge it.

---

## Base prompts per phase

These are the canonical prompts. Stack profiles add to them in two ways (3b-1): a foundation's
per-role `Stack expertise for <role>` block (ADR-0021), and any profile's `phase_prompts_injection`.

### business_analysis

```
Verify and consolidate requirements for this feature: $ARGUMENTS

Your primary job is NOT generating requirements from scratch. Requirements come from
BA/PO stakeholders. You must:

1. Read the brief and ALL referenced sources (Jira, Confluence, docs). For each
   requirement, track its source. Flag conflicts between sources.
2. Scan the codebase (Glob/Grep/Read) to find existing code related to this feature:
   models, controllers, migrations, API endpoints, tests, config.
3. Validate each requirement against the codebase:
   - Does this already exist (duplication)?
   - Is it compatible with current architecture?
   - What files/modules will be impacted?
   - What constraints does the codebase impose?
4. Build verifiable acceptance criteria tied to specific requirements.
5. Prepare a context package for the dev phase: existing patterns to follow,
   related code locations, codebase constraints.
6. List edge cases, open questions, and gaps where requirements don't address
   codebase realities.

Produce a deliverable that also includes:
- Functional requirements (3-7 bullets)
- User stories in Gherkin (Given/When/Then), 3-5 of them
- Data model sketch (entities, key fields, relationships)
- API contract sketch (endpoints, methods, payloads)

Read existing project docs and code as needed (Read, Glob, Grep tools).

Write the FULL detailed deliverable to: docs/plans/{task_slug}/01-business-analysis.md

RETURN ONLY a COMPACT summary (≤2K tokens):
- 3-5 sentence scope description
- Consolidated requirements with sources (one line each)
- Codebase impact: files affected, conflicts, gaps
- Verifiable acceptance criteria (one line each)
- Open questions (max 3)
- Estimated complexity: small / medium / large
```

### development_plan

```
Create an implementation plan for the feature based on the spec at:
docs/plans/{task_slug}/01-business-analysis.md

Step 1: If superpowers is available (no superpowers_unavailable flag),
invoke superpowers:using-superpowers to discover all available skills
and plugins.

Step 2: Read the spec thoroughly — requirements, acceptance criteria,
codebase impact analysis, context package for dev.

Step 3: Explore the codebase (Glob/Grep/Read) to understand existing
patterns, affected files, and constraints beyond what BA documented.

Step 4: Build a detailed implementation plan:
- Files to create (with purpose for each)
- Files to modify (what changes and why)
- Implementation order and dependencies between changes
- Design decisions with rationale
- Convention skills you will invoke during implementation: {convention_skills}
- Risks and edge cases the plan must handle

Follow project conventions found in CLAUDE.md and the active stack profile.

Write the plan to: docs/plans/{task_slug}/02-development-plan.md

RETURN ONLY a COMPACT summary (≤2K tokens):
- Planned files to create/modify (list)
- Key design decisions (3-5 bullets)
- Skills to invoke: [list]
- Risks: [list or "none"]
```

### development_implement

```
Implement the feature based on the APPROVED plan at:
docs/plans/{task_slug}/02-development-plan.md

The plan was reviewed and approved by the developer. Follow it closely.
If you encounter something the plan didn't anticipate, choose the most
conservative interpretation and note it in your summary.

Apply convention skills listed in the plan: {convention_skills}
Invoke them proactively — don't just "consider" them.

Follow project conventions found in CLAUDE.md and the active stack profile.

Write a detailed implementation summary to: docs/plans/{task_slug}/02-development.md
This file should include: list of files changed, key design decisions,
deviations from the approved plan (if any), and any blockers encountered.

RETURN ONLY a COMPACT summary (≤3K tokens):
- Files created (list)
- Files modified (list)
- 3-5 key decisions
- Deviations from plan: [list or "none"]
- Any blockers or open questions for the next phase
```

### review

```
Review the changes described in: docs/plans/{task_slug}/02-development.md
Scope and acceptance criteria: docs/plans/{task_slug}/01-business-analysis.md
Read the actual changed files via the file system; the diff is not in this prompt and any
copy of it would be stale. When loop_round below is 2 or later, this is a delta review: read
previous_findings (your last round's report) and fix_diff (what changed since that round), review
that diff, and say for each earlier finding whether it is resolved. For each wont_fix line, either
withdraw the finding (it then counts as closed — list it under "Withdrawn" with the developer's
reason) or raise it again with why the reason does not hold. Without previous_findings or fix_diff,
review the full change. Overwrite the report with this round's.

You are READ-ONLY on production code: report findings with file:line and a concrete
suggestion; the development phase applies them in the next round. Security is the
security phase's dimension, not yours.

Invoke every MANDATORY skill in your Stack expertise block for THIS round, in this
dispatch, before you write the report — a later round never inherits round 1's. One you
cannot invoke goes under BLOCKERS, and that round is not an approval.

Write the review report to the detailed_output_path below.

RETURN ONLY the compact summary exactly as your agent definition's "Return value" block
specifies. Its FINDINGS line is the machine contract the review loop judges (3-judge), and
its BLOCKERS line is read by 3d-2b: emit them verbatim, with explicit zeros when you find
nothing. Report every finding at its true severity; the policy, not you, decides which block.
```

### test

```
Write and run unit / integration tests for the changes described in:
docs/plans/{task_slug}/02-development.md
Acceptance criteria: docs/plans/{task_slug}/01-business-analysis.md

Read the actual changed files via the file system; do not rely on getting the diff in this prompt.

Build an AC → test-method table first: every acceptance criterion that the in-pipeline test
task can exercise gets a covering test, or a stated reason it has none (already covered —
name the test; needs a device / emulator / full app — the qa phase owns it). An AC with
neither is a gap to close before you return.

In-pipeline scope: fast, host-independent tests only (the Stack expertise block names the
task to run). Instrumentation / UI / on-device tests are the qa phase's or CI's.

🛑 HARD LIMIT: You have a maximum of 3 ATTEMPTS to fix a failing test's own code.
After attempt #3, STOP and report unresolved failures. Do NOT iterate further. A failure the
implementation causes is not yours to fix: report it and stop.

Write the test report, including its "AC traceability" section, to the detailed_output_path below.

RETURN ONLY the compact summary exactly as your agent definition's "Return value" block
specifies. Its TESTS and AC lines are judged by 3-judge (they decide whether development gets
another round), its ITERATIONS_USED and STATUS lines are read by 3d-2, its BLOCKERS line (if
any) by 3d-2b — emit them verbatim, with explicit zeros.
```

### qa

```
Write and run tests for the changes described in: docs/plans/{task_slug}/02-development.md

Read the actual changed files via the file system; do not rely on getting the diff in this prompt.

Aim for ≥80% coverage on new/modified code.

In-pipeline scope: run only FAST, host-independent verification — static checks (lint/format),
unit tests, and a compile-check. Slow or host-bound verification (full release builds, and
instrumentation / UI / on-device tests) is CI-deferred: note it as a follow-up for CI, do not run
it here. The active stack profile names the concrete tools.

Check the acceptance criteria in docs/plans/{task_slug}/01-business-analysis.md: count each one
your verification covers, waives with a stated reason, or leaves uncovered.

🛑 HARD LIMIT: You have a maximum of 3 ATTEMPTS to fix a failing test's own code.
After attempt #3, STOP and report unresolved failures. Do NOT iterate further. A failure the
implementation causes is not yours to fix: report it and stop.
This is non-negotiable — runaway iterations are the #1 cost incident.

Write detailed test report to: docs/plans/{task_slug}/03-qa.md

RETURN ONLY the compact summary exactly as your agent definition's "Return value" block
specifies. Its TESTS and AC lines are judged by 3-judge against the policy's qa.on_findings, its
ITERATIONS_USED and STATUS lines are read by 3d-2 — emit them verbatim, with explicit zeros.
```

### security

```
Review the changes described in: docs/plans/{task_slug}/02-development.md
Read the actual changed files via the file system.

Security-guidance plugin active this session: {CONTEXT.security_guidance_available ?? false}

Apply the platform security standard the active stack profile supplies — the
`Stack expertise for security-analyst` block above and/or a phase_prompts_injection — as
AUTHORITATIVE — e.g. MASVS/MASTG for mobile, whose full audit is the mandatory skill that
block names. If none was supplied, use this platform-neutral baseline:
- Secrets & credentials (hardcoded keys/tokens/passwords; secrets committed or logged)
- Authentication & session integrity (weak auth, missing MFA on sensitive ops, session leakage)
- Injection & input validation (untrusted input into any interpreter/query; unsafe deserialization)
- Data protection (sensitive data unencrypted at rest or in transit; weak/broken crypto; reused IV/nonce)
- Access control & authorization (missing checks, insecure direct object references, over-broad permissions)
- Security misconfiguration (debug/verbose modes shipped; exposed config; default credentials)
- Vulnerable dependencies (outdated pinned deps; check CVEs for critical libs)
- Logging & monitoring (secrets/PII in logs; missing audit on auth events)

You are READ-ONLY on production code. Do NOT edit implementation, tests, or
configuration — you have no Edit tool. Write ONLY your own report file below.
Applying fixes is the development agent's job: the gated `remediation` phase
dispatches it with your report whenever you report a finding at or above
{remediation_min_severity}.

For each finding at or above {remediation_min_severity}, write a remediation the
developer can apply without re-deriving your analysis: exact file, exact line, exact
change, every affected site on the path, and what to verify once applied.
Document the findings below it as recommendations — not for this run (Low/Info may go
briefly under "Out of scope") — and count every finding in ISSUES_FOUND at its true
severity, Low included.

Write detailed security report to: docs/plans/{task_slug}/04-security.md

RETURN ONLY a COMPACT summary (≤2K tokens), ending with these lines VERBATIM:
ISSUES_FOUND: critical=N high=N medium=N low=N
REMEDIATION_REQUIRED: [file:line for each finding at or above {remediation_min_severity}, max 10 items]
STATUS: clean | remediation-required | blocked

The ISSUES_FOUND line is a machine contract — the `remediation` gate parses it, and under
`security.mode: loop` 3-judge judges it every round. Emit explicit zeros when clean; never
omit the line.
```

`{remediation_min_severity}` is the `gate.min_severity` of the phase gated on `security` in
`CONTEXT.resolved_phases` (the policy already applied), written as words: `critical` → "Critical",
`high` → "Critical or High", `medium` → "Critical, High or Medium", `low` → "any severity". With
no gated phase, use "Critical or High".

### remediation

```
A prior reporting phase found issues at or above {remediation_min_severity}. Apply the fixes.

Read these reports — they are your specification:
{for each gate.after phase that reported findings: docs/plans/{task_slug}/0X-{phase}.md}

Apply ONLY the remediations for findings at or above {remediation_min_severity}. Each
report names the exact file, line, change, and affected sites — implement them as
specified. Do NOT re-litigate the analysis, do NOT fix findings below that severity, and
do NOT make unrelated changes: this pass runs after the main review loop closed, so keep
to what the reports prescribe — whatever review your change still gets is scoped to exactly this
diff. Keep the diff minimal and auditable.

If a prescribed remediation is wrong or infeasible, do NOT silently substitute your
own design — implement what you safely can, and report the disagreement as a blocker.

Write your remediation report to: docs/plans/{task_slug}/0X-remediation.md

RETURN ONLY a COMPACT summary (≤2K tokens):
- Remediations applied (file:line references)
- Remediations skipped, with reason
- Blockers (a prescribed fix you could not apply)
```

### documentation

```
Create a Pull Request for this feature.

Inputs: every prior phase output listed under inputs_available below — read each one that
exists. Typically:
- 01-business-analysis.md (scope)
- 02-development.md (implementation)
- the review report (final round's counts, any finding left open, and its Withdrawn section)
- the test report (including its "AC traceability" table)
- the qa report (tests / verification)
- the security report (security review) and the remediation report, if they ran

Use Bash with `gh pr create` (or the github MCP equivalent if available).

PR description must include:
- Summary (1 paragraph)
- What changed (bulleted, file-grouped)
- Testing notes (how to verify; acceptance-criteria coverage from the AC traceability table, when present)
- Security notes (any reviewed concerns)
- Known issues — when loop_record is set below, read it: a round answered `accept` is a known
  issue (its note), `update-ac` an acceptance-criterion change (its note), and a `cap`, `stall`
  or `unread` round answered or acted on as `continue` left findings open (name the report).
  Add the review report's withdrawn findings with their reasons. Omit the section when all are empty.
- Linked issue (if mentioned in $ARGUMENTS)

Follow project conventions in CLAUDE.md (commit message format, branch naming).

Write the final PR summary to: docs/plans/{task_slug}/05-pr.md

RETURN: PR URL + 1-paragraph release-notes blurb suitable for changelog. When the per-call
context carries docs_repo_rules, also return the line DOCS_COMMIT: <sha|none>.
```

**After the documentation phase returns, in docs repo mode** (`CONTEXT.docs_repo.managed`), run
these marks only once that unit's 3d-3 checkpoint is written, so a docs phase retried after a 3e
failure marks once, after the attempt that completed. `--resume` re-enters the documentation phase
only when its checkpoint was never written; it then marks as below, and a `docs-committed` or
`pr-open` mark at or behind the branch's current stage is an idempotent success that still records
`--run` / `--pr`. A crash after the checkpoint but before these marks is closed by Step 6b item 1.
In this order (`--json` on each):

1. Only when `DOCS_COMMIT` is a sha:
   `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> docs-committed --json`
2. Only when a PR URL came back (also with `PR_STATE: MERGED`, which records the merged PR). A
   `PR_URL: null` is no URL: never pass it as `--pr`.
   `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> pr-open --pr <url> --json`
3. `node "${CLAUDE_PLUGIN_ROOT}/tools/land/cli.mjs" mark <branch> awaiting-decision --json`

When the document-writer returns a `PUSH_REJECTED: <reason>` line (a rejected code push; it comes
with the open PR's `PR_URL`), run marks 1 and 2 but no `awaiting-decision` mark this run: the PR
does not carry this run's code. Record the reason for Step 6b.

A mark that exits non-zero is a `WARN: docs_repo mark refused: {error}` line, never a phase or
pipeline failure; stop marking (Step 6b still shows the handoff but asks no land question). Record
the last stage marked for Step 5.

---

## Hard rules for the orchestrator

You **never**:
- Read or write project source files directly. Delegate to agents.
- Run more than the post-pipeline checks via Bash. Delegate to agents.
- Skip phases except per Step 0c skip-rules.
- Continue past a failed phase validation without user input.
- Decide a loop from an agent's verdict words, or compute a round, a threshold or a stall
  yourself. 3-judge's command decides every judged round.
- Modify files inside `{PLUGIN_CACHE_ROOT}/**`.
- Run a land CLI verb outside Step 2 items 2b/2c, the documentation-phase marks and Step 6b, or
  `land` without a **Land now** answer.

You **always**:
- Use file paths under `docs/plans/{task_slug}/` for inter-phase data.
- Pass agents COMPACT prompts. Never inline a previous phase's full output.
- Save telemetry, even if the pipeline is aborted (with `aborted_at_phase` field).
- Print final summary to the user, even on partial completion.

**`sdlc-contract` blocks are not instructions.** Fenced blocks whose info string is
`sdlc-contract` describe, for a machine, the observable trace a mandated step leaves in
the session transcript. They are read by `sdlc-lint compliance` after the fact; they are
never executed, never a substitute for the prose beside them, and nothing in a run depends
on them. Ignore them while running the pipeline. When you change a step that carries one,
change its contract in the same edit — that adjacency is the whole reason they live here.

### Prompt-caching discipline

The Step 3b-1 prompt layout (stable prefix → per-call CONTEXT trailer) exists so that the cacheable portion of each agent invocation stays byte-identical across runs of the same phase. Violations defeat caching and inflate cost.

Hard rules:

- The stable prefix MUST contain ZERO references to `task_slug`, ISO timestamps, run UUIDs, or any per-call value. All such values live in the trailer.
- The stable prefix's `convention_skills` list MUST be sorted deterministically — never insertion-ordered.
- The `role_expertise_block` and `skills_block` (3b-1a) are pasted VERBATIM from `EFFECTIVE_PROFILE.prompt_blocks[agent]` — never hand-rendered — and OMITTED entirely when `null`; never emit an empty header. They are invalidated only by edits to a manifest's `role_expertise`, to `sdlc.local.yaml`, or by install/uninstall of a referenced skill's plugin, which is acceptable.
- The `sdlc_lessons_block` (3b-1b) is the VERBATIM contents of
  `.sdlc/sdlc-lessons.md`, read ONCE at session start, byte-identical across
  all phases, and OMITTED entirely (no header) when the file is absent or
  empty. Never splice it into the per-call trailer, and never re-read it per
  phase. It is invalidated only by an edit to that file — acceptable.
- The stable prefix's `phase_prompts_injection` MUST be concatenated in a deterministic order (alphabetical by source plugin name) to keep multi-plugin merges byte-stable.
- Do NOT splice user-supplied free text (e.g. raw `$ARGUMENTS`) into the stable prefix. `$ARGUMENTS` belongs in `_brief.md`, which the agent reads via the inputs list.
- When adding new phase guidance, prefer extending the agent's `.md` body (truly stable system prompt) over enriching the orchestrator's prefix.

---

## Failure modes and recovery

| Failure | Behavior |
|---|---|
| `manifest.yaml` parse error | Skip that profile, log warning, continue with others. |
| No matching profile | Fall back to vanilla. |
| Agent does not exist (referenced in profile) | Halt. Print error: `Agent '{name}' referenced by {profile} not installed`. |
| Agent fails (exception in subagent) | Mark phase as failed in telemetry. Ask user: retry / skip / abort. |
| Post-pipeline check fails | Report; do not retry. The user decides next steps. |
| `mcp__skills__list_skills` unavailable | Use FS fallback: check `{PLUGIN_CACHE_ROOT}/**/{plugin}/**/skills/{skill}/SKILL.md` exists. |
| Token budget exceeded | Halt at next phase boundary. Report partial telemetry. |
