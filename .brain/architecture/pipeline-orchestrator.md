---
source: ARCHITECTURE.md
---

# Pipeline Orchestrator

> Migrated from `ARCHITECTURE.md`. See [[architecture/_moc-architecture]].

## 5. Pipeline orchestrator (the one core skill)

`plugins/sdlc/skills/pipeline-orchestrator/SKILL.md` is the heart of the system. Its algorithm:

```
Step 0a · External plugin dependency preflight (optional: superpowers, security-guidance — installed from their own marketplace, never redistributed by this one; resolution is name-keyed, ADR-0028)
Step 0b · Detect profiles via Glob of manifest.yaml (split by kind)
          · per-aspect winner resolution (kind: foundation)
          · 0b-frameworks: resolve ADDITIVE_PROFILES (+ frameworks.enable/disable override)
Step 0c · Skip-rule analysis (cost optimization for trivial changes)
Step 1  · 1a Merge active profiles (winner + PRIMARY + ADDITIVE) → 1b project-local overrides → 1c phase order
Step 2  · Generate task slug, prepare workspace (+ capture write-once real start clock → .checkpoint/_started_at)
Step 3  · Execute each phase: look up agent (winner/PRIMARY) → build prompt (base + injected + prior summary)
          → spawn agent → save COMPACT summary
          shapes: plain · gated (3-gate) · loop (3-loop) · parallel (3-parallel)
Step 4  · Run post-pipeline checks
Step 5  · Telemetry + final summary (measured wall_clock_seconds from Step 2 clock; stack, frameworks, phases, cost, PR link)
Step 5b · Render HTML run-report
Step 6  · Close the session: dispatch `session-recorder` → append entry to docs/plans/_journal.md
          (docs_repo: write docs/plans/{slug}/_note.md and re-run `land archive {slug} --quick`)
Step 6b · docs_repo only: mark awaiting-decision → show the land handoff → "land now?"
```

**Run start is one command (ADR-0019).** Steps 0 → 1d above now run inside
`resolve/cli.mjs plan --json --digest`; the orchestrator echoes `prints[]` and carries `plan` into
`CONTEXT`. Since #266 the output stays inline — a large plan's `prompt_blocks` go to a per-run
private `plan_file`, read per agent at dispatch with `resolve/cli.mjs block` — and the Step 2a
worktree guard is computed by the resolver, so the measured start window is Skill → resolve →
`_started_at` anchor. See [[decisions/ADR-0019-the-run-start-is-one-command]].

**Docs-repo mode (ADR-0044).** When `.sdlc/sdlc.local.yaml` sets `docs_repo`, the plan's
`docs_repo` field drives the run: the resolver halts a run that cannot start safely, Step 2 adopts
the worktree and marks `in-progress`, the documentation phase marks `docs-committed`, `pr-open`
and `awaiting-decision`, Step 5b's seal archives the run into the docs repo (best-effort, `--quick`),
Step 6's session-recorder puts its note into the archived `run.md` instead of the journal, and
Step 6b shows the handoff and asks whether to land. The harness worktree guard (Step 2a) never fires
in this mode. Agents get the docs-repo rules in their per-call trailer. See
[[architecture/docs-repo-worktrees]].

**Skip-rules and an unknown size (Step 0c).** The diff signals are measured at run start, from
the merge base to the working tree plus untracked files, excluding `.sdlc/` and `docs/plans/`. A
fresh feature branch reads an empty diff, and binary files cannot be counted in lines. Both make
the size **unknown**, not "small". The LOC-gated skip-rules (`typo-fix`, `config-only`,
`lightweight-no-db`) do not fire, and the plan prints them as `🛡️ Skip-rules withheld:`. Recipe
auto-selection abstains to the profile default when an unknown `loc_touched_*` bound would have
decided the winner. See [[decisions/ADR-0040-an-empty-diff-is-size-unknown]].

**Run clock (Step 2 + Step 5).** Step 2 records a write-once epoch anchor
`docs/plans/{slug}/.checkpoint/_started_at`; Step 5 computes `wall_clock_seconds` = now − start and
renders `started_at`/`completed_at` from it. This measured timing (not an estimate) flows into
`_telemetry.json` and therefore into `report` / `rollup` / `aar`. See
[[decisions/ADR-0003-session-recorder-run-journal]].

**Who may write code (Step 3 + agent frontmatter).** Every shipped agent declares an explicit
`tools:` allowlist; an omitted key grants the FULL toolset, which is how a read-only reviewer ends
up editing what it reviews. Reviewing agents (`reviewer`, `security-analyst`, `debugger`,
`aar-analyst`) carry no `Edit` — their `Write` exists only for
their own report under `docs/plans/{task_slug}/`. Their findings reach the codebase through the
development agent: via the review loop, or via the **gated `remediation` phase**
(`gate: {after: [security], min_severity: high}`, orchestrator step 3-gate), which parses the
reporting phase's `ISSUES_FOUND:` counts and dispatches only when there is something to fix —
otherwise it is recorded `status: "skipped"` at zero cost. One-way hand-off, not a loop — unless
the run's policy sets `security.mode: loop`, which re-runs `security` after each remediation pass.
See [[decisions/ADR-0018-reviewers-do-not-write-code]].

**Loops are judged by counters (3-judge, ADR-0045).** After every review, test and qa dispatch (and
every security dispatch under `security.mode: loop`) the orchestrator runs
`run/cli.mjs loop {slug} --phase {phase} --summary "<count lines>"`. The command reads the
thresholds from `.checkpoint/_run.json` `policy_values`, numbers the round from
`.checkpoint/_loops.json`, applies the stall rule and `global.on_cap` (headless `ask` → `abort`),
and answers `advance` / `return` / `repeat` / `ask` / `cap` / `stall` / `unread`. No verdict word
decides a loop. From round 2 a review gets `run/cli.mjs delta`'s copy of its last report and the fix
diff, plus the developer's `WONT_FIX` lines. `finish` copies `policy` and `loop_rounds` into
telemetry. See [[decisions/ADR-0045-orchestration-policies]].

**Token telemetry (Step 3d-1 + Step 5).** Per-phase usage is read from the Agent result envelope in
three shapes: a split input/output/cached triple (`usage_source: reported`), an aggregate-only
`subagent_tokens` count captured verbatim (`usage_source: subagent_aggregate`, `cost_usd: null`), or
a char/4 estimate when neither is present (`usage_source: estimated`). Step 5 sums
`total_subagent_tokens` and sets `cache_hit_ratio: null` when no phase reported a real cached subset,
rather than a misleading 0. A per-phase `recovery` field records how a mid-run agent crash was
handled (`sendmessage-resume` vs `fresh-restart`). See
[[decisions/ADR-0004-aggregate-token-telemetry-crash-recovery]].

**Session close (Step 6).** The orchestrator's built-in closer dispatches the `session-recorder`
agent, which appends one short (~20–30 word) newest-first entry — `date · slug · note · elapsed ·
cost · phase count` — to the cumulative journal `docs/plans/_journal.md` (in docs-repo mode the
note goes to `docs/plans/{slug}/_note.md` and into the archived `run.md` instead, ADR-0044 D34;
the journal is a Dataview query in the docs repo). It always runs (every
stack/workflow), is skipped under `--dry-run`, and is best-effort (never fails the run). It is NOT a
workflow phase, so it takes no `agents_per_phase` binding.

The orchestrator prints the active profiles verbatim, including an `additive:` line, so the user can
verify which frameworks activated.

---

## 6. Agents (cost-tiered)

The five core fallbacks live in `plugins/sdlc/agents/`; the Android roster lives in
`plugins/android-foundation/agents/`. Model/effort follow the "cost of mistakes" principle.

| Agent | Plugin | Model | Effort | Why |
|---|---|---|---|---|
| business-analyst | sdlc | opus | high | Requirements errors cascade through every phase. |
| developer | sdlc | sonnet | medium | Vanilla fallback (non-Android projects). |
| qa-engineer | sdlc | sonnet | medium | Clear criteria; hard 3-attempt cap. |
| security-analyst | sdlc | opus | high | Threat model; **read-only — no `Edit`**. Reports findings; the gated `remediation` phase dispatches `developer` to apply them ([[decisions/ADR-0018-reviewers-do-not-write-code]]). |
| document-writer | sdlc | haiku | low | Structured output from known facts. |
| session-recorder | sdlc | haiku | low | Built-in run closer (Step 6): ~30-word journal entry from telemetry. Not a phase. |
| **business-analyst / developer / reviewer / security-analyst / tester / qa-engineer / document-writer** | sdlc | opus→haiku | per role | The whole roster, core-owned since ADR-0021. A foundation supplies each role's platform expertise via `role_expertise`; the agent itself is the same on every stack. |

Framework providers ship **no agents** — they enrich the prompts the agents above receive.

Model tier is enforced at dispatch by `plugins/sdlc/hooks/enforce-agent-model.sh` (a PreToolUse hook
that reads `model:` from the agent frontmatter and rewrites the Agent call).

---

## 7. Hooks

| Hook | Plugin | Event | Purpose |
|---|---|---|---|
| `enforce-agent-model.sh` | sdlc | PreToolUse(Agent) | Pin each agent to its declared model tier. |
| `kotlin-guard` → `validate-kotlin.sh` | android-foundation | PostToolUse(Edit\|Write) | Report non-negotiable patterns (`!!`, `runBlocking`, `println`, `Log.*`) in production Kotlin right after the write (exit 2 surfaces it; the edit has landed). |
| `format-on-stop.sh` | android-foundation | Stop | ktlint/detekt format. Fails open. |
| `guard-paths.sh` | android-foundation | PreToolUse(Edit\|Write) | Deny edits to `build/`, `.gradle/`. |
| `android-cli-check.sh` | android-foundation | SessionStart | Android CLI / skill-catalog advisory (a `warn` dependency, ADR-0036; non-blocking; silent on `resume`). |

---

## 9. Practical usage

```bash
# Install
/plugin marketplace add Nuclominus/Agentic-SDLC-Pluguin
/plugin install android-foundation@agentic-sdlc     # pulls sdlc core as a dependency
/plugin install retrofit-plugin@agentic-sdlc        # optional; auto-activates when Retrofit is detected

# Status
/sdlc:doctor            # preflight + skill catalogs + host-capability report + active frameworks
/sdlc:list-stacks       # 🎯 android (settings.gradle[.kts] + *.kt) · ➕ retrofit (additive)

# Run
/sdlc:start "Add a settings screen with dark-mode toggle"
# → Detected: android → developer (Sonnet) for development, carrying the Android expertise block;
#   retrofit additive (if present)
# → BA (Opus) → Dev → Review(⇄Dev) → [Security ‖ Test] → Remediation? → QA → Docs
# → Post-pipeline: detekt + testDebugUnitTest + compileDebugKotlin
```

Toggle frameworks per project in `.claude/sdlc.local.yaml`:

```yaml
frameworks:
  enable: [retrofit]    # force-on even if detection missed it
  disable: [dagger]     # suppress even if detected
```
