<h1 align="center">
  <img src="assets/headers/workflow.svg" alt="How the system works" width="100%">
</h1>

<p align="center">
  <a href="../README.md">Overview</a> ·
  <b>How it works</b> ·
  <a href="WALKTHROUGH.md">Walkthrough</a> ·
  <a href="RECIPES.md">Recipes</a> ·
  <a href="COST-AND-MODELS.md">Cost &amp; models</a> ·
  <a href="CONFIGURATION.md">Configuration</a> ·
  <a href="INSTALLATION.md">Installation</a>
</p>

---

This document shows the moving parts of the Agentic SDLC marketplace and how a run flows through them.
The diagrams are Mermaid (rendered natively by GitHub).

## 1. Orchestration flow

What happens when you run `/sdlc:start "<feature>"`.

```mermaid
flowchart TD
    U["/sdlc:start &quot;feature&quot;"] --> P0a["Step 0a — dependency preflight<br/>aggregate runtime-dependencies.json across all plugins (cached)"]
    P0a --> P0b["Step 0b — detect stack<br/>glob **/manifest.yaml (split by kind), evaluate detect rules<br/>(file_exists / file_contains / file_glob / nested any-all)"]
    P0b --> RES["resolve winner per aspect + PRIMARY profile"]
    RES --> P1["Step 1 — resolve workflow<br/>--workflow= &gt; sdlc.local.yaml &gt; profile.workflow &gt; default"]
    P1 --> P2["Step 2 — task slug + docs/plans/&lt;slug&gt;/ workspace"]
    P2 --> P3["Step 3 — execute phases in order"]
    P3 --> P4["Step 4 — post_pipeline_checks + _telemetry.json"]

    P3 -. each phase .-> AG["dispatch agents_per_phase[phase]<br/>aspect-aware phases fan out per aspect<br/>compact summary returned; detail to 0X-phase.md"]
```

The core is **platform-agnostic**: it never hardcodes the phase set, the agents, or any platform standard.
Platform plugins supply all of that through their `manifest.yaml` (`kind: foundation`) and `workflows/`.

## 2. Stack Provider Pattern

```mermaid
flowchart LR
    subgraph CORE["sdlc (core, platform-agnostic)"]
      ORC["pipeline-orchestrator skill<br/>generic control flow:<br/>phases, review-loops, parallel groups"]
      WF["generic workflows<br/>default / bugfix / hotfix / refactor / docs-only"]
      FB["the whole 13-agent roster<br/>platform-neutral"]
    end
    subgraph AND["android-foundation (stack provider, aspect: android)"]
      AST["manifest.yaml<br/>kind: foundation<br/>workflow: android-feature"]
      AAG["role_expertise per core role<br/>invariants + rule paths + mandatory skills<br/>(no agents)"]
      AWF["android-feature / android-bugfix workflows"]
    end
    subgraph RET["android-foundation's frameworks: array (ADR-0026)"]
      RFM["frameworks: [ {stack: retrofit, ...}, ... ]<br/>synthesized into kind: framework records"]
      RSK["convention skill + phase injections<br/>+ ProGuard keep rules (no agents, no phases)"]
    end
    AST -. registers .-> ORC
    AWF -. discovered by glob .-> ORC
    AAG -. pasted into each phase prompt .-> FB
    ORC -. dispatches .-> FB
    RFM -. auto-detected, merged into ADDITIVE_PROFILES .-> ORC
    RSK -. enrich-only .-> ORC
```

A **stack provider** **registers** itself by shipping a `manifest.yaml` (`kind: foundation` — detection +
phase→agent map + default workflow) and, optionally, its own `workflows/`. The core discovers everything by
globbing `**/manifest.yaml` and `**/workflows/*.yaml` — it is never edited to add a stack.

**Additive frameworks** (ADR-0026 — e.g. Retrofit, Ktor, Room, Proto DataStore, Dagger/Hilt, Koin,
WorkManager) are rows in their hosting foundation's own `manifest.yaml` `frameworks:` array, not
separate installed plugins. The resolver synthesizes one `kind: framework` record per row at load
time. They are auto-detected from the Gradle version catalog / build files, collected into the
orchestrator's `ADDITIVE_PROFILES` set, and feed their convention-skills + phase injections into the
profile merge. They are **enrich-only** — they carry no agents and own no phases, and are excluded from
per-aspect winner resolution and `PRIMARY_PROFILE` selection.

### Key principles

1. **Core never changes.** Pipeline logic lives exclusively in `pipeline-orchestrator/SKILL.md`. It has zero knowledge of any platform, library, security standard, or workflow recipe.
2. **The foundation registers itself** via `manifest.yaml` (`kind: foundation`) — it declares auto-detection rules, priority, an optional default workflow, convention skills, and `role_expertise` per core role. It declares **no agents and no phase bindings**: since ADR-0021 the roster and the only `agents_per_phase` map in the marketplace live in `plugins/sdlc/manifest.yaml`, and the schema rejects those keys on any other foundation.
3. **Frameworks attach additively** as `frameworks:` rows (ADR-0026) inside their hosting foundation's own `manifest.yaml` — the resolver synthesizes each row into an ordinary `kind: framework` record, in both loader modes, so the rest of the pipeline is unaffected by the row-vs-standalone-manifest distinction. They enrich existing phases (convention skill + dev/security injections + ProGuard) and carry **no agents** — they never win an aspect or own a phase. The core picks the foundation, then **delegates** framework discovery to it: the foundation collects every synthesized `kind: framework` record whose `enriches_aspect` (a functional category like `network`/`persistence`/`di`) is in its `hosts_aspects`, and detects them via its own `framework_detection`. Frameworks point *up* to a category, never sideways at a plugin.
4. **Priority wins.** When multiple foundations match, the highest priority takes over. Framework records do not compete.
5. **Everything is discovered, not hardcoded.** Manifests (`**/manifest.yaml`, split by `kind`), workflows (`**/workflows/*.yaml`), and runtime dependencies (`**/runtime-dependencies.json`) are globbed across all installed plugins.

### Stack Priority Table

Stack providers (foundations) detect by project structure (`detect`); framework rows just name a `dependency` and point at a functional category via `enriches_aspect`. The foundation hosting that category (`hosts_aspects`) declares where to search (`framework_detection`: catalog first, then build files) and the orchestrator executes it.

| Priority | Plugin / row (ADR-0026)        | Aspects | Detect / dependency                                                 |
| -------- | ------------------------------ | ------- | ------------------------------------------------------------------- |
| 0        | `vanilla` (sdlc)                | —       | `*` (always matches)                                                |
| 300      | `android-foundation`            | android | `(settings.gradle.kts OR settings.gradle)` **AND** `**/*.kt`        |
| additive | `retrofit` (embedded row)       | —       | `dependency: com.squareup.retrofit2`                                |
| additive | `room` (embedded row)           | —       | `dependency: androidx.room`                                         |
| additive | `dagger` (embedded row)         | —       | `dependency: com.google.dagger` (Dagger + Hilt)                     |
| additive | `workmanager` (embedded row)    | —       | `dependency: androidx.work`                                         |

### Detection rules

A profile's `detect` block supports four rule types, freely nestable via `any` / `all`:

| Rule | Matches when |
| ---- | ------------ |
| `file_exists: <path>` | the file exists |
| `file_contains: { path, pattern }` | the file at `path` matches the regex (`path` may be a glob like `**/build.gradle` — matches if any globbed file contains the pattern) |
| `file_glob: <pattern>` | ≥1 file matches the glob (variable-named / nested artifacts — module-level build files, monorepo subtrees) |
| `any: [...]` / `all: [...]` | nested OR / AND (recursive) |

This is why projects auto-detect with **no `--stack=` flag** — and why embedded frameworks activate automatically when their library appears in the build.

### Framework Provider Pattern (additive profiles, ADR-0026)

A **framework** is a row in its hosting foundation's `manifest.yaml` `frameworks:` array — the resolver synthesizes it into a `kind: framework` record with the exact shape a standalone framework manifest used to have. Unlike a foundation, it:

- **Owns no aspect and no agents.** It is excluded from per-aspect winner resolution and from PRIMARY_PROFILE selection — it cannot drive a phase.
- **Decorates a functional category, not a plugin.** It declares `enriches_aspect: <network|persistence|di|ui|background|analytics|architecture>` and names no sibling plugin — it lives inside its hosting foundation's own manifest. It is never considered unless that foundation's `hosts_aspects` includes the category.
- **Enriches existing phases.** It contributes a convention skill, `development` + `security` phase-prompt injections, ProGuard/R8 keep rules, and (optionally) post-checks — all merged into the run by the orchestrator's existing profile-merge.
- **Auto-detects** from the Gradle version catalog / build files; the foundation hosting its category consumes its guidance through that phase's existing agents — only when the library is present.

Suppress one per project in `.sdlc/sdlc.local.yaml`, by `stack` id (ADR-0027):

```yaml
frameworks:
  disable: [dagger]     # suppress even though its dependency IS present
```

Suppression is applied where attachment is decided, so a disabled framework contributes nothing —
no convention skill, no phase injection, no `role_expertise` rules. The run says so: a
`suppressed:` row in the active-profiles banner and `stack.suppressed_profiles` in the plan.

There is **no `frameworks.enable`**. One was documented from `1.13.0` to `3.0.0` and read by
nothing (#197); under ADR-0026 a framework is a row keyed to a dependency coordinate, so forcing
one on would inject guidance for a library the project does not use. To get a framework's guidance,
add its dependency. See [Configuration](CONFIGURATION.md#framework-activation).

The boundary: **pinned house rules** (Coil3, Kermit, KSP, `@Serializable` routes, DataStore, Play Billing) stay in the foundation as non-negotiables; **detect-don't-impose libraries** (Retrofit, Room, Dagger/Hilt) become `frameworks:` rows. `android-foundation`'s own array is the reference implementation.

> Authoring a foundation or framework plugin — including `manifest.yaml` examples and schema
> validation — is documented in [`CONTRIBUTING.md`](../CONTRIBUTING.md). Deeper architecture depth
> lives in the dev vault under `.brain/architecture/`.

### Stack Composition Examples

The dispatched agent is always the core `developer` (ADR-0021) — what the profiles change is the
expertise it arrives with: the foundation's `role_expertise.developer` block plus each active
framework's `phase_injections`.

| Project                           | Profile(s)                              | `developer` arrives with                    |
| --------------------------------- | --------------------------------------- | ------------------------------------------- |
| Android app repo                  | android (300)                           | the Android block (Compose, DI, testTags, …) |
| Android app + Retrofit            | android (300) + retrofit (add.)         | the Android block + Retrofit conventions     |
| Android app + Retrofit/Room/Hilt  | android (300) + retrofit + room + dagger| the Android block + all three frameworks     |
| Unknown stack                     | vanilla (0)                             | nothing — the agent's own generic guidance   |

## 3. The Android pipeline (workflow `android-feature`)

```mermaid
flowchart LR
    BA["business_analysis<br/>business-analyst (Opus)"] --> DEV["development<br/>developer (Sonnet)<br/>plan → approve → implement"]
    DEV --> REV{"review<br/>reviewer (Sonnet)"}
    REV -->|changes requested, max 3| DEV
    REV -->|approved| SEC
    REV -->|approved| TEST
    subgraph PAR["parallel group — one message, two Agent calls"]
      SEC["security<br/>security-analyst (Opus)<br/>MASVS / MASTG"]
      TEST["test<br/>tester (Sonnet)<br/>MockK / Turbine / Kover"]
    end
    SEC --> REM{"remediation — GATED<br/>developer (Sonnet)<br/>runs only on Critical/High"}
    TEST --> REM
    REM --> QA["qa<br/>qa-engineer (Sonnet)<br/>Compose UI Test / Maestro / a11y"]
    QA --> DOCS["documentation<br/>document-writer (Haiku)<br/>PR + optional vault"]
```

- **review** is a *loop phase*: while the reviewer's `FINDINGS:` counts hold a blocking finding
  under the run's policy (Critical or Important under `standard`), the orchestrator re-runs
  `development` (implement pass only — the plan was already approved) with the review findings
  injected, up to the loop's `max_rounds`, then acts on the policy's `on_cap` (ask by default).
  The decision is `tools/run/cli.mjs loop`'s, never a verdict word (ADR-0045).
- **[security ‖ test]** is a *parallel group*: both agents are dispatched in a single message and must
  return before the gate is evaluated.
- **remediation** is a *gated phase*. `security-analyst` is READ-ONLY — it has no `Edit` tool and
  never touches code; it classifies findings and writes a remediation for each. Once the whole
  parallel group has returned, the orchestrator parses security's `ISSUES_FOUND:` line: on a
  Critical or High finding it dispatches `developer` with the security report to apply the
  fixes; otherwise the phase is skipped at zero cost. It is a one-way hand-off — security does not
  re-run afterwards, unless the run's policy sets `security.mode: loop` (ADR-0045).
- `debugger` is read-only for the same reason: it diagnoses and prescribes, and the
  `android-debug` / `android-bugfix` recipes route the fix to `developer` in the next
  phase, where it passes through the normal review loop.
- On-demand agents (not in the pipeline; invoke directly): `devops`, `cicd`,
  `aar-analyst`, `project-researcher`. `debugger` is on-demand **and** wired as the `debugging` phase of the `debug` and
  `android-debug` recipes (`agents_per_phase.debugging → debugger`, in the core manifest).

Every phase→agent binding lives in [`plugins/sdlc/manifest.yaml`](../plugins/sdlc/manifest.yaml) —
the only such map in the marketplace since ADR-0021 — and each agent's model tier, tools and role
are tabulated in [`plugins/sdlc/README.md`](../plugins/sdlc/README.md#the-roster).

### Standard 5-phase pipeline (vanilla)

The same roster runs when no foundation matches; what is missing on a vanilla project is the
*expertise*, not the agents. The `default` recipe:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/pipeline-vanilla-dark.svg">
  <img src="assets/pipeline-vanilla-light.svg" alt="Default recipe: analyze, build, QA verification, security review, a fix pass only on High or Critical findings, documentation, then a pull request" width="100%">
</picture>

| # | Phase | Agent (model / effort) | Writes |
| - | ----- | ---------------------- | ------ |
| 1 | BA | `business-analyst` (opus / high) | `docs/plans/{slug}/01-business-analysis.md` |
| 2 | Dev | `developer` (sonnet / medium) — two-pass: plan, approve, implement | `docs/plans/{slug}/02-development.md` |
| 3 | QA | `qa-engineer` (sonnet / medium, max 3 attempts) | `docs/plans/{slug}/03-qa.md` |
| 4 | Security | `security-analyst` (opus / high, platform-neutral baseline; read-only) | `docs/plans/{slug}/04-security.md` |
| 5 | Remediation | `developer` — **gated**, only on Critical/High findings | `docs/plans/{slug}/0X-remediation.md` |
| 6 | Docs | `document-writer` (haiku / low) | the pull request |

Phase 5 is skipped at zero cost when security reports nothing at High or above, which is the
common case. It exists so that a read-only reviewer's findings reach someone who can act on them:
the security agent classifies and prescribes, the development agent applies.

### Framework enrichment (additive)

When an embedded framework's library is detected, its guidance joins the run without changing the pipeline shape. Example: on a project using Retrofit, the `retrofit` row adds its `android-foundation:retrofit-conventions` skill to the development phase and injects networking + TLS guidance into the `developer` and `security-analyst` prompts. No extra agent, no extra phase — the existing agents simply receive richer, library-specific instructions. Multiple frameworks compose: their injections concatenate deterministically.

## 3b. Project-local recipes & built-in intents

Recipe discovery reads **two sources**, project-local first: `<project>/.sdlc/sdlc-workflows/<name>.yaml`
takes **highest precedence** and **shadows** a plugin recipe of the same name (intentional override — not
an ambiguity halt; only two *plugins* colliding on a name halts). Project recipes validate against the same
`schemas/workflow.schema.json`; author them with `/sdlc:workflow-config`.

Additional built-in intents ship with a `match:` block for auto-selection:

- `analysis` (core) — BA → Security, **reports only** (no code, no PR); matches "analyze/audit/assess".
- `testing` (core) — QA only; backfill/verify tests; matches "test/coverage".
- `debug` (core) — Debugger → Dev → QA (the read-only debugger finds the root cause and prescribes the fix; the developer applies it).
- `android-debug` (android) — Debugger → Dev → Review(⇄Dev ×2) → Test; wires `debugger` via the
  `debugging` phase. On Android both `debug` and `android-debug` match; `android-debug` wins the tie
  via `match.priority: 10` (the first tie-break rule), not by name order.

## 4. Model tiers (cost discipline)

| Tier | Model | Agents |
|------|-------|--------|
| high | Opus | `business-analyst`, `security-analyst` |
| medium | Sonnet | `developer`, `reviewer`, `tester`, `qa-engineer`, on-demand agents |
| low | Haiku | `document-writer` |

Tiers are declared in each agent's frontmatter `model:`/`effort:` and enforced by the core
`enforce-agent-model.sh` hook.

## 5. Artifacts a run produces

```
docs/plans/<task-slug>/
├── _brief.md                       # the task brief (a copy of docs/briefs/<slug>.md under --brief)
├── 01-business-analysis.md
├── 02-development-plan.md          # plan pass (approval gate)
├── 02-development.md               # implement pass
├── 03-review.md                    # verdict (+ loop rounds)
├── 04-security.md                  # MASVS/MASTG findings
├── 04-test.md                      # unit/integration report
├── 05-qa.md                        # E2E/UI report
├── 06-documentation.md             # PR description
└── _telemetry.json                 # per-phase tokens / cost / skips
```

See [`WALKTHROUGH.md`](WALKTHROUGH.md) for a full end-to-end run of these phases on a real task.

### Resuming an interrupted run

Every phase writes an atomic checkpoint to `docs/plans/{slug}/.checkpoint/` the moment it finishes.
If a run is interrupted — crash, `Ctrl-C`, a cost-cap abort, or a fatal halt — re-run with
`--resume` to continue from the first unfinished phase:

```
/sdlc:start "<same description>" --resume
# or target the workspace directly:
/sdlc:start --resume=<slug>
```

Completed phases are skipped and their cost is preserved in the final `_telemetry.json` (each phase
records `origin: "resumed" | "fresh"`). `--resume --dry-run` previews what would be skipped without
dispatching anything.

You can inspect a workspace's re-entry point deterministically with the linter:

```
node tools/sdlc-lint/cli.mjs resume docs/plans/<slug>
```

**Non-goal:** resume trusts the code on disk; it does not restore git state.

---

<p align="center">
  <a href="../README.md">← Overview</a> · <a href="README.md">All docs</a> · <a href="WALKTHROUGH.md">Walkthrough →</a>
</p>
