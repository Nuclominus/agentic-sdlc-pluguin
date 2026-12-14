---
plugin: sdlc
kind: core
enriches_aspect: null
dependency: null
---

# sdlc

## Responsibility

Universal SDLC orchestrator with stack provider auto-discovery. Owns the pipeline; plugins
register themselves via `manifest.yaml` profiles (`kind: foundation | framework`). Since
[[decisions/ADR-0021-agents-live-in-the-core-foundations-carry-expertise]] it owns the **whole**
cost-tiered agent roster — `business-analyst` (Opus), `developer`, `reviewer`, `tester`,
`qa-engineer` (all Sonnet, the test/QA roles with a 3-attempt iteration cap), `security-analyst`
(Opus), `document-writer` (Haiku), plus the on-demand `debugger`, `devops`, `cicd` and
`aar-analyst` — and `plugins/sdlc/manifest.yaml` is the only manifest that binds a phase to an
agent. A foundation contributes `role_expertise` instead; the resolver merges it and pre-renders
`profile.prompt_blocks[agent]`, which the orchestrator pastes verbatim into the phase prompt's
stable prefix, and `resolve/cli.mjs expertise --role <name>` prints the same blocks for an agent
invoked outside the pipeline. Step 0 runs `resolve/cli.mjs plan --json --digest` (#266): a plan
that fits prints whole; a larger one goes to a per-run private `plan_file` and the orchestrator
reads each agent's blocks at dispatch with `resolve/cli.mjs block`, keeping the start window at one
resolve call ([[decisions/ADR-0019-the-run-start-is-one-command]]). `resolve/cli.mjs deps` is `/sdlc:doctor`'s entry to the same
dependency preflight, read-only (no stamp, no enforcement), plus a per-catalog report for
`kind: skill-catalog` dependencies (`resolve/catalogs.mjs`, ADR-0036). The run seal
(`run/finish.mjs`) also audits every catalog `Skill` call against the static role matrix
(`usage/skill-scope.mjs`, [[decisions/ADR-0037-off-matrix-skill-use-is-audited-not-blocked]]). The
compliance contract `3b-1a-skill-scope` and the AAR's scope-leak finding read that audit, and it
never blocks. Slash command: `/sdlc:start "<feature>"`. A run is recipe × **orchestration policy**
([[decisions/ADR-0045-orchestration-policies]], #281): the recipe picks the phases, the policy
(`--policy=NAME` → `active_policy` → `standard`, from `policies/` or `.sdlc/sdlc-policies/`) sets how
control passes between them, resolved by `resolve/policy.mjs` into `plan.policy` and enforced at run
time by `run/loop.mjs` (`run/cli.mjs loop` / `delta`). The core ships two policies: `standard`, which
sets nothing, and the strict `goal` (`/sdlc:start --policy=goal`, ADR-0045 PR-3). `goal` requires
`review` and `test`, so it refuses on core `default` and runs on the Android recipes at a ×2 cap.
`/sdlc:report` breaks runs down by policy. The local run journal names any policy that is not
`standard`; in docs_repo mode the archived `run.md` carries `policy` (`null` for `standard`). Ships its own vanilla `manifest.yaml`
(`kind: foundation`, `priority: 0`) as the always-matching fallback profile when no specialized
foundation claims the project, but the core pipeline logic itself never forks per stack — it
reads whichever foundation manifest wins. Beyond the phase agents it ships `session-recorder`,
a built-in run closer dispatched at orchestrator Step 6 that appends a short entry to the cumulative
run journal `docs/plans/_journal.md` (elapsed time measured via a real Step 2 clock, not estimated).
In docs-repo mode it writes the note to `docs/plans/<slug>/_note.md` instead and re-archives the run,
so the note lands in the archived `run.md`; no journal file is appended
([[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] D34).
Its orchestrator prompt template carries a **read-discipline contract** in the cache-stable prefix
(Track E2, [[decisions/ADR-0008-read-discipline-contract]]) — surgical reads, no repeat reads, terse
tool output — enforced at CI time by the `read-discipline` verb of `tools/sdlc-lint` (part of `all`).
Every runtime path it reads resolves from the **running install** — the three roots
(`SDLC_PLUGIN_ROOT` / `PLUGIN_CACHE_ROOT` / `CONFIG_DIR`) defined in `plugins/sdlc/PLUGIN-PATHS.md`
and computed in orchestrator Step 0, never a literal `~`
([[decisions/ADR-0009-plugin-root-resolution]], issue #70) — guarded by the `plugin-paths` lint verb.
Guarded phases run a **self-healing micro-loop** (Track G1,
[[decisions/ADR-0010-self-healing-micro-loop]]): after the phase, the active profile's compile/lint
`heal_checks` run; a failure re-dispatches the phase's own agent with the tool output (≤2 attempts),
with an orchestrator-side pre-existing-breakage guard that classifies out-of-scope failures at zero
attempt cost. Heal outcomes (`heal_attempts_used`/`heal_status`) land in checkpoints, telemetry, AAR
metrics, and the HTML report. Phase agents hand off through two channels:
- a compact summary, whose machine lines the orchestrator parses;
- a mandatory `detailed_output_path` file that later phases read.

The orchestrator reads these summary lines:
- the count lines `FINDINGS` (review), `TESTS` + `AC` (test, qa) and `ISSUES_FOUND` (security)
  are judged against `plan.policy` by `run/cli.mjs loop`, which decides every loop round and
  records it in `.checkpoint/_loops.json` → `_telemetry.json` `loop_rounds` (ADR-0045, PR-2);
- `ITERATIONS_USED` / `STATUS` record the agents' own 3-attempt cap on fixing a test's code, for
  both `qa` and `test`;
- `BLOCKERS` from any phase lands in `phases[].blockers` (#244);
- `WONT_FIX` from development is forwarded to the reviewer, who withdraws or re-raises it.

Every MANDATORY skill in a role's expertise block runs again on each loop round; one the role
cannot invoke is a blocker, never a silent skip.

Step 0c skip-rules and recipe auto-selection read the diff against the working tree. A size they
cannot know (empty diff, binaries, too many untracked files) never drops a phase or picks a
smaller recipe. Withheld rules are printed, not silent
([[decisions/ADR-0040-an-empty-diff-is-size-unknown]], #246).

Re-entering an agent that already returned is capped (3c-crash, #254): at most two `SendMessage`
reworks, only while its carried prefix is under ~100k tokens, never across a human approval gate —
otherwise a fresh agent starts from the plan and phase report. A run started from
`.claude/worktrees/<name>` whose `docs/plans` resolves outside the worktree enters **worktree guard
mode** (Step 2 item 2a; the resolver computes the flag as `plan.worktree_guard` since #266): the orchestrator writes `docs/plans` files itself, including the
`=== DELIVERABLE ===` of Bash-less agents, and every phase trailer carries a
`handoff_write_workaround:` block. In docs-repo mode this guard never fires: `docs/plans` must be a
plain git-ignored directory inside the task worktree, and the resolver halts otherwise (ADR-0044
D13, D31).

A run can start from a structured brief instead of one line (#258,
[[decisions/ADR-0042-brief-intake-is-a-standalone-skill-not-an-agent]]). `/sdlc:brief` interviews
the user and writes `docs/briefs/<slug>.md`. `/sdlc:start --brief=<path>` then takes `task_slug`,
`narrative_language` and the recipe-match text from the brief's frontmatter (`plan.brief`) and copies
the file to `_brief.md`. The resolver halts on `--brief` combined with a description or `--resume`,
and on a slug whose workspace already holds checkpoints.

Questions about the project go to `/sdlc:ask-me` (#260,
[[decisions/ADR-0043-project-qa-is-a-skill-fronting-a-read-only-researcher-agent]]). The `sdlc:ask`
skill clarifies, fans out one to three read-only `project-researcher` agents (Structure / Rationale /
Behavior), and writes one sourced answer. The researcher's read-only rights are enforced by the
`researcher-readonly-guard.sh` PreToolUse hook, keyed on `agent_type`. It allows only a strict
character set, read-only git/gh verbs and the expertise bootstrap, and it denies the researcher
outright without jq.

Headless automation gates on `_telemetry.json` state
(`aborted_at_phase`), never on printed output or the exit code — the SKILL.md is a prompt and can
control neither, a constraint stated in Step 0a-1 and enforced doc-wide by sdlc-lint.

## Key files
- `plugins/sdlc/manifest.yaml`
- `plugins/sdlc/.claude-plugin/plugin.json`
- `plugins/sdlc/agents/` (the entire roster — the only `agents/` directory in the marketplace)
- `plugins/sdlc/agents/session-recorder.md`
- `plugins/sdlc/config/agent-migrations.json` + `plugins/sdlc/tools/migrate/` (the rename data
  `/sdlc:doctor` applies to a project's own config; never read at runtime)
- `plugins/sdlc/PLUGIN-PATHS.md` (path-resolution contract; orchestrator Step 0 resolves it)
- `plugins/sdlc/skills/pipeline-orchestrator/SKILL.md` (Step 0 roots, Step 2 clock, Step 5 timing, Step 6 close)
- `plugins/sdlc/config/models.json` (model registry — the single source of truth for `tag → model_id`
  and per-MTok pricing; bare tag = current generation, suffixed tag = superseded pin)
- `plugins/sdlc/tools/usage/` (transcript-derived pricing; `enrich` is the authoritative cost path,
  and it self-recovers the session from the run's `agent_id`s — never from the cwd)
- `plugins/sdlc/tools/report/` (HTML run report; refuses to render a cap verdict on an unpriced run)
- `plugins/sdlc/tools/rollup/` (`/sdlc:report`, the cross-run rollup: totals, by model, by phase and
  by policy, with the loop-round distribution from `loop_rounds`; a run with no `policy` counts as
  `standard`)
- `plugins/sdlc/tools/run/` (`finish` — seals a run in one call: machine clock, enrichment, report;
  the orchestrator's whole Step 5b, see [[decisions/ADR-0014-the-run-tail-is-one-command]]; `loop` /
  `delta` — judge a policy loop round and prepare delta-review input, see
  [[decisions/ADR-0045-orchestration-policies]])
- `plugins/sdlc/tools/resolve/digest.mjs` (`plan --digest`, `block`, `digest --from`) and
  `plugins/sdlc/tools/resolve/guard.mjs` (the worktree-guard check)
- `plugins/sdlc/tools/resolve/policy.mjs` + `schemas/policy.schema.json` + `plugins/sdlc/policies/`
  (orchestration policies, ADR-0045: `standard.yaml`, `goal.yaml`)
- `plugins/sdlc/tools/resolve/brief.mjs` (`readBrief` / `briefArgs`, the `--brief` contract) and
  `plugins/sdlc/skills/brief/SKILL.md` (the intake interview)
- `plugins/sdlc/skills/ask/SKILL.md` + `plugins/sdlc/agents/project-researcher.md` (project Q&A) and
  `plugins/sdlc/hooks/researcher-readonly-guard.sh` (its read-only guard)
- `plugins/sdlc/tools/land/` (docs-repo mode: per-branch state machine, global merge lock,
  `docs_repo` config, verb dispatcher; every verb is implemented, `status` with the per-branch
  handoff and `gh` PR state, and `/sdlc:land` (`commands/land.md`) is the user-facing command;
  the orchestrator and document-writer drive it from the run plan's `docs_repo` field; `archive`
  publishes the whole sealed run dir to the docs repo's `runs_archive` and `migrate-runs` moves the
  legacy layout and rewrites the links into it, `links.mjs` (see
  [[decisions/ADR-0047-archive-the-whole-run-dir]]); `/sdlc:report` and `/sdlc:aar` also read that archive, deduplicated by slug and start
  time, see [[architecture/docs-repo-worktrees]])
- `tools/sdlc-lint/lib/read-discipline.mjs`
- `tools/sdlc-lint/lib/plugin-paths.mjs`

## Cost record — what the artifacts promise

`_telemetry.json` is the run's machine record, and two of its fields carry a trust condition worth
knowing before reading any report:

- `cap_status` is written by the in-run gate, which prices an unresolvable phase at `$0` and flags it
  `cap_gate_blind`. It only becomes a **verdict** once Step 5b's transcript enrichment has re-priced
  the phases (`cost_basis: "transcript"`). Until then the report shows `unverified — run unpriced`
  rather than `within` — see [[decisions/ADR-0012-unpriced-runs-must-not-render-a-cap-verdict]].
- `started_at` / `completed_at` are reconciled at enrichment against the machine anchor
  `.checkpoint/_started_at`; `wall_clock_seconds` is the anchor's own arithmetic and is authoritative
  ([[decisions/ADR-0007-overhead-window-authoritative-anchor]]).
- `orchestration_overhead` (main loop + nested subagents) is bounded to that same window, per turn,
  and sibling runs' phase agents are excluded by id — so runs chained in one session do not re-bill
  each other. `orchestration_overhead.window.source` says whether it was windowed at all
  ([[decisions/ADR-0041-nested-subagents-share-the-run-window]]).
- `cost_usd` is only as current as `config/models.json`. A tier whose `model_id` lags the model
  actually serving sessions prices every phase on that tier to `null` — silently, because enrichment
  reports it as a missing transcript (open follow-up from #137). When a new model generation ships,
  repoint the tier in the registry first; twice now (#137, and the July `opus` repoint) that was the
  whole fix.

## Decisions
- [[decisions/ADR-0001-stack-provider-pattern]]
- [[decisions/ADR-0003-session-recorder-run-journal]]
- [[decisions/ADR-0009-plugin-root-resolution]]
- [[decisions/ADR-0010-self-healing-micro-loop]]
- [[decisions/ADR-0012-unpriced-runs-must-not-render-a-cap-verdict]]
- [[decisions/ADR-0042-brief-intake-is-a-standalone-skill-not-an-agent]]
- [[decisions/ADR-0043-project-qa-is-a-skill-fronting-a-read-only-researcher-agent]]
- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]
- [[decisions/ADR-0048-pr-landing-mode]]
- [[decisions/ADR-0049-pr-docs-first-landing-mode]]

## Change history
_Backlinks from `changes/` accumulate here._
