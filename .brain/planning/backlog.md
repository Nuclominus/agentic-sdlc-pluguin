---
status: planned
---

# Backlog

> Open items to promote to a [[planning/roadmap]] track when scheduled.

## Track E — pipeline cache/cost efficiency

Grounded in a real 7-phase Android run (`change-matches-filter-logic-gender`), measured with the
transcript-derived usage tool after the #48 over-count fix. **Baseline: 6.65M cache-read tokens
across 117 subagent turns**, plus ~2.19M more on the orchestrator main-loop. Cost is dominated by
cache reads because prompt caching bills every token at 0.1× **but on every turn** — each subagent
turn re-reads its entire accumulated prompt prefix, so `cache_read ≈ turns × avg_prefix`.

Measured anatomy of the 6.65M (deduped, per `message.id`):

| Component | Share | What it is | Per-turn size |
|-----------|-------|-----------|---------------|
| Fixed floor | ~27% (1.77M) | Boilerplate re-read every turn: harness system prompt + tool schemas + agent `.md` + injected `_brief`/prior-phase context | sonnet ~12k, opus ~14k, docs ~21k |
| Growth | ~73% (4.88M) | Accumulated file reads, tool outputs, thinking, Edit/Write bodies — re-read on every later turn; prefix grows to 100k+ (dev) | rises 15k → 101k |

Only part of the floor is addressable by the plugin (agent `.md` + what the orchestrator injects
into each Task prompt); the harness system prompt + tool schemas are fixed. Growth is fully
addressable via agent behavior guidance.

Ordered by leverage (measure first, then the two cheap high-impact guidance items, then structural):

### Benchmark harness (`bench/`)

The instrument that closes E2's deferred behavioural DoD lives in `bench/`: a Kotlin
specimen, a corpus power check, and `prepare.mjs` / `harvest.mjs` / `compare.mjs`
scripts driving a two-arm (before/after) comparison under isolated
`CLAUDE_CONFIG_DIR` environments (procedure and runbook in `bench/README.md`). It is
not E2-specific — E1, E3 and E4 are expected to reuse the same instrument to validate
their own DoDs once implemented. Its output is medians, ranges and an engineering
verdict over a **delta between the two arms of one experiment**; it is not a
statistical result, and its numbers are not comparable to the 101k-token figure
recorded above from the downstream Android application run — different codebase,
different tool, different purpose.

**Measured noise floor (2026-07-26, 20 runs) — read this before designing any Track E
experiment.** Within-arm, identical-configuration run-to-run spread on total cache-read is
**55.6%–64.2%**; peak prefix varies 33%–92%; turn count runs 46–64 on the same 5-phase
pipeline. Therefore: a single run proves nothing, and **any improvement below ~50% is
unverifiable by this instrument at n≈10**. Check the expected effect against that bar before
spending. `compare.mjs`'s `recommendN` ladder (<10% → N=3, <25% → N=4, ≥25% → STOP) is
miscalibrated — reality exceeded its STOP threshold by 2.5× — so treat its STOP as real and the
rungs below it as fiction. Full campaign record:
[[architecture/benchmark-e2-read-discipline]].

### E5 — Cache-pressure signal in report + AAR *(enabler, low effort)*
Add a per-phase **reads-per-turn** and **peak-prefix** signal to `tools/report` and surface it in
the `sdlc:aar` findings, so cache regressions are visible and heavy phases get flagged. The report
already carries the billed split (#46); this adds `cache_read / turns` and `max(cache_read per turn)`.
Turns E1–E3 from guesswork into a tracked, regression-testable metric. Connects Track C1 (AAR) + D
(report). **DoD:** report shows reads/turn + peak-prefix per phase; AAR flags any phase whose
reads/turn exceeds a threshold. No ADR needed.

### E2 — Surgical reads + terse tool output *(guidance, targets the 73% growth)* — **done, 1.10.0**
Instruct pipeline agents (in their `.md` and/or the orchestrator brief) to: read with `offset/limit`
and grep-first instead of whole large files; never re-read a file already in context; keep Bash/
verification output terse. Growth is 73% of reads and the prefix balloons to 100k+ when agents pull
whole files; flattening growth is the single biggest lever. **DoD:** peak-prefix on a comparable run
drops (target <60k from 101k); no quality regression in review/test/qa verdicts. Guidance-only, no
code. May warrant an ADR if it changes agent contracts materially.

**Landed in 1.10.0:** the read-discipline contract now lives once in the orchestrator's
`=== STABLE PREFIX ===` rather than per-agent prose, enforced by `sdlc-lint read-discipline`
(19/19 clean across the orchestrator SKILL + all agent `.md` files); see
[[decisions/ADR-0008-read-discipline-contract]].

**Measured 2026-07-26 — UNVALIDATED.** The behavioural half of the DoD is no longer deferred; it
was A/B-tested over 20 runs and **the win could not be demonstrated**: cache-read median −10.65%
against a 64.2% within-arm spread, sign reversing four times as n grew. **The DoD as written is
dead** — both arms met `<60k peak`, arm A's worst run reaching 58,184 *without* the contract, so
the threshold never discriminated on a specimen this size. The contract itself costs ~230 tokens
re-read every turn, ≈1.4% of a median run. It stays merged on engineering judgement (never worse
on any metric measured; the specimen gave read discipline the least surface to act on), not on
evidence. Any re-test needs a corpus with 5–10× the fixed floor, must measure **peak prefix**
rather than totals, and must run on an orchestrator with issue #70 fixed — now landed, see
[[decisions/ADR-0009-plugin-root-resolution]], so that precondition is met. The original 101k peak / 6.65M cache-read /
117-turn baseline still lives in a downstream Android project's run history, not this repo, and
remains the only production-scale reference point. Full record:
[[architecture/benchmark-e2-read-discipline]].

### E1 — Trim the addressable fixed prefix (floor) *(structural)*
Shrink what rides in **every** subagent turn: agent `.md` verbosity, and the `_brief`/prior-phase
context the orchestrator injects into each Task prompt (pass a compact digest, not full prior
outputs). Every 1k shaved off the floor saves ~turn-count reads per phase (117 turns/run). `docs`
is the worst offender — 21k floor, 50% of its reads. **DoD:** floor per turn ≤10k avg (from
12–21k); est. ~0.5M reads/run saved. Likely needs an ADR (touches the orchestrator↔subagent
contract) — see [[decisions/_moc-decisions]].

### E3 — Reduce turn count *(multiplier on both floor and growth; quality-risky)*
Fewer tool round-trips per phase: batch parallel reads, collapse edit→re-verify loops, avoid
redundant tool calls. `development` (39 turns) and `documentation` (23) are the outliers. Turn count
multiplies both the floor and the growth, so cuts compound. Highest risk of hurting output quality —
schedule after E5 gives a safety metric. **DoD:** turns/phase down on the outliers with review/test/
qa verdicts unchanged.

### E4 — Model routing for cache-heavy context *(low leverage; note only)*
Cache-read costs 0.5 (opus) / 0.2 (sonnet) / 0.1 (haiku) per MTok — 5× spread. Most phases are
already tiered sensibly (docs=haiku, most=sonnet, BA=opus). Residual: the **orchestrator main-loop**
runs on opus and its own context re-reads cost ~$1.10/run; and confirm no opus is placed on a
cache-heavy, low-reasoning phase. Low expected savings vs. E1–E3 — track but do not over-invest.
Depends on the `config/models.json` pricing SSOT in [[components/sdlc]].

### E6 — Deterministic prefix ordering for max prompt-cache hits *(structural; from plan §1.1)*
Guarantee that every agent's stable prefix — harness system prompt, loaded Second Brain context,
and framework rule injections (Retrofit/Room/etc.) — is assembled in a **byte-identical sequence**
across all phases and runs, so the static bulk is served as cache hits rather than fresh input.
Today AAR lessons are appended to the stable prefix; ordering elsewhere is not contractually fixed.
This is the write-side complement to E5's read-side measurement and to E1's floor-trimming. **DoD:**
a documented canonical prefix order enforced by the orchestrator; cache-hit ratio on a comparable
run rises vs. the E5 baseline. Likely needs an ADR (defines the orchestrator↔subagent prefix
contract) — see [[decisions/_moc-decisions]].

### E7 — Dynamic context pruning in review loops *(guidance + code; from plan §1.2)*
In `Review(⇄Dev ×N)` cycles the prompt grows every iteration with the full text of prior failed
attempts. Insert a cheap intermediate step where a faster model (Haiku) **summarizes the previous
failed attempt** — isolating the root cause and the distilled requirement — before the next Dev
iteration, so the developer receives the lesson without the conversational noise. Targets the 73%
growth component (complements E2/E3). **DoD:** peak-prefix inside a 3-iteration review loop drops
materially with no regression in the eventual review/test verdict; the summarization step is itself
cheap (Haiku-tiered). May warrant an ADR (changes the review-loop contract).

### E8 — Micro-task batching (shared session for 3–5 bugfixes) *(feature; from plan §1.3)*
Extend the existing `/sdlc:batch` parallel command with a mode that **auto-groups 3–5 trivial
bugfixes into a single agent session**, so project context (system prompt + Second Brain load +
framework rules) is initialized once and its cost amortized across every resolved ticket instead of
paid per-ticket. Pairs with F2 (fast-track) for the trivial-change lane. **DoD:** a batch of N small
fixes costs measurably less than N independent runs (init cost paid once); each fix still gets its
own verification. Flagged in the plan summary as one of the two highest-ROI next steps.

---

## Track F — time optimization & parallelism

Deeper concurrent workflows to cut **absolute** completion time, building on the shipped
`[security ‖ test]` parallel group. Derived from the Roadmap Development Plan §2.

### F1 — Speculative TDD (QA ∥ Dev) *(from plan §2.1)*
Immediately after BA plan approval, launch the QA test-writing phase **concurrently** with the Dev
implementation phase (leveraging the superpowers TDD capability), then merge and verify both outputs
in the following step. Targets up to a ~40% cut in the Dev→QA lifecycle. Risk: tests and
implementation may diverge from the same spec — the merge/verify step must reconcile them. **DoD:** a
workflow recipe expressing `Dev ∥ QA` after BA; measured wall-clock reduction on a representative
feature with review/test verdicts unchanged. Likely needs an ADR (new concurrency contract).

### F2 — Fast-track bugfix DAG (LOC-gated) *(from plan §2.2)*
An ultra-short micro-fix recipe that trims the pipeline DAG for trivial changes. The orchestrator
uses telemetry (`/sdlc:doctor`, `LOC_TOUCHED`) to classify a change and, when
`LOC_TOUCHED < 20 AND NO_ARCHITECTURE_CHANGES`, bypasses the heavy analytical phases and runs
`Dev → QA → Docs`. Pairs with E8 (batching) and G1 (self-healing) for the trivial-change lane.
**DoD:** a gated workflow recipe with an explicit, logged trigger threshold; trivial fixes skip
BA/Security while non-trivial changes still take the full pipeline (no silent under-review).

---

## Track G — quality & autonomy

Reduce human intervention and raise code quality without inflating prompt cost. Derived from the
Roadmap Development Plan §3.

### G1 — Self-healing compiler/lint micro-loops *(from plan §3.1)* — **done, #77**
Instead of a full, expensive Review-loop for mechanical compile/lint failures, add local build hooks:
run build/lint validation, intercept `stderr` on failure, and feed the raw output **directly back to
the phase's own agent** — **hard-capped at 2 attempts** (schema ceiling 3) — recording a blocker and
continuing the pipeline if self-healing is exhausted (escalating "to the Reviewer" turned out to be
impossible on recipes with no `review` phase, e.g. `default`/`bugfix`/`hotfix`/`refactor`). Flagged
in the plan summary as the highest-ROI next step (eliminates trivial blockers). **DoD met:** a
build/detekt failure is auto-fixed within ≤2 attempts without invoking a reviewer; the attempt cap is
enforced (schema `maximum: 3`) and logged as `heal_attempts_used`/`heal_status` on the checkpoint;
genuine (not mechanically fixable) or pre-existing failures are classified and still escalate via a
recorded blocker. Aligns with the existing QA 3-attempt-cap discipline. See
[[decisions/ADR-0010-self-healing-micro-loop]].

### G2 — Contextual classification of AAR lessons *(from plan §3.2)*
Prevent `.claude/sdlc-lessons.md` from bloating every prompt over time: the AAR agent applies a
semantic tag (`[UI]`, `[Network]`, `[Security]`, …) to each new lesson, and at phase initialization
the orchestrator **selectively loads only the lessons whose tags match the incoming task's domain**.
Keeps contextual awareness concentrated and impactful, and directly reduces the fixed-floor cost E1
targets. Extends Track C1 (AAR learning cycle). **DoD:** new lessons are tagged; a phase loads only
domain-relevant lessons rather than the whole file; floor contribution of lessons scales sub-linearly
with lesson count.

---

## Track H — plugin discovery correctness

### H1 — Filter foundation discovery to *enabled* plugins — **done, ADR-0019**
[[decisions/ADR-0009-plugin-root-resolution]] fixed **which tree** gets globbed (issue #70), but
discovery still reads the plugin **cache**, which holds every plugin ever installed under that
config dir — enabled or not. `enabledPlugins` in the config is never consulted, so a cached but
disabled foundation can still satisfy its `detect` block, outscore the vanilla default on
`priority`, and change the pipeline's phase composition, agent set and cost. The #70 fix bounds the
blast radius to one config tree; it does not close this.

Open design questions, which is why it is not folded into the fix: where enablement lives
(`plugins/installed_plugins.json` vs. per-project settings), whether a plugin the project
legitimately detects but has not enabled should warn rather than be skipped, and what a
development checkout (plugin loaded from a local path, never "installed") should mean.
**DoD:** foundation selection considers only plugins enabled for the active config dir; a detected
but disabled foundation is reported, not silently used; a local-path development plugin still works.

**Met, in `plugins/sdlc/tools/resolve/manifests.mjs`** ([[decisions/ADR-0019-the-run-start-is-one-command]],
spec [[planning/h5-d2-start-resolution-command]]). All three open design questions this item listed
are answered by measurement rather than by choice:

- *Where enablement lives* — `enabledPlugins`, merged across user `settings.json`, project
  `.claude/settings.json` and `settings.local.json`, later scope winning per key. **Absent is not
  disabled**: both real consumer projects list only three unrelated plugins in project settings while
  `sdlc@agentic-sdlc` appears solely in the user map, so the opposite rule would switch the pipeline
  off entirely. Only an explicit `false` disables.
- *Warn vs. skip* — a disabled plugin is **skipped and reported** (`skipped[]` with a reason). A
  plugin carrying no manifest is neither: it is simply not an SDLC plugin.
- *Development checkouts* — `extraRoots`, added last so an installed copy cannot shadow the tree the
  developer is editing.

One thing the item did not anticipate and the implementation had to face: **the cache holds every
version ever installed** (`android-foundation/` 1.4.0 → 1.7.0, `sdlc/` four more). Globbing it
returns them all, they all satisfy `detect` at the same `priority`, and the winner is filesystem
order. So the fix is not to filter the glob but to stop globbing: `installed_plugins.json` carries
the exact `installPath` per plugin and scope.

---

## Track H-audit — compliance auditor correctness

Defects in the **instrument**, not the pipeline. Distinct from the Track H above (plugin discovery)
and from Track H in [[planning/h-instruction-fidelity]] (instruction fidelity) — the name is
overloaded three ways; this section is about `sdlc-lint compliance` itself.

### Run date must not depend on mtime — **done, PR #128** *(correctness; found 2026-08-04; issue #116)*

`runDate()` (`tools/sdlc-lint/lib/compliance.mjs:67`) uses `telemetry.started_at`, and when that is
absent falls back to `statSync(_telemetry.json).mtimeMs`, flagged `date-inferred` in the output. The
run date decides every `na: predates` verdict, and therefore every contract's denominator.

**mtime is not a property of the run.** Copying, restoring from backup, archiving, or syncing a run
directory rewrites it. Found while merging two corpora for the 2026-08-04 re-measurement: a `cp -R`
(without `-p`) restamped the three `date-inferred` parlor runs to the current day, so contracts they
had legitimately predated became applicable, and three published rates moved silently — `3d-1b`
67→50%, `5b-finish` 100→63%, `5-clock` 70→80%. No warning, no annotation beyond the pre-existing
`date-inferred` tag, and the wrong numbers are indistinguishable from right ones in the output.

This composes with a second defect: **`--runs` accepts exactly one glob** and silently ignores a
second, so auditing more than one corpus as a single population *requires* copying trees together —
the operation that triggers the bug.

**DoD:** a run whose date cannot be established from its own content is either excluded (like
`no-agent-ids`) or its mtime-derived date is annotated as unreliable and its `predates` verdicts
reported separately, so a corpus copy cannot silently move a rate; `--runs` either accepts repeats
or errors on a second occurrence rather than dropping it. Candidate content-derived fallbacks in
preference order: `.checkpoint/_started_at`, the oldest phase checkpoint, the owning session
transcript's first message. Recorded in [[planning/h1-compliance-auditor]] *Follow-ups*; the
measurement it distorted is [[planning/h5-prompt-surface]].

**Resolved (PR #128).** mtime is gone from `runDate()` entirely — the chain is `started_at` →
`.checkpoint/_started_at` (the ADR-0014 anchor, epoch seconds) → the oldest checkpoint's
`completed_at` (model-typed, so weaker, but run-specific) → the owning session transcript's first
message (harness-written but dates the *session*, so last). A run none of them can date is
`date_source: "unresolved"` and yields `na: undated` for every contract rather than a confident
verdict from a filesystem timestamp. `--runs` is repeatable, so both corpora now audit as one
population with no copying at all: 29 auditable runs, 3 of them dated by a non-telemetry link.
The acceptance test is the literal reproduction — a `cpSync` (which restamps mtime, as `cp -R`
did) must produce identical verdicts.

---

_All other `CORE-TODO.md` sections are `DONE`/`DROPPED` — no legacy remainder to carry forward._
_Tracks E6–E8, F, and G derive from the repo-root `Roadmap Development Plan.md`._

## Track K — docs repo and worktrees (follow-ups to ADR-0044)

Deferred by [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]. Each item below is a
**standalone backlog item**, not a sub-item of the roadmap row K3: K3 (the PR series #272-#289)
is complete without them. The `K3-` prefix only records where an item came from. Promote an item to
its own roadmap row when it is scheduled.

### K3-a — PR / hybrid landing mode *(standalone; follows K3, ADR-0044 D2)* — done in #311, #313
The shipped model is a local merge. A mode that merges through the hosting PR (or a hybrid: docs
locally, code via PR) needs its own lock-free ordering story for the gitlink bump.
Decided in [[decisions/ADR-0048-pr-landing-mode]]: opt-in `landing.mode: pr`, code PR first, then
the docs PR, then a gitlink bump PR to the docs main tip; `land` enables auto-merge and advances one
pass per call. #311 shipped the engine; #313 the surface (`status` next actions for the `pr:*`
stages, `doctor` gh checks, the `/sdlc:land` command text, the orchestrator's land question).
Still owed: one pr-mode land on a real GitHub repository pair with branch protection. Open Minors from the #311 review: no bump when docs reached docs main by hand before
`land`; a closed code PR is never replaced; no rebase-merge test; a force-push onto an open docs PR
is merged as GitHub holds it. Open Minors from the #313 review: the manual way out after an early
docs merge skips what `abandon` does (keep run records, mark runs, delete the land ref), so a
supported `abandon --docs-merged-early` is the candidate; `stateFileOf` duplicates the private
`stateFile`; doctor's `gh auth status` is not scoped to the remote's host. Follow-ups: #317
(issue #316) warns on keys nested under `docs_repo` and names the landing mode in every handoff
that can still land; issue #315, a two-PR docs-first mode that pins the gitlink in the code PR
instead of a bump PR, is open.

### K3-j — Two-PR landing mode, docs first *(standalone; follows K3-a, issue #315, PR #319)*
Decided in [[decisions/ADR-0049-pr-docs-first-landing-mode]]: opt-in `landing.mode: pr-docs-first`.
The docs PR merges first, then `land` pushes a `chore: pin docs submodule at <sha>` commit onto the
existing code PR, which merges carrying it; no bump PR. Delivered by #319 (`sdlc` 3.8.0).

The three replacement-lookup Minors from its last review round are fixed in a follow-up PR: a
replacement code PR must be newer than the recorded one and, when merged, carry the branch tip;
`status` names a replacement before a merge into another base; `abandon` looks for a merged
replacement whenever the recorded PR is not open on the base branch.

Still owed: one land on a real GitHub repository pair, as for K3-a.

A declarative description of landing modes is not worth it at three
modes; revisit if a fourth one is requested.

### K3-b — Configurable Android vault path *(standalone, small; follows K3, ADR-0044 D15)*
The Android vault path stays hard-coded (`.obsidian-vault`). Make it a config key so
`docs_repo.path` can point anywhere. Until then the android-foundation docs tell a docs-repo
project to use `docs_repo.path: .obsidian-vault`.

### K3-c — Repair `/sdlc:batch` *(standalone, correctness; follows K3, ADR-0044 D29)*
`/sdlc:batch` references a `batch-pipeline` skill that does not exist. Out of scope for ADR-0044
and still open after the series; its worktree handling also predates docs-repo mode.

### K3-d — Doctor sweeps stale lock leftovers *(standalone, small; follows K3, ADR-0044 D8)* — done in #274
`/sdlc:doctor` sweeps `<lock>.<pid>.stale` leftovers that a failed lock put-back parks next to
`sdlc-merge.lock`. Shipped as `doctor --sweep-stale` (the parking pid must be dead and the file
older than 10 s), with a `.stale` that still holds a running process's lock reported as
`parked-live-lock` instead of swept.

### K3-e — Fence the merge lock before each push *(standalone, correctness; follows K3, ADR-0044 D8, D9)* — done in #276
`land` checks that the merge lock file still holds exactly the string it wrote (`stillHeld`)
immediately before the docs push and before every code push attempt, bounding the residual
two-holder window described in [[architecture/docs-repo-worktrees]]. A lost lock pushes nothing.

### K3-f — `--docs-only` after a squash or rebase merge *(standalone, correctness; follows K3, ADR-0044 D19)*
`land --docs-only` requires the code branch to be an ancestor of `<remote>/<base>`. A PR merged
externally by squash or rebase never satisfies that, so the D19 next action (`land --docs-only`)
cannot land the docs. The design needs a path for it, for example comparing trees or accepting the
PR's merge commit from `gh`. Since #278, `status` offers `--docs-only` only when the branch tip is
already in the remote base, so the handoff falls back to a plain `land` instead of a step that
would be refused; the docs-only path itself is still missing. In pr mode
([[decisions/ADR-0048-pr-landing-mode]], #311) the problem does not arise: a PR counts as merged when
GitHub says so, so squash and rebase merges land; `--docs-only` is refused there.

### K3-g — `_model-enforcement.log` per run directory *(standalone, small; follows K3, ADR-0044 D34)*
D34 moves `_model-enforcement.log` into each run directory, so it is archived with its run. Not
implemented: the log still sits in the worktree's `docs/plans/`, is never archived, and is removed
with the worktree. Write it to `docs/plans/<slug>/`. Since #307
([[decisions/ADR-0047-archive-the-whole-run-dir]]) the archive publishes every file of the run
directory, so moving the log is now enough; no allowlist or file-name change is needed.

### K3-h — Run-archive minor follow-ups *(standalone, polish; follows K3, ADR-0044 D30-D36)*
Optional items left by the review rounds of #289 (its description lists them under "Known minor
follow-ups"). None loses data; each fails safe.
- **Network and time budget.** A docs remote that fails mid-drain marks every waiting run blocked
  (about 40 s each when it hangs) instead of deferring once, and doctor's advice for that case is
  wrong. Quick mode has no overall time budget. The 20 s network limit also applies to attended
  `/sdlc:land archive` and the land drain, with no override.
- **Reporting.** A rejected own run defers the whole call, and its reason reaches doctor only after
  a later drain. A failure after a successful push is reported as a deferral. Doctor prints raw
  multi-line git stderr, repeats it under "last archive error", and can show a stale per-run error.
- **Recovery wording.** The documented recovery for a blocked run should also say to fix the file in
  the worktree's `docs/plans/<slug>/`, or a later stash restores the blocked version.
- **Edge cases.** A deferred interim copy can briefly republish an older `_note.md` (self-heals). A
  kept diverged file is left out of the publish record, so the next own archive can publish the
  local copy over a teammate's edit (both versions survive in history and `runs-kept`). A teammate's
  `run.md` body is dropped when the generated markers were deleted. Stashed directories with dot or
  non-slug names are never drained or counted. A crash between keeping files and removing a copy
  re-keeps them as `name.2`. A narrow stash/remove race exists on the deferral path. Two runs on
  different branches with the same slug that start in the same second are treated as one run (the
  identity could also include the branch; found while fixing the test flake in #295).
- **Cosmetics and reads.** `archived at …` printed when only waiting runs drained; a journal-only
  change committed under `archive <slug>`; flips rewrite a CRLF `run.md` to LF. Reading the local
  run follows a symlinked `_note.md` / `_telemetry.json`; `archive-read` does not normalise CRLF
  frontmatter; a real run named `rollup` is set aside to `runs-kept`; a run with no start time gets
  a new `.N` directory on each archive; a SIGKILLed fetch can leave a ref `.lock`.
- **Found in the first live run (2026-12-02).**
  - The gitlink lags docs main by the run-archive commits. `land` points the gitlink at the docs
    merge commit. After that it adds at most one `docs(runs): mark <slug> landed` status commit,
    then the drain adds at most one `docs(runs): archive <slug>` commit per waiting run, plus at
    most one more for pending status flips or the journal note. A land that archives or marks a run
    therefore leaves the gitlink behind docs main. Living docs match; only the run archive is ahead
    (ADR-0044 D30's separate stream). The next land with docs changes catches up; a land without
    docs changes skips the bump. K3-i and [[architecture/docs-repo-worktrees]] are worded
    accordingly; the #276 and #280 change notes still say "equal to docs main" and stay as history.
  - An empty interim-store key directory (`.git/sdlc/runs/<branch-key>/`) is left after its copies
    drain.
  - The code branch the document-writer pushed for the PR stays on the code remote after `land`
    cleanup, which deletes only the local code branch (and the remote docs branch, if it was
    pushed and holds nothing beyond docs main).
- **Found in the review of #297.** `agents/document-writer.md` pushes the code branch to a
  hard-coded `origin` where the rest of its "Docs repo mode" section uses `<remote>`, and its "as in
  step 3" in the PR-creation lines reads as the numbered sub-step (the comment) rather than the main
  step 3.

### K3-i — Release check: a live docs-repo run end to end *(standalone, release checklist; follows K3)*
Before releasing the series, run one real `/sdlc:start` in docs-repo mode on a scratch project with
a docs submodule: `setup`, the run (adopt, marks, `docs: <slug>` commit, PR), the seal's archive and
the recorder's note in `run.md`, the Step 6b handoff and "land now?", `land` (docs main, code, gitlink
at the docs merge commit), and `cleanup`. The series was verified by unit, real-git probe and CLI
smoke tests. Status: the land path passed on 2026-12-02 in a local sandbox (bare code and docs remotes,
vanilla stack, `feat/multiply`: run, archive deferred then published by `land`, `status: landed`,
`cleaned`; the recorder's note reached `run.md`, and the handoff and "land now?" were shown); its
observations are listed under K3-h. The abandon path passed the same day in the same sandbox
(`feat/divide`: the run archived at the seal, as `_integration` already existed; `abandon` pushed the
docs branch, kept the code branch, removed the worktree, left code main untouched, and the run reads
`status: abandoned` on docs main). It showed the same empty interim-store key directory and the
leftover remote code branch as the land path. Still to do: a PR on a real GitHub remote.

### K3-k — Link-rewrite minor gaps in `migrate-runs` *(standalone, polish; follows ADR-0047)*
Four Minors left open by the review rounds of #307 (its description lists them under "Known minor
gaps"). None of them breaks a link: three leave one unchanged, and one rewrites code it should
skip.
- An inline-code path with brackets (`` `sdlc/plans/run-a/Screenshot (1).png` ``) is not
  rewritten. It is reported as unresolved with a truncated target, though the file exists.
- A fence inside a list item indented 4+ spaces is not recognised, so the code inside it is
  rewritten.
- An indented line after a lazy list continuation is read as indented code, so a link on it is
  neither rewritten nor reported.
- The folded journal entries and the `_note.md` text that the generated `run.md` carries are not
  checked for dead links. The moved `_note.md` file itself is rewritten, so the two copies can
  differ.

Found on the way, for whoever touches the archive's symlink handling: `fs.cpSync`, which
`stashRun` uses, rewrites relative symlinks as absolute ones. It also throws ENOENT on a dangling
symlink source even with `verbatimSymlinks`, which is why `keepFiles` recreates a symlink with
`symlinkSync` through `keptLink()`, which retargets it, instead of copying it.

## Track M — run observability (follow-ups to ADR-0050)

### M1-a — Active-run pointer file *(standalone; follows ADR-0050 D3)*
The `sdlc-status` band finds its run by scanning `docs/plans/*/` and `.worktrees/*/docs/plans/*/`
of the session's folders up to the nearest `.git`, plus the main checkout's worktrees (#324), for
checkpoint activity since the command, preferring the session's own folders. Two runs started in one
project within one polling window can still be confused, most of all when the run lands in a sibling
worktree while the session's own folder has none yet. Since #326 the band also attaches mid-run to
the newest live run of the session's own worktree, which a second session in that worktree can
share. Have the orchestrator write a pointer at run start (for example
`<git-common-dir>/sdlc/active/<session-id>.json` with the run directory) and remove it at the seal,
and make the band read it first. This changes the pipeline's state contract: it needs its own ADR.

### M1-b — Run mod validation and tests in CI *(standalone, small; follows ADR-0050)*
`claude plugin validate` and `claude plugin test` for `plugins/sdlc-status` run only locally. Add a
CI step once the runner has the `claude` CLI.

### M1-c — Test the `/sdlc:start` → poll path in the kit *(standalone, small; follows ADR-0050)* — done in #326
The kit's `$.prompt.submit` takes a `command`, and #326 drives the hooks through it, `$.tool.call`,
`$.session.start` and `$.turn.complete`: the typed and Skill-tool arming, attaching, and the
turn-end pause are tested, not only the rendering and `run.ts`.

## Track N — re-tune the harness for the 5.5 models (follow-ups to the #337 audit)

The 2026-12-14 harness audit (`docs/research/2026-12-14-harness-audit.md`) fixed the message and
mechanics findings in #337. What it could not fix are values tuned on Opus 5 / Sonnet 5 runs while
the tiers now dispatch Opus 5.5 / Sonnet 5.5. Each needs a measurement, not a guess; finding IDs
refer to the report.

### N1-a — End-to-end eval *(enabler; blocks N1-b – N1-e)*
The 13 cases in `plugins/sdlc/evals` are dry-run: they check routing and planning, not what a phase
produces. Build an end-to-end eval (20–30 real tasks plus the hardest the pipeline fails today,
several repeats per side). Six observed `android-feature` runs cost $3.02–9.67, so one A/B on one
finding is about 120 runs, $400–1200. Needs the owner's approval before anything runs.

### N1-b — Effort sweep per role *(H-1, H-2; needs N1-a)*
BA and security-analyst run `effort: high` on Opus 5.5, whose default is `medium` and whose
`medium` matches Opus 5 at `high`. Sonnet 5.5 recalibrated its levels; debugger at `high` is the
outlier. Sweep `low`/`medium`/`high` per role on cost per completed phase plus phase quality (for
security-analyst, recall of seeded findings: a safety reviewer is tuned, never removed).

### N1-c — Cost caps and estimation baselines *(M-6, M-7)*
Recipe caps and the registry baselines were sized on 5-generation runs; 5.5 is cheaper per task, so
the caps are likely loose rather than harmful. Re-derive per-phase p90 from 10–20 normal 5.5 runs
via `/sdlc:report` and mark the caps PROVISIONAL until then, as the registry already marks its
baselines.

### N1-d — Loop limits and the one-attempt compile rule *(M-8, M-9, M-10, M-13; needs N1-a)*
The 3-attempt test-fix cap, `heal.max_attempts`, review `max_rounds` and the developer's "compile
once, don't iterate" rule have no recorded measurement on 5.5. Measure attempts and rounds per run,
the share of runs that hit a limit, red-compile hand-offs, and the cost of a tester → development
round against a fix in the same dispatch.

### N1-e — Role shape: tester + qa-engineer, session-recorder *(M-14, M-15; flags)*
tester and qa-engineer run back to back with the same tools, model and cap; a merge is a candidate
only if N1-a shows no loss. session-recorder spends a model on mostly deterministic steps; a
`run/cli.mjs journal` subcommand with a one-sentence model note is the candidate, and needs a CLI
design first.
