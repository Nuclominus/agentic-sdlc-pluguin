# Harness audit — SDLC pipeline vs. Claude Opus 5.5 / Sonnet 5.5

- **Date:** 2026-12-14, `develop` at `559fc3d`, run as `/claude-api harness-audit`.
- **Revision 2:** merges a second, independent audit of the same repository. Every claim it added was
  re-checked against the current files before it entered this report; line numbers here are from
  `develop`, not from that report's checkout (it cited e.g. `SKILL.md:1323` for what is `:1256` here).
- **Status:** the proposed diff below was applied on branch `fix/harness-audit-5-5`; every
  `measure` and `flag` item is still open. The PR review then refined M-1 to per-role limits
  (8000 chars for ≤2K-token roles, 12000 for `developer`), bounded M-5's stdin read, extended
  M-11 to `rules/enforcement.md`, `README.md` and `rules/INDEX.md`, and recorded M-12 as ADR-0052;
  the diff below is the first version.

## Assumptions

- **Project root / scope:** `/Users/roman/Developer/Agentic-SDLC-Pluguin`, whole repository. Other
  checkouts under `.worktrees/` and `.claude/worktrees/` are other branches and were not audited.
- **What the harness is.** No code here calls the Messages API. The harness is a Claude Code plugin:
  the `pipeline-orchestrator` skill (main session) dispatches 13 agents in `plugins/sdlc/agents/` via
  the `Agent` tool; recipes, policies, hooks and the model registry shape what they see and may do.
  Request settings are the agents' `model:` / `effort:` frontmatter plus what Claude Code sends.
- **Target models** (each agent is audited against the model it pins, via
  `plugins/sdlc/config/models/claude.yaml`): `opus` → `claude-opus-5-5` (orchestrator in the main
  session, business-analyst, security-analyst); `sonnet` → `claude-sonnet-5-5` (developer, tester,
  qa-engineer, reviewer, debugger, cicd, devops, aar-analyst, project-researcher); `haiku` →
  `claude-haiku-4-5-20251001` (document-writer, session-recorder).
- **Other provider.** The Antigravity host package (`plugins/sdlc/hosts/antigravity`,
  `config/models/antigravity.yaml`) targets Gemini and was not audited. The one hunk that touches it
  (M-1) only keeps its copy of the orchestrator's handoff contract identical to the Claude copy
  (one source of truth, ADR-0029); it makes no claim about Gemini behaviour.
- **Git history skipped:** git 2.33 (the audit needs ≥ 2.45) and `.git/config` sets
  `extensions.worktreeconfig`. Provenance comes from ADRs and change notes in `.brain/`, file
  comments and `CHANGELOG.md`.
- **Logs:** one real run on 5.5 (`docs/plans/investigate-google-artemis-integration/_telemetry.json`:
  `analysis` recipe, BA on `claude-opus-5-5`, $1.07 total against a $4.25 cap) and four bench runs
  (`bench/results/*.json`) on `claude-opus-4-8` / `claude-opus-5` / `claude-sonnet-5`. Counts only.
  Usage is already accounted per billing class from transcripts (`plugins/sdlc/tools/usage`,
  ADR-0005) — a strength; "no token accounting" does not apply.
- **Transcripts:** none of real runs are kept (the `.jsonl` under `tools/sdlc-lint/fixtures/` are
  synthetic), so none were read.
- Env, credential and key files, coding agents' settings files and MCP server entries were not
  audited, and any search match in them was discarded, so check any setting or model ID kept only
  there.
- **Deviations from the audit's own rules, disclosed:** one `git apply --check` (check only) before
  switching to `patch --dry-run`; the edited copy of `android-cli-check.sh` and its edited test were
  run in a scratch copy (all 8 cases pass). Nothing else in the project was executed.
- The prompt text itself is `/claude-api prompt-audit`'s job, not this report's.

## Summary

1. **Effort is carried over, never swept on 5.5.** ADR-0035/0038 moved the tiers and kept every
   `effort:`. Opus 5.5 defaults to `medium`, thinks more per turn than Opus 5 at the same level and
   at `medium` beats Opus 5 at `high`; Sonnet 5.5's levels are recalibrated. BA, security-analyst
   and debugger still run `high`.
2. **Every cap predates 5.5.** Cost caps (`default` $16, `android-feature` $19.75, …), heal
   attempts, review/test rounds, the 3-attempt test cap and the dry-run baselines were sized on
   Opus 4.8/5 and Sonnet 5 or never measured. The registry marks its baselines PROVISIONAL; the
   recipes' caps are not marked.
3. **Several messages tell the model something the harness does not do.** The compact-handoff check
   counts characters against a token budget (≈4× too strict; bench runs show "violations" inside the
   budget); the failure table names a token budget that does not exist; `validate-kotlin.sh` says
   "HOOK BLOCKED" after a write that already landed and prescribes Kermit where the rules say "the
   project's logger"; two denials send the agent to an operator who is absent in sub-agents and
   headless runs.

**Counts per group:** H1 — 3 · H2 — 3 · H3 — 8 · H4 — 6 · prompt-audit Group 4 — 3 · Worth adding — 0.
Confidence: High 2 · Medium 15 · Low 6. Tags: Mis-calibrated sub-agents, Verification rituals,
Fixed process guidance.

**Component inventory**

- Loop: orchestrator phase sequence + `loop:` review rounds (§3-loop), heal loop (`heal.max_attempts`), cost-cap gate (§3d-cap), headless abort paths, human plan-approval gate.
- Caps: recipe `caps.max_total_cost_usd` (sdlc + android-foundation recipes); policy `max_rounds` / `cost_cap_multiplier` (`policies/goal.yaml`); prose 3-attempt cap (tester, qa-engineer); developer "one attempt" compile rule.
- Sub-agents: 13 roles; none has the `Agent` tool, so nested spawning is impossible by construction; `/sdlc:ask` fans out 1–3 researchers; `/sdlc:batch` runs worktree pipelines in parallel.
- Injected text: per-call Stack expertise block, CONTEXT trailer, `loop_findings` on loop rounds, `loop_round` / `heal_attempt` lines.
- Hand-off: compact summary (≤2–3K tokens) + files under `docs/plans/<slug>/`.
- Hooks: PreToolUse `enforce-agent-model`, `pre-commit-guard`, `researcher-readonly-guard`, `guard-paths`, `config-protection`, `git-guard`; PostToolUse `kotlin-guard` → `validate-kotlin`; SubagentStop `post-implement-check`; Stop `seal-run`, `format-on-stop`; SessionStart `android-cli-check`.
- Request settings: agent `model:` / `effort:`; registry tiers; `timeout: 600000` on heal/seal Bash calls.
- Context: compaction is Claude Code's own; resume via checkpoints and `run/reentry.mjs`.

## Findings

### High

**H-1 · Opus-tier `effort: high` carried over from Opus 5**
- Location: `plugins/sdlc/agents/business-analyst.md:17`, `plugins/sdlc/agents/security-analyst.md:16`
- Pattern: H3 — `effort` carried over from the previous model.
- Assumption: a level name means the same thinking depth on every model.
- Tuned for: Opus 5 (ADR-0035 kept the values; the effort tiering predates 5.5, `CHANGELOG.md:1627`).
- Why: Opus 5.5's default is `medium`; at a given level it thinks more than Opus 5, and at `medium`
  it matched or beat Opus 5 at `high` on coding and knowledge work.
- Action: `measure` — sweep `low`/`medium`/`high`, start at `medium`; metric: cost per completed
  phase plus phase quality (for security-analyst, recall of seeded findings — a safety reviewer is
  tuned, never removed). No hunk.

**H-2 · Sonnet-tier effort values carried over from Sonnet 5**
- Location: `developer.md:18`, `tester.md:22`, `qa-engineer.md:20`, `reviewer.md:21`, `debugger.md:5`, `cicd.md:5`, `devops.md:5`, `aar-analyst.md:5`, `project-researcher.md:5` (all under `plugins/sdlc/agents/`)
- Pattern: H3 — `effort` carried over. Tuned for: Sonnet 5 (ADR-0038; ADR-0043 for project-researcher).
- Why: Sonnet 5.5's levels are recalibrated; `medium` is the documented start for agentic coding, so
  the developer/tester values are a sensible but unmeasured start; debugger at `high` is the outlier.
- Action: `measure` — per-role sweep (debugger: `medium` vs `high` first). No hunk.

### Medium

**M-1 · Compact-handoff check counts characters against a token budget**
- Location: `plugins/sdlc/skills/pipeline-orchestrator/SKILL.md:1256`; copy in `plugins/sdlc/hosts/antigravity/overlays/pipeline-orchestrator/3d-1.md:21`
- Evidence: agents are told "≤2K tokens" / "≤3K tokens" (`developer.md:127`, `reviewer.md:162`, …); the check flags `> 3000 chars` (~750 tokens) while calling it "≈ 3K-token target". Bench runs `a-2` and `b-1` recorded `compact_handoff_violation: true` at 5100 and 6100 chars (~1.3–1.5K tokens), inside the stated budget.
- Pattern: H4 — told vs. does. Tuned for: unknown.
- Action: `rewrite` — 12000 chars (≈ 3K tokens at ~4 chars/token). The second audit left this as a
  `flag` ("intent unclear"); the check's own parenthesis names the token target, so the char figure
  is the slip. Hunk: mechanical (telemetry flag + WARN line).

**M-2 · Failure table names a "token budget" that does not exist**
- Location: `SKILL.md:2514`
- Evidence: no token budget exists in recipes, policies or tools; the gate is the USD cost cap
  (§3d-cap), which asks (interactive), aborts (headless) or stops healing.
- Pattern: H4. Action: `rewrite` the row. Hunk: behavioral (low risk).

**M-3 · `--no-verify` denial sends the agent to an operator**
- Location: `plugins/sdlc/hooks/pre-commit-guard.sh:55-56`
- Pattern: H3 — denial mentions approval nobody can give in time (sub-agents; headless runs,
  `SKILL.md:1111`).
- Action: `rewrite` — keep forbidding the bypass; fix what the hook reports or leave the commit undone
  and report it under BLOCKERS (the hand-off contract the pipeline already has). Guard unchanged.
  `tests/test-pre-commit-guard.sh` checks exit codes only. Hunk: behavioral.

**M-4 · Lint-config denial tells a sub-agent to restart the run or ask the operator**
- Location: `plugins/android-foundation/hooks/config-protection.sh:124-125`
- Why: a sub-agent cannot restart the run, and no operator is there headless.
- Action: `rewrite` — fix the flagged code (the policy intent the message itself states); name a
  needed config change under BLOCKERS, since the brief must say so before the edit is allowed. Guard
  unchanged; tests check exit codes only. Hunk: behavioral.

**M-5 · SessionStart advisory re-injected on resume**
- Location: `plugins/android-foundation/hooks/android-cli-check.sh:7`
- Pattern: H4 — start/resume code injecting text already in the conversation (SessionStart stdout
  becomes context on every `source`; the hook never reads it).
- Action: `rewrite` — skip on `source: resume` (`compact`/`clear` still get it). Reads stdin only
  when it is not a TTY, so the existing tests cannot hang; the test gains a `resume` and a `compact`
  case. Hunk: behavioral (small).

**M-6 · Cost caps sized on pre-5.5 phase costs**
- Location: `plugins/sdlc/workflows/default.yaml:15` ($16.00), `plugins/android-foundation/workflows/android-feature.yaml:21` ($19.75), `android-bugfix.yaml:18` ($16.00), `android-debug.yaml:21` ($11.00), other recipes' `caps:`
- Pattern: H3 cap row / class 3. Tuned for: per-phase p90 from Opus 4.8/5 + Sonnet 5 runs.
- Why: 5.5 is cheaper per token and per task, so the caps are probably loose rather than harmful.
- Action: `measure` — re-derive per-phase p90 from 5.5 runs; until then mark the caps PROVISIONAL
  as the registry already does. No new value.

**M-7 · Dry-run estimation baselines are 5-generation token shapes**
- Location: `plugins/sdlc/config/models/claude.yaml:50-55` (already marked PROVISIONAL)
- Pattern: prompt-audit Group 4. Action: `measure` from real 5.5 transcripts.

**M-8 · 3-attempt test-fix cap lives only in prose**
- Location: `plugins/sdlc/agents/qa-engineer.md:31`, `plugins/sdlc/agents/tester.md:34`
- Pattern: H3 cap row; H2 (a ceiling belongs in code). Tuned for: pre-5.5 cost incidents.
- Action: `measure` — attempts per test phase and `incomplete-blocked` rate on Sonnet 5.5; if the
  ceiling must hold, enforce it in code (a hook or turn limit), not prose.

**M-9 · Heal attempts and loop rounds have no recorded measurement**
- Location: `default.yaml:21,24,31` and the android recipes (`heal.max_attempts: 2`); `android-feature.yaml:30`, `android-bugfix.yaml:26` (`max_rounds: 3`), `android-debug.yaml:30` (`2`); `policies/goal.yaml:5-24` (5/3/3; `:23` says "an estimate until measured").
- Pattern: class 3. Action: `measure` — rounds per loop, heal attempts used, share of runs that hit a
  limit, on 5.5.

**M-10 · Goal policy loops a same-tier reviewer until no Low finding is open**
- Location: `plugins/sdlc/policies/goal.yaml:5-7`; reviewer and developer both on `sonnet`
- Pattern: H1 reviewer row; H2 verification.
- Why `measure`, not `remove`: the review runs once per round on the finished diff against written
  hard rejects and acceptance criteria (keep list, item 5), and the policy is opt-in.
- Action: `measure` — findings per round by severity, share of round-2+ Low findings that change
  behaviour, cost per completed goal run.

**M-11 · `validate-kotlin.sh` claims to block and prescribes a specific logger**
- Location: `plugins/android-foundation/hooks/validate-kotlin.sh:26,30,34,44`; `plugins/android-foundation/rules/workflow.md:47`
- Evidence: it runs as PostToolUse (via `kotlin-guard.sh`), so the edit has already landed, yet it
  prints "HOOK BLOCKED" and `workflow.md` says it "blocks … at write time". It says "use Kermit
  Logger", while `rules/snippets/non-negotiable.md:11` says the logger is project-detected, not
  mandated, and `manifest.yaml:269` says "the project's logging library". On a Timber project the
  model may add Kermit.
- Pattern: H4 told vs. does + H3 denial wording. Tuned for: unknown.
- Action: `rewrite` the messages ("the edit was applied … fix before you hand back"; "the project's
  logger (Kermit's Logger if present)") and the rule sentence. The check itself is unchanged (keep
  list, item 2). Hunk: behavioral.

**M-12 · Mandatory verification skill on the BA hand-off**
- Location: `plugins/android-foundation/manifest.yaml:255` — `superpowers:verification-before-completion`, "before the analysis handoff"
- Pattern: H2 — verification with no criteria of its own. Tuned for: the ADR-0036/0037 skill matrix
  (September 2026, Opus 5 tier).
- Why: the skill exists to run a command before claiming success; a requirements document has no
  command to run, so this is a re-read without criteria. The Opus 5.5 section says to re-test Opus
  5-era over-verification instructions. The developer's equivalent (`manifest.yaml:281`) stays — the
  Sonnet 5.5 section asks for a real check before reporting code done.
- Action: `remove` (one line). Hunk: behavioral.

**M-13 · Developer compiles once and must not iterate**
- Location: `plugins/sdlc/agents/developer.md:74`, `plugins/android-foundation/manifest.yaml:272`, `plugins/android-foundation/rules/workflow.md:45`
- Evidence: "one attempt; if it fails, note it but don't iterate — that's the test/QA phase's job",
  while the same role must run `verification-before-completion` "before every hand-off"
  (`manifest.yaml:281`).
- Pattern: H2 tool-use trigger / H3 cap. Why: a red compile is handed to a cold-start tester and
  usually comes back as another development round; the Sonnet 5.5 section asks for the opposite —
  run a real check and only then report done.
- Action: `measure` — share of hand-offs with a failing compile, and the cost of the
  tester → development round versus fixing in the same dispatch. No hunk until measured.

**M-14 · tester and qa-engineer run back to back on the same change**
- Location: `plugins/sdlc/agents/tester.md`, `plugins/sdlc/agents/qa-engineer.md`
- Evidence: same tools, model, effort and 3-attempt cap; they differ in the kind of test (unit vs.
  E2E) and both re-read the same diff and reports.
- Pattern: H1 specialist row + prompt-audit Group 4. The fixed sequence stays (the repository requires
  a predictable pipeline); merging the two roles is the candidate.
- Action: `flag` — measure on an end-to-end eval; the 13 cases in `plugins/sdlc/evals` are dry-run
  and cannot show it.

**M-15 · session-recorder is mostly a deterministic plan run by a model**
- Location: `plugins/sdlc/agents/session-recorder.md`
- Evidence: reading telemetry, computing elapsed time/cost/phase count and inserting the journal
  entry are deterministic; the only judgment is the 20–30-word note.
- Pattern: prompt-audit Group 4 — an LLM executor for a deterministic plan.
- Action: `flag` — a `run/cli.mjs journal` subcommand writes the entry; one model call writes the
  note. No hunk: needs a CLI design.

### Low (flag, no edit)

- **L-1** `document-writer.md:15` / `session-recorder.md:15` — `effort: low` on Haiku 4.5, which does
  not accept `effort`; runs complete, so the host evidently drops it. Inert until the tier moves to
  Haiku 5.5 (default `medium` there).
- **L-2** `claude.yaml` — `fable` tier pins `claude-fable-5-1`; Claude Fable 5.2 is the lower-priced
  successor ($8/$40). Registry choice — `/models-sync`.
- **L-3** `plugins/sdlc/skills/ask/SKILL.md:51` — 1–3 researcher fan-out is a prose-only spawn limit.
- **L-4** `pipeline-orchestrator/SKILL.md` — 172 KB (~43K tokens) loaded on every run although
  resume, docs_repo, aspect fan-out and headless are conditional branches (H1, everything loaded).
  `.brain/planning/h1-compliance-auditor.md` found compliance tracks step cardinality, not prose
  length, so the gain from splitting is a hypothesis.
- **L-5** `plugins/android-foundation/hooks/format-on-stop.sh` — reformats the project after every
  main-session turn and never tells the model; the next turn may edit from a stale read (H4).
- **L-6** `plugins/android-foundation/rules/workflow.md:46`, `rules/documentation.md:152` — state that
  a `check-docs-sync.sh` PostToolUse hook exists; it is installed only where `manage-vault` scaffolded
  it (H4).

### Considered and kept (not findings)

- The fixed BA → Dev → (Review) → Test/QA → Security → Docs sequence: the repository requires a
  predictable, deterministic workflow — the explicit exception in H1's fixed-sequence row.
- security-analyst (MASVS policy), reviewer (one pass per round against written hard rejects), all
  deterministic guards, `kotlin-guard`'s check itself, `post-implement-check`, secret scanning, the
  researcher read-only guard, the human plan-approval gate and the headless stop, idempotent
  `seal-run` and journal, the pre-handoff gate (tied to a reproduced failure, PR #148). ADR-0033's
  human-facing wording stays.
- Worth adding: no latency target is named, so no elapsed-time clock; headless runs already record
  blockers in telemetry.

## Proposed diff

13 hunks in 9 files — M-1 (2 files), M-2, M-3, M-4, M-5 (hook + test), M-11 (hook + rule), M-12.
Applied together with this report; inlined below as reviewed. Each finding's hunks are one change
and can be reverted separately.

```diff
diff -ru a/plugins/android-foundation/hooks/android-cli-check.sh b/plugins/android-foundation/hooks/android-cli-check.sh
--- a/plugins/android-foundation/hooks/android-cli-check.sh	2026-12-14 13:11:33
+++ b/plugins/android-foundation/hooks/android-cli-check.sh	2026-12-14 13:11:51
@@ -5,6 +5,10 @@
 # catches the two cheap, common cases at session start: no `android` binary, or no catalog skills.
 # All Android-CLI knowledge stays inside android-foundation — the core never sees this script.
 set -uo pipefail
+payload=""
+[ -t 0 ] || payload=$(cat 2>/dev/null)
+# A resumed session already holds this advisory; repeating it only duplicates context.
+[[ $payload =~ \"source\"[[:space:]]*:[[:space:]]*\"resume\" ]] && exit 0
 root="${CLAUDE_PROJECT_DIR:-$(pwd)}"
 # Only advise for Android projects (mirror stack.md detection — cheap check). Either settings file
 # qualifies: `ls a b` exits non-zero when ANY operand is missing, which silenced this hook on every
diff -ru a/plugins/android-foundation/hooks/config-protection.sh b/plugins/android-foundation/hooks/config-protection.sh
--- a/plugins/android-foundation/hooks/config-protection.sh	2026-12-14 13:11:33
+++ b/plugins/android-foundation/hooks/config-protection.sh	2026-12-14 13:11:51
@@ -121,7 +121,8 @@
   echo
   echo "The active run's brief ($active_brief) does not mention detekt/ktlint/checkstyle/"
   echo "editorconfig, so this looks like an attempt to loosen the linter rather than fix the"
-  echo "code it is flagging. If this task genuinely is about the lint config, restate that in"
-  echo "the feature description and restart the run, or ask the operator to make this edit."
+  echo "code it is flagging. Leave the config unchanged and fix the flagged code. If the task"
+  echo "genuinely needs a lint config change, name it under BLOCKERS in your hand-off: the run's"
+  echo "brief has to say so before this edit is allowed."
 } >&2
 exit 2
diff -ru a/plugins/android-foundation/hooks/validate-kotlin.sh b/plugins/android-foundation/hooks/validate-kotlin.sh
--- a/plugins/android-foundation/hooks/validate-kotlin.sh	2026-12-14 13:11:33
+++ b/plugins/android-foundation/hooks/validate-kotlin.sh	2026-12-14 13:11:51
@@ -1,6 +1,6 @@
 #!/usr/bin/env bash
 # PostToolUse hook — validates .kt files for forbidden patterns.
-# Exit 2 → Claude Code surfaces stderr to the agent.
+# Exit 2 → Claude Code surfaces stderr to the agent. PostToolUse runs after the write: it reports, it cannot block.
 # Exit 0 → clean.
 
 file="${1:-}"
@@ -23,15 +23,15 @@
 fi
 
 if grep -qE '\bprintln\s*\(' "$file" 2>/dev/null; then
-    violations+=("'println' forbidden — use Kermit Logger")
+    violations+=("'println' forbidden — use the project's logger (Kermit's Logger if present)")
 fi
 
 if grep -qE '^\s*Log\.[deiwv]\s*\(' "$file" 2>/dev/null; then
-    violations+=("'android.util.Log.*' forbidden — use Kermit Logger")
+    violations+=("'android.util.Log.*' forbidden — use the project's logger (Kermit's Logger if present)")
 fi
 
 if grep -qE '\.printStackTrace\s*\(' "$file" 2>/dev/null; then
-    violations+=("'printStackTrace' forbidden — use Logger.e(throwable) { … }")
+    violations+=("'printStackTrace' forbidden — log the throwable with the project's logger (Kermit: Logger.e(throwable) { … })")
 fi
 
 # Inline testTag string literal — must use a TestTag constant.
@@ -41,7 +41,7 @@
 fi
 
 if [[ ${#violations[@]} -gt 0 ]]; then
-    echo "HOOK BLOCKED: $file" >&2
+    echo "HOOK: the edit to $file was applied, but it breaks these rules — fix them before you hand back:" >&2
     printf '  ✗ %s\n' "${violations[@]}" >&2
     exit 2
 fi
diff -ru a/plugins/android-foundation/manifest.yaml b/plugins/android-foundation/manifest.yaml
--- a/plugins/android-foundation/manifest.yaml	2026-12-14 13:11:33
+++ b/plugins/android-foundation/manifest.yaml	2026-12-14 13:11:51
@@ -252,7 +252,6 @@
     skills:
       - { skill: android-foundation:android-requirements, when: "before any requirements analysis" }
       - { skill: superpowers:brainstorming, when: "before formulating requirements" }
-      - { skill: superpowers:verification-before-completion, when: "before the analysis handoff" }
 
   developer:
     invariants: |
diff -ru a/plugins/android-foundation/rules/workflow.md b/plugins/android-foundation/rules/workflow.md
--- a/plugins/android-foundation/rules/workflow.md	2026-12-14 13:11:33
+++ b/plugins/android-foundation/rules/workflow.md	2026-12-14 13:11:51
@@ -44,7 +44,7 @@
 impose one. Compile check is the variant task (`./gradlew :app:compile<Flavor>DebugKotlin`; a bare
 `compileDebugKotlin` silently skips a flavored `:app`), one attempt; the test phase iterates.
 The `check-docs-sync.sh` PostToolUse hook auto-creates vault stubs for new modules and screens — do
-not delete them; flag them in the handoff. `validate-kotlin.sh` blocks the forbidden patterns in
+not delete them; flag them in the handoff. `validate-kotlin.sh` flags the forbidden patterns in
 `snippets/non-negotiable.md` at write time. Convention skills for Compose UI, architecture, data and
 navigation are declared in `manifest.yaml` `convention_skills`; framework plugins (Hilt, Retrofit,
 Room, …) add their own `phase_injections` on top.
diff -ru a/plugins/sdlc/hooks/pre-commit-guard.sh b/plugins/sdlc/hooks/pre-commit-guard.sh
--- a/plugins/sdlc/hooks/pre-commit-guard.sh	2026-12-14 13:11:33
+++ b/plugins/sdlc/hooks/pre-commit-guard.sh	2026-12-14 13:11:51
@@ -52,8 +52,9 @@
     echo "HOOK BLOCKED — --no-verify is not allowed."
     echo "Pre-commit/pre-push hooks exist to catch problems before they leave your machine;"
     echo "skipping them is a decision for a human to make explicitly outside an agent session."
-    echo "Re-run without --no-verify (or -n on git commit), or ask the operator to run this"
-    echo "command themselves."
+    echo "Re-run without --no-verify (or -n on git commit). If a hook then fails, fix what it"
+    echo "reports; if you cannot, leave the commit undone and report the failure as a blocker"
+    echo "(the BLOCKERS line of your hand-off, in a pipeline run)."
   } >&2
   exit 2
 fi
diff -ru a/plugins/sdlc/hosts/antigravity/overlays/pipeline-orchestrator/3d-1.md b/plugins/sdlc/hosts/antigravity/overlays/pipeline-orchestrator/3d-1.md
--- a/plugins/sdlc/hosts/antigravity/overlays/pipeline-orchestrator/3d-1.md	2026-12-14 13:11:33
+++ b/plugins/sdlc/hosts/antigravity/overlays/pipeline-orchestrator/3d-1.md	2026-12-14 13:11:51
@@ -18,8 +18,9 @@
 - **`model`** — read the concrete model from the agent's own file
   (`{SDLC_PLUGIN_ROOT}/agents/{agent_name}.md`, the `model:` field). The emitter wrote it there at
   build time; there is no tier to resolve and no registry lookup to do (3b-3).
-- **`compact_summary_chars`** — `len(CONTEXT.{phase}_output)`. If > 3000 chars, record
-  `compact_handoff_violation: true` and emit `WARN: {phase} compact summary exceeded budget ({chars} chars > 3000)`
+- **`compact_summary_chars`** — `len(CONTEXT.{phase}_output)`. If > 12000 chars (the agents'
+  ≤3K-token target at ~4 chars/token), record
+  `compact_handoff_violation: true` and emit `WARN: {phase} compact summary exceeded budget ({chars} chars > 12000)`
   to stderr. Do not abort. This one is fully meaningful here — the compact handoff works on this host,
   so its budget still matters.
 - For aspect-aware fan-out, push one entry **per aspect** into `phases[]` with `phase` and `aspect`
diff -ru a/plugins/sdlc/skills/pipeline-orchestrator/SKILL.md b/plugins/sdlc/skills/pipeline-orchestrator/SKILL.md
--- a/plugins/sdlc/skills/pipeline-orchestrator/SKILL.md	2026-12-14 13:11:33
+++ b/plugins/sdlc/skills/pipeline-orchestrator/SKILL.md	2026-12-14 13:11:51
@@ -1253,7 +1253,7 @@
 - `subagent_tokens` — when the envelope carries an aggregate (`<usage>subagent_tokens: N, tool_uses, duration_ms</usage>`, the ordinary shape on this harness), write `N` **verbatim** and set `usage_source: "subagent_aggregate"`. When the envelope carries no usage at all, omit the key and set `usage_source: "pending"`. Never split an aggregate into `input_tokens` / `output_tokens` / `cached_input_tokens`, and never estimate any of them from text length: those three come from the transcript in 3d-1b, and a fabricated number would be indistinguishable from a measured one.
 - `cost_usd: null` — always, here. Pricing is 3d-1b's job, from the transcript and the registry. A `null` reaching the cost cap is counted as `$0` and flagged `cap_gate_blind` (3d-1b point 3), which is the honest signal; a guessed price would silence it.
 - `model` — the full model ID, derived from the agent's declared `model:` tier by resolving it against the model registry loaded in 3d-0 (`MODELS.models[].model_id` where `tag` == the tier). The tier is the authoritative value because the PreToolUse hook enforces it at dispatch time; this mapping exists solely so telemetry/cost records the concrete model. **Do not** read this from the Agent result envelope (it is not exposed there).
-- `compact_summary_chars` — `len(CONTEXT.{phase}_output)`. If > 3000 chars (≈ 3K-token target), record `compact_handoff_violation: true` and emit a one-line warning to stderr: `WARN: {phase} compact summary exceeded budget ({chars} chars > 3000)`. Do not abort — the violation is recorded for post-run analysis.
+- `compact_summary_chars` — `len(CONTEXT.{phase}_output)`. If > 12000 chars (the agents' ≤3K-token target at ~4 chars/token; the check counts chars, the agents are told tokens), record `compact_handoff_violation: true` and emit a one-line warning to stderr: `WARN: {phase} compact summary exceeded budget ({chars} chars > 12000)`. Do not abort — the violation is recorded for post-run analysis.
 - For aspect-aware phase fan-out, push one entry **per aspect** into `phases[]` with `phase: "{phase_name}"` and `aspect: "{aspect}"` set; aspect-agnostic phases omit `aspect`.
 
 ```sdlc-contract
@@ -2511,4 +2511,4 @@
 | Agent fails (exception in subagent) | Mark phase as failed in telemetry. Ask user: retry / skip / abort. |
 | Post-pipeline check fails | Report; do not retry. The user decides next steps. |
 | `mcp__skills__list_skills` unavailable | Use FS fallback: check `{PLUGIN_CACHE_ROOT}/**/{plugin}/**/skills/{skill}/SKILL.md` exists. |
-| Token budget exceeded | Halt at next phase boundary. Report partial telemetry. |
+| Cost cap exceeded (`CONTEXT.cost_cap`) | Step 3d-cap decides: an interactive run asks, a headless run aborts with partial telemetry, and a heal attempt stops healing and continues. |
diff -ru a/tests/test-android-cli-check.sh b/tests/test-android-cli-check.sh
--- a/tests/test-android-cli-check.sh	2026-12-14 13:11:33
+++ b/tests/test-android-cli-check.sh	2026-12-14 13:11:51
@@ -16,8 +16,11 @@
 BASE_PATH="/usr/bin:/bin"
 
 run() {  # $1 project  $2 extra PATH (may be empty)  $3 config dir  → output + EXIT:<code>
-  CLAUDE_PROJECT_DIR="$1" CLAUDE_CONFIG_DIR="$3" PATH="${2:+$2:}$BASE_PATH" bash "$HOOK"; echo "EXIT:$?"
+  CLAUDE_PROJECT_DIR="$1" CLAUDE_CONFIG_DIR="$3" PATH="${2:+$2:}$BASE_PATH" bash "$HOOK" </dev/null; echo "EXIT:$?"
 }
+run_source() {  # $1 SessionStart source  $2 config dir → output + EXIT:<code>, Android project, no CLI
+  printf '{"source":"%s"}' "$1" | CLAUDE_PROJECT_DIR="$(android_project)" CLAUDE_CONFIG_DIR="$2" PATH="$BASE_PATH" bash "$HOOK"; echo "EXIT:$?"
+}
 check() {  # $1 name  $2 output  $3 grep pattern ("" = expect silence)
   if ! printf '%s' "$2" | grep -q 'EXIT:0'; then echo "FAIL: $1 — did not exit 0"; fails=$((fails+1)); return; fi
   local body; body=$(printf '%s' "$2" | grep -v '^EXIT:')
@@ -31,6 +34,8 @@
 cfg=$(tmp) || exit 1
 check "non-Android project is silent" "$(run "$(tmp)" "" "$cfg")" ""
 check "no binary → recommends the CLI, policy warn" "$(run "$(android_project)" "" "$cfg")" "policy \`warn\`"
+check "resume → silent (the session already holds the advisory)" "$(run_source resume "$cfg")" ""
+check "compact → advises again" "$(run_source compact "$cfg")" "policy \`warn\`"
 check "binary, no skills → recommends skills add" "$(run "$(android_project)" "$(fake_bin)" "$cfg")" "android skills add --all"
 # `android init` alone installs android-cli and nothing else — still not the catalog.
 mkdir -p "$cfg/skills/android-cli" && touch "$cfg/skills/android-cli/SKILL.md"
```

## Verification plan (Step 7)

This audit did not run your code or prompts, so it has not measured what any change does on your project. Test each change before you rely on it.

- **An end-to-end eval comes first.** The 13 cases in `plugins/sdlc/evals` are dry-run: they check
  routing and planning, not what a phase produces, so they cannot measure H-1/H-2, M-6 – M-14. Build
  one with `/claude-api build-eval`: 20–30 real tasks plus the hardest the pipeline fails today,
  several repeats per side.
- One finding at a time; compare cost per completed task, loop rounds, share of runs that hit a cap,
  review and test verdicts. Run the unchanged version a few times first to see the spread.
- **Cost.** Six observed `android-feature` runs cost $3.02–9.67 (`android-feature.yaml:11-12`), so 20 tasks × 3 repeats × 2 sides ≈ 120 runs,
  about $400–1200 per finding. Nothing runs without the owner's approval.
- Cheap checks without an eval: M-1/M-2 — telemetry of the next runs (violations should drop to
  genuine overruns); M-3/M-4/M-11 — one headless run that trips each guard, checking the agent records
  a blocker instead of waiting; M-5 — a resumed session holds one advisory, not two; M-6 – M-9 —
  re-derive from 10–20 normal 5.5 runs via `/sdlc:report`.
- Re-audit when the next model section lands (e.g. the haiku tier moving to Haiku 5.5).
