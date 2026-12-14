# PR #313 review — round 1

PR: `feat/land-pr-mode-surface` → `develop` (commits `fd6fb77`, `5f8a317`).
Scope: status / doctor surface for `landing.mode: pr` (ADR-0048) and the user-facing text.
Read-only review; line numbers refer to the files on `origin/feat/land-pr-mode-surface`.

Verdict: **0 Critical, 4 Important, 8 Minor.** No circular import: `doctor.mjs` imports
`status.mjs`, `status.mjs` does not import `doctor.mjs`, and `cli.mjs` loads verbs lazily.

Test run: 31/31 pass. One new test passes even with the code it guards removed (see Tests).

---

## Important

### I1. Bump PR that conflicts, with auto-merge on, is shown as "wait"; the agent is told to stop

- `plugins/sdlc/tools/land/status.mjs:139-141` (`prNextAction`)
- `if (w.kind !== "bump" && w.mergeable === "CONFLICTING")` skips the bump PR on purpose, but the
  next line then returns `wait for bump PR #n to merge (…), then /sdlc:land <b>` whenever
  `autoMerge` is on.
- What the engine does: `advanceBump` (`land-pr.mjs:312-316`) rebuilds a CONFLICTING bump PR on
  the moved base (force-push) and requests the merge again. ADR-0048 D9 says the same. GitHub
  never merges a conflicting PR, so the wait never ends.
- Failure scenario: branch A is at `pr:bump-merging` with auto-merge on. Branch B's bump PR merges
  first and moves the gitlink on `develop`, so A's bump PR becomes CONFLICTING. Status prints
  `wait for bump PR #9 to merge (auto-merge is on), then /sdlc:land A` (checked by calling
  `prNextAction` directly). `land.md:70` tells the agent to show that line and stop, so nobody
  runs the one command that would fix it. The same holds when B's bump already covers A's docs
  merge: `advanceBump` would close A's bump PR as superseded and land, but status says wait.
- Fix: for `kind === "bump"`, return `land` when `mergeable === "CONFLICTING"` (the engine rebuilds
  it). Also return `land` while mergeable is `UNKNOWN`, or state that a bump is never "only wait".
  Add a status test with a conflicting bump PR.

### I2. Docs PR queried from an uninitialised submodule directory asks the code repo for the docs PR number

- `plugins/sdlc/tools/land/status.mjs:109-113` (`docsCheckout`), used by `waitingPr` at `:119-121`.
  `doctor.mjs:199` (`landing-pr-closed`) has the same problem through `waitingPr`.
- `docsCheckout` takes `<worktree>/<docs_path>` when it exists, and otherwise
  `join(mainRoot, cfg.path)` whenever it exists. It never checks that the directory is a git
  repository. In the main checkout the docs submodule is often not initialised. It is then an
  empty directory, and git (so gh) resolves it to the superproject. Checked: `git rev-parse
  --show-toplevel` in an empty subdirectory returns the parent repo.
- The engine runs gh for docs from `_integration/<path>` (`land-pr.mjs:221`, `I.docs`), and doctor's
  own `docsOnMainLocally` and `retire.mjs` use `isRepo`/`docsRepoFor`, which check `.git`.
- Failure scenario: the task worktree was removed by hand, or it is an adopted worktree that moved.
  The branch is at `pr:docs-merging` and docs PR #4 is open in the docs repo. Status runs
  `gh pr view 4` in `<main>/docs-repo` (empty), so it gets code-repo PR #4 instead. If code PR #4
  is closed, status says `reopen docs PR #4 …` and doctor raises a false `landing-pr-closed`. If
  code PR #4 is merged, status says `/sdlc:land` while the real docs PR still waits. If no code
  PR #4 exists, gh returns `NONE`/`UNKNOWN`.
- Fix: use `docsRepoFor(ctx, cfg, state)` from `guards.mjs`, which tries the worktree docs, then
  `_integration/<docs_path>`, then `<main>/<docs_path>`, each checked with `isRepo`. Put
  `_integration` first, because that is where `land` itself runs gh. Add a test that removes the
  task worktree at `pr:docs-merging`.

### I3. The `docs-without-code` exclusion hides docs merged by hand before the code PR

- `plugins/sdlc/tools/land/doctor.mjs:166`: `!PR_LANDING.includes(resumeAt)` drops every `pr:*`
  state from `docs-without-code`.
- That is correct for `pr:docs-merging` and `pr:bump-merging`, where the code is already merged.
  `codeNotPushed` reports those stages as "not pushed" only because it does not know pr stages.
- It is wrong for `pr:code-merging`. ADR-0048 D8 opens the docs PR early, "so it can be reviewed
  early", and only *auto-merge* waits for the code PR. Nothing stops a reviewer from pressing
  Merge on the docs PR. Then docs are on docs main and the code is not landed: exactly the
  ADR-0044 hazard. Another branch's bump PR, or a local land, carries those docs to the base
  without their code.
- Failure scenario: B is at `pr:code-merging` with `docs_commit` recorded. A reviewer merges B's
  docs PR on GitHub. Then B's code PR is closed (rejected). `abandon B` is refused by
  `refuseIfDocsOnMain` (`retire.mjs:233`). Status says `reopen code PR …; or /sdlc:land abandon B`,
  and that abandon will fail. Doctor stays silent: there is no `docs-without-code` and no
  `landing-pr-closed` for the docs PR, because only the code PR is watched at this stage.
- ADR-0048 Consequences says doctor "does not count docs on docs main as docs-without-code while a
  `pr:*` land is under way", so the code matches the ADR. The ADR rule is wider than its reason.
- Fix: exclude only `pr:docs-merging` and `pr:bump-merging` (or teach `codeNotPushed` that the
  code is merged from `pr:docs-merging` on). Keep the check for `pr:code-merging` with a pr-mode
  message, for example "docs PR #n merged before code PR #m; land the code PR, or revert the docs
  merge". Have `status` reflect it too: `blockKind` returns `null` for all `pr:*` stages
  (`status.mjs:27`). Amend the ADR-0048 sentence to match.

### I4. The confirmation text promises a review gate that land does not guarantee

- `plugins/sdlc/commands/land.md:47-48`: "turns on auto-merge for the code PR; GitHub merges it
  once review and checks pass".
- `plugins/sdlc/skills/pipeline-orchestrator/SKILL.md:2161-2164`: "**Land now** turns on auto-merge
  for the code PR, which GitHub merges once review and checks pass".
- `docs/WORKFLOW.md:314-316`: "merged by GitHub once review and checks pass".
- What the engine does (`land-pr.mjs:60-88`, ADR-0048 D5):
  - `gh pr merge --auto` on a PR that is already mergeable merges it at once.
  - When the repository disallows auto-merge (GitHub's default for a new repository), land tries a
    **direct** `gh pr merge`.
  - On an unprotected base, one "yes" can merge the code PR, the docs PR and the bump PR in the
    same call (D4: "a repository that merges at once finishes in one call").
- `docs/CONFIGURATION.md:276-280` already says this correctly ("a direct merge when the repository
  disallows auto-merge"), so the three texts disagree with it.
- Failure scenario: a repo with no branch protection and auto-merge disabled. The user answers
  "Land now", believing a reviewer still gates the change. All three PRs merge immediately with
  no review.
- Fix: change the consent wording to: "pushes the feature branches, opens the docs PR and merges
  the code PR, at once if GitHub allows it, otherwise through auto-merge once the required reviews
  and checks pass. Without branch protection nothing waits for review." Use the same sentence in
  `land.md`, the orchestrator and `WORKFLOW.md`.

---

## Minor

### M1. "auto-merge is on" is printed when auto-merge is off

- `status.mjs:148` (`waitText` falls back to `"auto-merge is on"`), called unconditionally for OPEN
  at `:240` (`landingPrLines`).
- Failure scenario: the repository disallows auto-merge and the direct merge is refused. Land
  fails with `failed@pr:code-merging` ("auto-merge: … not allowed"). The handoff then shows
  `Waiting on: code PR #7 — OPEN (auto-merge is on)`, which contradicts the failure printed a few
  lines below.
- Fix: make the fallback depend on `w.autoMerge` ("auto-merge is on" / "auto-merge is off"), or
  return `""` and let the caller add the auto-merge state.

### M2. "wait" while checks fail or changes are requested; awkward review wording

- `status.mjs:140-148`. With `autoMerge` on, `checks.fail > 0` or
  `reviewDecision === "CHANGES_REQUESTED"` still produce `wait for code PR #7 to merge (review
  changes requested, checks 2✓ 1✗ 0…)`. Auto-merge will not fire until someone acts, and
  `land.md:70` tells the agent to stop.
- `REVIEW_REQUIRED` renders as `review review required` (verified).
- Fix: when `fail > 0` or the review is `CHANGES_REQUESTED`, say `fix the failing checks /
  address the requested changes in code PR #7; it merges automatically afterwards`. Map the review
  enum to readable text (`approved`, `changes requested`, `review required`).

### M3. gh failure (UNKNOWN or NONE) proposes `/sdlc:land`, which fails the same way

- `status.mjs:132`: any state other than OPEN or CLOSED returns the plain `land` command. On
  UNKNOWN (gh missing, not authenticated, offline) the agent may run land, which ends at
  `failed@pr:*` with `gh-view`. That needlessly moves the branch to `failed` (TRANSITIONS lets it
  resume, so nothing is lost). The status table hides the reason; only the handoff shows it.
- Fix: for `UNKNOWN`, return `check gh (installed, gh auth status, network), then /sdlc:land <b>`.
  That matches land's own `GhFailed` next step (`land-pr.mjs:339`).

### M4. Failed `pr:*` rows mix a live PR cell with a stale next step

- `status.mjs:183-184`. `waiting` uses `resumeAt` (so it is live), but `proposed` uses `s.stage in
  WAITS_ON`, so a `failed@pr:*` row takes `last_error.next_action`.
- Example: `failed@pr:code-merging` "closed without merging". The user reopens the PR and
  auto-merge comes back on. The PR column shows `code #7 OPEN`, while next still says `reopen code
  PR #7 …; or abandon`. Not harmful, because land resumes, but confusing.
- `landing-pr-closed` (`doctor.mjs:198`) also skips failed rows, so a closed PR after a failed
  pass is reported only as `failed-branches`.
- Fix: for failed `pr:*` rows whose live waiting PR is OPEN or MERGED, prefer `prNextAction`. At
  least document the choice. Include `failed@pr:*` in `landing-pr-closed`.

### M5. Two definitions of "pr mode" disagree in the handoff

- `prMode` (`status.mjs:30`) counts `cfg.landing.mode === "pr"`. `stageLine` (`status.mjs:218`)
  does not.
- At `awaiting-decision` under `mode: pr`, the handoff says `Landing mode: pr` (the orchestrator
  keys on that line) but draws the local stage line (`landing:docs-merged-local → …`).
- `landed`, `cleaned` and `abandoned` branches that landed *locally* before the config switched to
  `pr` are also labelled `Landing mode: pr`.
- Fix: one helper, used by both. Exclude terminal stages without `landing_mode`.

### M6. `gh auth status` can fail for an unrelated host

- `doctor.mjs:181`. Recent gh versions exit non-zero from `gh auth status` when *any* configured
  host has a bad token. A user with a valid github.com login and a stale GHE token gets
  `gh-auth` error.
- Fix: `gh auth status --hostname <host of the remote>`, or probe with
  `gh repo view --json name` in `mainRoot` (and in the docs checkout).

### M7. `--accept-docs-rewrite` is added by the agent without the user seeing the "check" step

- `land.md:32, 54, 72-74`. The engine's next step reads `check the rewritten docs branch, open a
  docs PR for it if there is none, then land <b> --accept-docs-rewrite`.
- The command lets the agent add the flag on its own. The `pr:*` confirmation "covers continuing
  the land", so the user may never see that commits are about to be dropped from what land
  follows.
- Fix: when the next step names `--accept-docs-rewrite`, show the whole next-step line and ask a
  specific yes ("accept the rewritten docs branch?") before adding the flag.

### M8. WORKFLOW.md lifecycle section still describes local mode only

- `docs/WORKFLOW.md:355-381`.
- The mermaid diagram has no `pr:*` stages.
- "`abandon` is allowed from every stage before `docs-pushed`" is wrong in pr mode: only
  `pr:code-merging`, and only while the code PR is not merged.
- The `pr-merged-externally` / `--docs-only` paragraph does not say it is local-only.
- `land.md:75-76` also omits that abandon leaves the code PR open (with a warning) and is refused
  when the docs are already on main.
- Fix: add a pr-mode branch to the diagram (`AD -- landing.mode pr --> PCM[pr:code-merging] -->
  PDM --> PBM --> L`, plus `PCM -.-> L` when there are no docs). Qualify the two sentences.

---

## Tests (`tools/sdlc-lint/test/land-pr-mode.test.mjs:445-549`)

- **"doctor does not report docs-without-code while the bump PR waits" proves nothing.** I removed
  the exclusion at `doctor.mjs:166` in a scratch copy and the test still passes. `prepared()`
  never records `docs_commit` or `docs_published`, so `docsShas` is empty and `docsOnMainLocally`
  is false no matter what. Fix: set `docs_commit` to the docs tip in the state (as the
  orchestrator's `mark` does) before asserting. Add the negative case from I3: docs PR merged at
  `pr:code-merging` must report.
- "status names the PR each pr stage waits on…" is a good end-to-end test. It pins the literal
  `(auto-merge is on)` text only because the fake gh returns no checks or review. It never sees a
  bump-stage wait or a conflicting bump (I1).
- "a closed code PR points at reopen or abandon, a conflicting one at the conflicts" covers the
  code kind only. There is no docs-kind CLOSED (`reopen docs PR … or open a new docs PR`) and no
  bump-kind CLOSED or CONFLICTING.
- "doctor in pr mode checks gh…": the "not installed" case only works because the fake gh returns
  ENOENT for any non-`pr` subcommand. That is acceptable, but it reads like a side effect; an
  explicit ENOENT exec would be clearer.
- Missing coverage:
  - gh failure in status: `waiting.state === "UNKNOWN"`, the reason in the handoff, the next step
    (M3).
  - `failed@pr:*` rows: next step and PR cell (M4).
  - Docs PR queried after the task worktree is gone (I2).
  - `renderStatus`/`prCell` output for a pr row. No test renders the table.
  - Local-mode rows unchanged with `landing.mode: local`: only `derived` is checked (in the
    external test). There is no assertion that `pr_mode` is false and that the handoff has no
    "Landing mode" or "Landing pull requests" lines.
  - `landing-pr-closed` for a docs PR (the cwd path from I2).

## Test run

- `node --test tools/sdlc-lint/test/land-pr-mode.test.mjs` on an exported copy of the branch:
  **31/31 pass**, 0 fail (387 s).
- Mutation check: with the `PR_LANDING` exclusion removed from `doctor.mjs:166`, the test "doctor
  does not report docs-without-code while the bump PR waits" **still passes**. That confirms the
  test above proves nothing.
- `prNextAction` was called directly: a conflicting bump PR with auto-merge on returns
  `wait for bump PR #9 to merge (auto-merge is on), …` (I1). `REVIEW_REQUIRED` renders as
  `review review required` (M2).
- `git rev-parse --show-toplevel` in an empty subdirectory returns the parent repo, which confirms
  how I2 happens.
