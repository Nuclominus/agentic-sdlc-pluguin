---
pr: 278
date: 2026-12-01
author: Nuclominus
type: feat
plugins: [sdlc]
roadmap: null
files_changed: 19
---

# PR #278 — status, per-branch handoff and the /sdlc:land command

> `feat` · merged 2026-12-01 · by @Nuclominus

## Summary

This is the fourth of six PRs in the docs-repo series. It adds the handoff the owner asked for:
where each task branch stands and what its PR merge stage is.

- `status` lists every task branch with its stage and the next command to run.
- `status <branch> --handoff` renders and saves a per-branch handoff markdown.
- `/sdlc:land` is the one user-facing command over `setup`, `status`, `abandon`, `cleanup` and
  `land`.

The guiding rule is that the "Next step" in the handoff is always a command `land` will accept at
that stage. The orchestrator wiring (seal the run, then show the handoff at the end of a run)
follows in PR-5. A project without a `docs_repo` key is unaffected.

## What changed

- **`status [<branch>] [--all] [--handoff] [--json]`** (`status.mjs`)
  - It never fetches and never writes the state file. `--handoff` writes only
    `<git-common-dir>/sdlc/land/<key>.md`, beside the state file.
  - The list form prints `branch | stage | runs | docs↑ | PR | next`, a merge-lock line, and any
    corrupt state files with a `/sdlc:doctor` hint. `cleaned` and `abandoned` are hidden unless
    `--all` is passed.
  - The handoff has five sections: Where it stands, Runs, Pull request, Merge stage (the D18 line
    with the current stage marked) and Next step.
- **Next step mapping.** The next step is derived from the stage, then overridden in this order:
  - Open runs come first: an unsealed `.checkpoint` gives "finish or seal run(s)", by the same rule
    `land` refuses on (D23).
  - A PR merged on GitHub gives `--docs-only` (D19), but only when the branch tip is already an
    ancestor of the remote base, which is `land --docs-only`'s own precondition.
  - A failure recorded by `land` comes next, rewritten from the CLI form `land <b>` to
    `/sdlc:land <b>`. It counts only while current: at `failed`, or at `awaiting-decision` with no
    newer transition. An older one is shown as an earlier attempt.
  - A branch whose docs are on docs main without its code blocks every other land. A branch whose
    docs may be there is a likely blocker, and gets an "If you insist" escape hatch.
- **`prStatus`** (`pr.mjs`) reads `gh pr view` with a 10 s timeout and a 16 MB buffer.
  - Any spawn error gives `UNKNOWN`, and a missing `gh` or a timeout stops `gh` for the rest of the
    listing, so `status` never stalls.
  - A PR that differs from the one stored by `mark --pr` is ignored, matched by number when both
    are known and otherwise by normalised URL.
  - A branch named like a PR number (`123`, `#12`) is not queried, since `gh` would read it as one.
- **`/sdlc:land`** (`commands/land.md`)
  - It shows the handoff, asks for a yes, lands, and shows the handoff again.
  - It offers no landing during an open run or at `setup`, `in-progress`, `landed`, `cleaned` or
    `abandoned`. At `docs-committed` or `pr-open` it runs `mark <b> awaiting-decision` after the
    yes, then `land`.
  - The two discard flags need an explicit yes in the same turn. A non-interactive session prints
    the commands and never blocks.
- **State hardening.** The shared state parser now rejects valid JSON that is not a land state
  (not an object, no `branch`, unknown `stage`, non-list `runs` or `history`).
  - `status` lists such a file as corrupt instead of crashing.
  - `land`, `mark`, `abandon` and `setup` refuse it, naming the file. Before, they read `null` as
    "no state", and `setup` would have overwritten it.
- `unsealedRuns` moves from `land.mjs` to `guards.mjs`, so `status` and `land` share one rule.
- **Testing.** `land-status.test.mjs` has 39 tests, with an injected `gh` and real-git fixtures:
  - every next-action mapping, including open runs, stale failures and both kinds of blocker;
  - squash-merged and reused-branch PRs;
  - `gh` missing, timing out or returning a huge output;
  - stale, unreadable and foreign locks;
  - malformed state files.
  
  The full suite has 1337 passing tests.
- **Review history.**
  - Per-task reviews, a final whole-branch review, a fix wave and a focused re-review came first.
    Then an independent read-only review found eight issues, all fixed in two follow-up commits
    before merge, and two re-reviews came back clean.
  - The most useful catches:
    - a likely blocker that was itself told to land while another branch sat at `docs-pushed`;
    - an old merged PR of a reused branch name, or a squash merge, producing a `--docs-only` next
      step that `land` refuses;
    - a state file holding `null` or `{}` crashing `status`.

## Changed areas

- [[components/sdlc]]
- [[architecture/docs-repo-worktrees]]

## Decisions & rationale

- [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]]: the decision this implements.
  - D16, D17: one machine state file, with the status table and the handoff markdown as its two
    renders, stored beside it.
  - D18: the stage machine, drawn in the handoff with the current stage marked.
  - D19: PR state from `gh`, `UNKNOWN` on any failure, and `pr-merged-externally` with
    `land --docs-only`. This PR narrows the derivation to branches already in the remote base.
  - D20: the handoff after every `land` and `abandon` and on demand. The end-of-run display is
    PR-5.
  - D21, D23: no landing offer, and no `mark`, while a run is open.
  - D25: one `/sdlc:land` command with `setup | status | abandon | cleanup`, bare = land.

## Planning

- [[planning/roadmap]]: advances K3. This is PR-4 of 6.
- Backlog K3-f (`--docs-only` after a squash or rebase merge) stays open. `status` no longer
  offers the refused step, but `land` still has no docs-only path for such a merge.
- Next is PR-5: the pipeline orchestrator seals the run, shows the handoff at the end of a run and
  asks "land now?".

---
_Auto-generated by `tools/brain-sync`. Frontmatter and the index are machine-owned; every prose section, Summary included, is meant to be enriched — but `sync --pr` rewrites the whole file, so enrich after running it._
