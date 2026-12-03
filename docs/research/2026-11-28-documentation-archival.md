# Research — Quarterly archival of SDLC documentation with a navigable archive index

- **Date:** 2026-11-28 (measurements taken on `develop` at `c412747`)
- **Question:** The SDLC documentation keeps growing. How do we shrink it (archive, move to another
  repo, or delete) and still keep a "roadmap of what came before"? The leading idea: once a quarter,
  archive everything two or more quarters old, and generate an index over the archive. An agent
  should be able to tell which archive, and which section of it, holds a record without loading the
  archive.
- **Corpora:** (1) the `.brain/` Second Brain vault; (2) the `docs/plans/` run artifacts that the
  `sdlc` plugin writes in end-user projects.
- **Claim markers:** **[S]** = sourced (a URL, or `file:line` in this repo); **[M]** = measured in
  this repo with a shell command; **[I]** = my inference or recommendation.

> **Why this note is in `docs/research/` and not in the vault.** A vault note must be listed in a
> `_moc-*` index, or `check` fails (`tools/brain-sync/lib/check.mjs:83-85`) **[S]**. The natural home
> is `.brain/planning/`. Its `_moc-planning.md` is hand-curated, not machine-owned, so adding a row
> there is allowed. This research task, though, was scoped to create exactly one new file and edit
> none. To promote the note later, move it to `.brain/planning/archival.md` with a `status: planned`
> frontmatter (`.brain/_templates/plan.md`) and add one row to `.brain/planning/_moc-planning.md` in
> the same commit.

---

## TL;DR

1. **Today the problem is modest. It is the growth that needs bounding.** The vault is 217 Markdown
   files and 964 KB. `changes/` holds 140 files and 420 KB (44% of the vault) and is the only part
   that grows with every PR **[M]**. The vault is not auto-loaded: what every session loads is
   `CLAUDE.md` plus its two imported rules, 7.9 KB in total **[M]**. So the growth costs (a) the
   `changes/_moc-changes.md` index, 16.6 KB and about 117 B per PR, (b) Grep noise (30–50% of
   vault hits for common terms come from Q2+Q3 change notes) **[M]**, and (c) graph and search
   clutter for people browsing.
2. **Recommendation: a hybrid with three tiers.** *Hot* is the current quarter plus the last
   completed one. *Warm* is an in-tree, in-vault `.brain/archive/<YYYY-Qn>/` folder with a generated
   per-quarter summary MOC. *Cold* is optional and comes later: delete the warm quarter folder and
   keep only its summary, which points at `git show <sha>:<path>`. An archive branch, a separate
   repo, a submodule or a history rewrite each costs more (CI, link and retrieval friction) than the
   ~0.4 MB they would remove **[I]**.
3. **Archive only `changes/` mechanically. Never archive ADRs.** Superseded ADRs are kept and marked,
   not removed (Nygard **[S]**). ADRs carry 513 inbound wikilinks and 9 path references from outside
   the vault, and `plugins/` and `tools/` mention them 400 times **[M]**. Move `planning/` track
   notes only by hand, and only once they are `done`/`shipped`.
4. **Cutoff rule:** run on the first working day of quarter `Qc`. Archive every change note whose
   frontmatter `date` falls in a quarter `≤ Qc − 2` ("two or more quarters old", the owner's
   wording). Run today (2026-Q4), that moves 2026-Q2: 15 notes, 12.6 KB. Run on 2027-01-0x, it moves
   2026-Q3: 109 notes, 340.6 KB **[M]**. A `--keep` knob allows the stricter `≤ Qc − 3`.
5. **The archive index is a two-level MOC.** `archive/_moc-archive.md` has one row per quarter: PR
   range, ADR range, a one-line headline and a link. `archive/<Q>/_moc-<Q>.md` holds a frontmatter
   block, an overview, *Shipped*, *Decisions taken* (wikilinks to the hot ADRs), *Tracks advanced*,
   *By component*, and a machine table of every archived note. An agent reads ~1–2 KB to find the
   quarter, then one section to find the note path. This is the pattern Claude Code itself uses for
   `MEMORY.md`: an index loaded up front, topic files read on demand **[S]**.
6. **`brain-sync` needs one new verb and four guards.** The verb is
   `archive --quarter|--keep [--apply]`. The guards: `sync --pr` must not resurrect an archived
   note; `--backfill` must skip archived PRs; `check` must validate archived frontmatter and reject
   a PR noted twice; and the `workflow_dispatch` reconcile, which runs `sync --backfill`
   (`.github/workflows/brain-sync.yml:39`) **[S]**, must stop rewriting the vault wholesale. Left
   as is, it would recreate every archived note in `changes/` and also wipe enriched prose.
7. **`docs/plans/` (end-user projects) needs a plugin-shipped equivalent.** Move old run folders to
   `docs/plans/_archive/<Q>/` with an `_index.md`, rotate `_journal.md` per quarter (the
   session-recorder reads and rewrites the whole journal on every run,
   `plugins/sdlc/agents/session-recorder.md:71` **[S]**), and teach the rollup to include archived
   telemetry. Today the rollup scans one level only, so it would silently drop archived runs from
   `/sdlc:report` (`plugins/sdlc/tools/rollup/rollup.mjs:284-290`) **[S]**. In *this* repo,
   `docs/plans/` is gitignored (`.gitignore:6`) **[S]** and holds 2 runs, so nothing is needed here.
8. **The next step is an ADR, then one PR for the `brain-sync` archive verb and `check` changes.**
   Run the verb in dry-run mode first. The first real archive (2026-Q2, 15 notes) is a cheap pilot
   before the 109-note 2026-Q3 move in January.

---

## 1. Current-state measurements

### 1.1 `.brain/` vault — size per pillar **[M]**

Command: `find`, `du`, and `cat | wc -c` per folder.

| Folder | Files | Bytes (Markdown) | Notes |
|---|---:|---:|---|
| `changes/` | 140 (139 notes + MOC) | 419,586 | one note per merged PR; PR #1 … #270 |
| `decisions/` | 44 (43 ADRs + MOC) | 265,052 | ADR-0001 … ADR-0043; 1 `superseded` (ADR-0002), 2 `proposed` |
| `planning/` | 12 | 210,957 | 11 notes: roadmap, backlog, 9 track specs (4 done/shipped, 2 in progress, 3 planned/measured) |
| `architecture/` | 5 | 38,355 | |
| `components/` | 10 | 25,380 | 7 are ~0.9 KB "retired, merged into android-foundation" stubs |
| `releases/` | 1 | 1,178 | |
| root (`README`, `_moc-root`) + `_templates/` | 6 | ~3,200 | |
| **Total** | **217 `.md`** | **963,734** | ≈ 240k tokens at a rough 4 chars/token **[I]** |

The git object store is 4.98 MiB packed (`git count-objects -vH`) **[M]**, so on-disk repository
size is not the pressure.

### 1.2 Growth over time **[M]**

Change notes by frontmatter `date`:

| Quarter | Notes | Bytes |
|---|---:|---:|
| 2026-Q2 (June only) | 15 | 12,652 |
| 2026-Q3 | 109 | 340,587 |
| 2026-Q4 (to 11-28) | 15 | 49,712 |

By month: Jun 15, Jul 56, Aug 7, Sep 46, Oct 6, Nov 9. The rate is very bursty and averages about
26 PRs a month. Notes average 3.0 KB. The early ones are smaller: 31 notes from June and July
still carry the un-enriched `_Enrich:` placeholder **[M]**.

Files added to `.brain/` per month (`git log --diff-filter=A`): Jul 123 (bootstrap plus backfill),
Aug 9, Sep 68, Oct 9, Nov 11. ADRs: 19 in Jul, 1 in Aug, 19 in Sep, 3 in Oct, 2 in Nov **[M]**.

### 1.3 What an agent loads **[M]**

| What | Bytes | When |
|---|---:|---|
| `CLAUDE.md` + `@.claude/rules/second-brain.md` + `@.claude/rules/pr-review-offer.md` | 738 + 5,581 + 1,610 = 7,929 | every session in this repo (imports load with the importing file **[S]** code.claude.com/docs/en/memory) |
| `changes/_moc-changes.md` | 16,635 (139 rows × ~117 B) | on demand, when an agent "consults the vault" (`.claude/rules/second-brain.md:18`) |
| all other MOCs + root + README | 7,755 | on demand |
| full-vault Grep | grows with the corpus | `project-researcher` reads `.brain/` first (`plugins/sdlc/agents/project-researcher.md:44`) **[S]** |

The vault is a pull-based corpus, so archiving does not shrink the per-session baseline. It bounds
the on-demand index and the Grep noise. For common terms, the share of vault hits that come from
2026-Q2/Q3 change notes alone **[M]**:

| term | vault files hit | of which Q2+Q3 change notes |
|---|---:|---:|
| `resume` | 53 | 27 |
| `telemetry` | 71 | 28 |
| `hook` | 49 | 18 |
| `worktree` | 25 | 8 |
| `cost-cap` | 18 | 7 |

### 1.4 Link topology: change notes are nearly leaves **[M]**

- Wikilinks by target pillar: `decisions/` 513, `planning/` 243, `components/` 206, `changes/`
  156, `architecture/` 63.
- Of the 156 `[[changes/...]]` links, 139 are index rows, 3 come from `README.md`, `_moc-root.md`
  and `_templates/adr.md` (all pointing at `changes/_moc-changes`), and **only 14 are note-to-note
  links**, all inside 2026-Q3 (e.g. PR-108 → PR-103/104/107, PR-212 → PR-208).
- No note in `components/`, `architecture/`, `planning/` or `decisions/` links into a specific
  change note. The ADR template forbids it (`.brain/_templates/adr.md`, "Implemented by: #<pr> …
  NOT `[[changes/...]]`") **[S]**.
- In the other direction, change notes link out heavily: 103/139 link `components/`, 94 link
  `decisions/`, 66 link `planning/`, 21 link `architecture/`. Archived notes therefore depend on
  those pillars staying in place. This is another reason not to move ADRs.

So moving change notes breaks at most the 14 intra-quarter links. Those are rewritten in the same
operation.

### 1.5 `docs/plans/` corpus

- **Definition [S]:** per-run folders `docs/plans/{task_slug}/` hold phase artifacts (`0X-*.md`),
  `_brief.md`, `_telemetry.json`, `report.html` and `.checkpoint/`
  (`plugins/sdlc/skills/pipeline-orchestrator/SKILL.md` Step 5 summary, ~line 1770). The cumulative
  journal is `docs/plans/_journal.md`, written by `session-recorder`
  (`plugins/sdlc/agents/session-recorder.md:26,33`). Its "Exists" path reads the whole journal and
  writes it back with the new entry on top (`session-recorder.md:71-72`). Cross-run readers:
  `rollup.mjs:278-310` scans `docs/plans/*/_telemetry.json` one level deep; `report/cli.mjs:31`
  reads one run.
- **This repo [M]:** `docs/plans/` is gitignored (`.gitignore:6`), along with `docs/superpowers/` and
  `docs/reports/`. It holds 2 runs plus the journal (756 B, 2 entries) and a log. One complete run
  (`investigate-google-artemis-integration`) takes 52 KB: `01-business-analysis.md` 32.4 KB,
  `report.html` 15.7 KB, `_telemetry.json` 2.7 KB, `_brief.md` 0.3 KB. The other run folder keeps
  only `.checkpoint/` (3.9 KB).
- **Telemetry carries `started_at`/`completed_at`** **[M]**, so a run's quarter is
  machine-derivable.
- **No end-user sample was found on this machine** **[M]**. Real-world `docs/plans/` growth and
  whether end-user projects commit it are **unverified**. The plugin does not say whether
  `docs/plans/` should be committed or gitignored **[M]** (grep of `plugins/sdlc`, `docs/`).

---

## 2. What the primary sources say

### Obsidian
- "Excluded files will be hidden in Search, Graph View, and Unlinked Mentions." They are "less
  noticeable" in the Quick Switcher and link suggestions **[S]** obsidian.md/help/settings. Excluding
  hides files but does not delete them, so links into an excluded folder should still resolve
  **[I]**.
- "When enabled, Obsidian automatically updates internal links when you rename a file" **[S]**
  obsidian.md/help/settings; obsidian.md/help/links. This vault sets `"alwaysUpdateLinks": true` in
  `.brain/.obsidian/app.json` **[M]**. A move done in Obsidian would therefore rewrite links, but
  `brain-sync` runs in CI without Obsidian, so the tool must rewrite links itself **[I]**.
- A user bug report says excluded files reappear when searching with `file:`/`path:` qualifiers.
  This is a forum report, not official documentation **[S, unofficial]**
  forum.obsidian.md/t/files-and-links-excluded-files-not-hidden-in-search/106205.
- The JSON key under which "Excluded files" is persisted in `app.json` is **unverified**. Set it once
  from the Obsidian UI and commit the resulting `app.json`.

### Git
- Git does not record moves; it detects them. `diff.renames` "Defaults to `true`", and the default
  similarity threshold for `-M` is 50% **[S]** git-scm.com/docs/git-diff.
- `git log --follow` will "Continue listing the history of a file beyond renames (works only for a
  single file)" **[S]** git-scm.com/docs/git-log.
- `git blame`: "The origin of lines is automatically followed across whole-file renames" **[S]**
  git-scm.com/docs/git-blame.
- **Verified empirically [M]** (git 2.33, scratch repo, real note PR-108): moving it into
  `archive/2026-Q3/changes/` and rewriting its 3 `[[changes/…]]` links registered as a 95%-similar
  rename. `git log --follow` listed all 3 commits, `git blame` attributed 102/106 lines to the
  original commit, and after a later `git rm`, `git show <sha>:<path>` returned the note.
- Sparse checkout: "Reduce your working tree to a subset of tracked files". It is marked
  "EXPERIMENTAL" **[S]** git-scm.com/docs/git-sparse-checkout. This is a client-side view, not an
  archival mechanism, and CI and every agent would have to opt in **[I]**.
- Partial clone lets clients skip objects and "demand fetch" them later. It "requires that the user
  be online and the origin remote or other promisor remotes be available" **[S]**
  git-scm.com/docs/partial-clone.
- Submodules keep "the history of both projects separate". The superproject's gitlink pins "the
  commit that the superproject expects", and a fresh clone needs `git submodule update --init`
  **[S]** git-scm.com/docs/gitsubmodules, git-scm.com/docs/git-submodule.
- An orphan branch: `git switch --orphan <new-branch>` will "Create a new unborn branch … All tracked
  files are removed" **[S]** git-scm.com/docs/git-switch.
- History rewriting: git-filter-repo is "a destructive operation which should not be used lightly".
  "all commit IDs (starting with the first one where changes are made) are modified". The
  maintainers write that "the easiest way to clean up other clones is to make everyone delete their
  existing clones and reclone", and that forges may keep refs such as `refs/pull/*` **[S]**
  github.com/newren/git-filter-repo (Documentation/git-filter-repo.txt). The `--invert-paths --path
  <dir>` form drops a directory from all history **[S]** same.

### ADR lifecycle and changelog conventions
- Nygard: "If a decision is reversed, we will keep the old one around, but mark it as superseded.
  (It's still relevant to know that it *was* the decision)". "Numbers will not be reused." ADRs are
  short, one or two pages **[S]**
  cognitect.com/blog/2011/11/15/documenting-architecture-decisions.
- MADR status values: `proposed | rejected | accepted | deprecated | … | superseded by ADR-0123`
  **[S]** adr.github.io/madr. adr.github.io defines the "decision log" as the collection of ADRs
  **[S]**. Neither source gives guidance on archiving or deleting ADRs **[S]**.
- Keep a Changelog: changelogs are "for humans", have "an entry for every single version", put "The
  latest version comes first", group changes by type, and keep an `Unreleased` section **[S]**
  keepachangelog.com/en/1.1.0. Its period grouping is by release, which suggests per-quarter
  "Shipped" sections should list release versions **[I]**.

### Agent context loading (Anthropic)
- `CLAUDE.md` files above the working directory "are loaded at launch. Files in subdirectories load
  on demand." Imports "don't reduce its context cost". Target "under 200 lines per CLAUDE.md file"
  **[S]** code.claude.com/docs/en/memory.
- Auto memory loads only "the first 200 lines or 25KB of `MEMORY.md`". Claude keeps it "concise by
  moving detailed notes into separate topic files" **[S]** same. This is exactly the
  index-loaded, detail-on-demand shape proposed here.
- Context engineering: agents "maintain lightweight identifiers (file paths, stored queries, web
  links, etc.)" and "use these references to dynamically load data into context at runtime".
  Context is "a finite resource with diminishing marginal returns" **[S]**
  anthropic.com/engineering/effective-context-engineering-for-ai-agents.

---

## 3. Options compared

| Option | What shrinks | Links / `check` | Retrieval by an agent | CI / tooling cost | Reversibility | Verdict |
|---|---|---|---|---|---|---|
| **A. In-tree archive folder in the vault** (`.brain/archive/<Q>/changes/…`) | Hot index; hot Grep scope if agents follow the rule; Obsidian search and graph via Excluded files | Wikilinks keep resolving after the archive verb rewrites them; `check` index completeness passes because the quarter MOC lists the notes (`isMoc` matches `_moc-*` anywhere, `check.mjs:30`) | Plain `Read` of a path named by the index | Low: one new verb plus guards | Trivial (`git mv` back); history follows renames **[M]** | **Warm tier: yes** |
| **B. Orphan archive branch** (`brain-archive`) | Working tree and Grep surface (fully) | Hot → archive wikilinks impossible; index must use plain `ref:path` text | `git show brain-archive:<path>`; Obsidian cannot browse it without a second worktree | Medium: the Action must commit to two branches; branch protection | Medium | No: friction without a size win (blobs stay in the same repo) |
| **C. Separate archive repo** | This repo's tree (and history only if combined with a rewrite) | Same as B, plus cross-repo URLs | Needs a clone or `gh api`; `project-researcher` Bash allows only local `git`/`gh pr|issue` (`project-researcher.md:54`) **[S]** | High: token for a second repo, two CIs | Medium | No at this scale |
| **D. Submodule** | Default checkout, if not initialised | Breaks Obsidian unless initialised; gitlink pinning **[S]** | `git submodule update --init` first | High: every contributor and CI must init **[S]** | Medium | No |
| **E. Sparse-checkout / partial clone** | Local working tree / transfer only | Unchanged | Unchanged | Per-client opt-in; sparse-checkout is "EXPERIMENTAL" **[S]** | n/a | Not an archival strategy |
| **F. Delete, keep a summary** (git history is the archive) | Tree, Grep, Obsidian, everything except `.git` | Summary must use plain `git show <sha>:<path>` text; wikilinks to deleted notes would fail `check` | `git show <sha>:<path>`, already in the researcher's allowlist **[S]** | Low | High: `git revert`, or `git checkout <sha> -- <dir>` | **Cold tier: later, optional** |
| **G. History rewrite** (filter-repo `--invert-paths`) | Clone size too | Same as F, but old SHAs vanish and every pointer breaks | Lost unless exported first | Very high: every clone must be re-cloned; forge refs linger **[S]** | None | No: the repo pack is 5 MiB |
| **H. Hybrid A → F** (hot / warm / cold) | Grows with need | Wikilinks while warm; plain SHA pointers once cold | Index → path → `Read`, or → `git show` | Low, staged | Per tier | **Recommended** |

---

## 4. Recommended design

### 4.1 Tiers
- **Hot:** `changes/` holds notes from the current quarter and the last completed quarter (cutoff
  `≤ Qc − 2` goes to warm). `changes/_moc-changes.md` lists only these. No change is needed there:
  `buildChangesIndex` reads the top level of `changes/` only (`tools/brain-sync/lib/index.mjs:17`)
  **[S]**.
- **Warm:** `.brain/archive/<YYYY-Qn>/changes/<unchanged-filename>.md`. Keeping the filename keeps the
  `YYYY-MM-DD-PR-<n>-<slug>` key, so PR → quarter → path is derivable **[I]**.
- **Cold (optional, later):** when the warm tier passes a threshold the owner chooses (suggested:
  more than 8 quarters, or warm larger than hot ×3), `git rm` the oldest quarter's `changes/` folder
  and keep its `_moc-<Q>.md`. The note table switches from wikilinks to plain
  `git show <sha>:<path>` lines, where `<sha>` is the last commit that contained the folder **[I]**.
  This is the owner's "deletion, but the roadmap remains". Retrieval was verified in §2 **[M]**.

### 4.2 Cadence and cutoff
- Trigger: a scheduled workflow, or the maintainer, runs it once at the start of each calendar
  quarter, in the same window as `/release`. Make it a PR, never a direct push, so review sees the
  generated summary **[I]**.
- Rule: with `Qc` = the quarter of the run date (UTC), archive every hot change note whose
  frontmatter `date` quarter is `≤ Qc − 2`. The quarter is computed from the machine-owned `date`
  field, never from file mtime or git dates **[I]**.
- `--keep N` (default 1 completed quarter hot) allows the stricter "two *full* quarters elapsed"
  reading (`N = 2` ⇒ `≤ Qc − 3`). Effect on today's corpus **[M]**:

  | Run date | `--keep 1` archives | `--keep 2` archives |
  |---|---|---|
  | 2026-11-28 (Q4) | 2026-Q2: 15 notes / 12.6 KB | nothing |
  | 2027-01-0x (Q1) | 2026-Q3: 109 notes / 340.6 KB | 2026-Q2: 15 notes |
  | 2027-04-0x (Q2) | 2026-Q4 | 2026-Q3 |

- Idempotent: an already-archived quarter is a no-op. The verb never touches `decisions/`.

### 4.3 Archive index format

`archive/_moc-archive.md` (listed from `_moc-root.md` under Pillars) is the root index, one row per
quarter, newest first:

```markdown
# Archive — Map of Content
> Older change notes, one folder per quarter. Read this first; open a quarter MOC only when needed.

| Quarter | PRs | Releases | ADRs dated in quarter | Headline | Index |
|---|---|---|---|---|---|
| 2026-Q3 | #16–#234 (109) | 1.2.0–4.2.0 | ADR-0003 … ADR-0038 | Telemetry & cost, Track H fidelity, agents-in-core, multi-host | [[archive/2026-Q3/_moc-2026-Q3]] |
| 2026-Q2 | #1–#15 (15) | 0.4.0–1.1.0 | ADR-0001, ADR-0002 | Marketplace bootstrap, stack provider pattern | [[archive/2026-Q2/_moc-2026-Q2]] |
```

(The PR ranges, release ranges and ADR ranges above come from today's vault and `CHANGELOG.md`
**[M]**. The headlines are illustrative.)

`archive/<Q>/_moc-<Q>.md` is the per-quarter summary. Its `_moc-` prefix makes it a MOC for `check`
(`check.mjs:30`), so the notes it lists count as indexed:

```markdown
---
quarter: 2026-Q3
range: 2026-07-01..2026-09-30
archived_on: 2027-01-02
notes: 109
pr_min: 16
pr_max: 236
---
# 2026-Q3 — Archive summary

## Overview            <!-- human/LLM-written, 5–10 lines; frozen after the archive PR merges -->
## Shipped             <!-- machine: CHANGELOG version headings dated in range -->
## Decisions taken     <!-- machine: ADRs whose `date:` is in range → [[decisions/ADR-…]] (hot, always resolve) -->
## Tracks advanced     <!-- machine: roadmap tags + [[planning/…]] links counted from the notes -->
## By component        <!-- machine: per plugin, PR count + one row per PR title -->
## Notes               <!-- machine: full table, the lookup surface -->
| Date | PR | Type | Components | ADRs linked | Note |
|---|---|---|---|---|---|
| 2026-09-29 | #228 | feat | sdlc | ADR-0036 | [[archive/2026-Q3/changes/2026-09-29-PR-228-…]] |
```

How an agent looks something up **[I]**:
- **By PR number:** find the root-index row whose PR range covers it, then open that quarter MOC's
  *Notes* table. Every archived note has the same four sections (Summary, Changed areas, Decisions
  & rationale, Planning; `render.mjs:49-63` **[S]**), so a pointer can name the section, e.g.
  `…/PR-228-….md#Decisions & rationale`.
- **By decision:** the ADR (always hot) carries "Implemented by: #NNN" as plain text, and the PR
  number leads to the quarter as above.
- **By topic:** read the *Overview* and *By component* sections of the candidate quarters. That is
  1–3 KB each, instead of the ~340 KB of notes.

**Section ownership.** The machine sections are regenerated only when a quarter is first archived.
After that the summary is frozen (archived notes are immutable), so the "`sync` wipes enriched
prose" failure (`.claude/rules/second-brain.md`, "Enrich AFTER the tool runs") cannot recur
**[I]**.

### 4.4 What is archived, and what is not
- **`changes/`:** archived mechanically by date (above).
- **`decisions/`:** **never archived.** Reasons:
  - Nygard keeps superseded decisions on purpose **[S]**.
  - ADRs are the link hub: 513 inbound wikilinks, 9 `.brain/decisions/` path references outside
    the vault (e.g. `plugins/sdlc/skills/pipeline-orchestrator/SKILL.md:150`), and 400 `ADR-00NN`
    mentions under `plugins/` + `tools/` **[M]**.
  - The whole decision log is 265 KB and its MOC is 2.7 KB, so it is not the growth driver **[M]**.
  - Lifecycle is handled in place, through `status: superseded|deprecated` plus `supersedes:` in the
    frontmatter (`_templates/adr.md`) **[S]**. One cheap improvement: group superseded ADRs under a
    "Superseded" heading in `_moc-decisions.md`. ADR-0002 is the only one today, with 15 inbound
    files **[M]**.
- **`planning/`:** hand-curated, so it is archived by hand and only once a note's status is
  `done`/`shipped`/`measured` and it was last touched before the cutoff. Today that would be at most
  `c2-framework-providers` (done, last touched 2026-07-23) and `h6-hook-deterministic-tail`
  (shipped, 2026-07-29) **[M]**. Planning notes have 243 inbound links, so do these moves in
  Obsidian (`alwaysUpdateLinks: true`) or with the archive verb's link rewriter **[I]**.
- **`components/`:** the 7 retired ~0.9 KB stubs stay. Each says it is kept "so existing links and
  change-note backlinks stay resolvable" (e.g. `.brain/components/koin-plugin.md`) **[S]**, and 103
  change notes link `components/` **[M]**.
- **`architecture/`, `releases/`:** current-state documents, not archived.

### 4.5 Wikilinks, Obsidian and `check`
- **Link rewrite:** at archive time, rewrite every `[[changes/<moved-basename>…]]` anywhere in the
  vault to `[[archive/<Q>/changes/<moved-basename>…]]`, keeping `#heading` and `|alias`. Today that
  touches 14 links, all inside 2026-Q3 **[M]**. Outbound links from archived notes to
  `components/`, `decisions/`, `planning/` and `architecture/` are unaffected while those pillars
  stay hot.
- **Obsidian:** add `archive/` to Settings → Files & Links → Excluded files and commit `app.json`.
  Archived notes then drop out of Search, Graph and Unlinked mentions while staying openable **[S]**.
  Agent Grep is not governed by Obsidian, so add one rule line (below).
- **`check` changes** (`tools/brain-sync/lib/check.mjs`):
  1. Line 59: apply the `pr:` frontmatter check to `^(changes|archive/\d{4}-Q[1-4]/changes)/`, not
     only `changes/`.
  2. New: **one note per PR across hot and warm.** Fail if the same `pr:` value appears in both
     `changes/` and `archive/**`, or in two archive quarters. This is the vault-wide form of the
     invariant `writeNote` enforces locally (`cli.mjs:29-35`) **[S]**.
  3. New: **quarter consistency.** An archived note's `date` must fall inside its folder's quarter,
     and the quarter MOC frontmatter `notes:` must equal its file count.
  4. Leave the cold tier out of link resolution entirely: cold pointers are plain text, so the
     existing exact-path wikilink resolver (`check.mjs:65-77`) needs no change.
  5. Optional: add `archive/_moc-archive.md` to `REQUIRED` (`check.mjs:4-16`) once it exists.

### 4.6 What `brain-sync` needs
| Change | Where | Why |
|---|---|---|
| New `archive [--keep N] [--quarter YYYY-Qn] [--apply]` (dry-run by default; prints the move list, the link rewrites, and the quarter-MOC preview) | `cli.mjs`, new `lib/archive.mjs` | the core verb |
| `sync --pr <n>` refuses (exit 2, prints the archive path) when PR `n` is already archived | `cli.mjs:24-40` `writeNote` (its prior-note scan covers top-level `changes/` only) **[S]** | otherwise a re-sync creates a second note for an archived PR |
| `sync --backfill` skips archived PR numbers | `cli.mjs:47-51` | otherwise it resurrects every archived note |
| `workflow_dispatch` reconcile changes from `sync --backfill` to "sync PRs with no note anywhere, then `reindex`" | `.github/workflows/brain-sync.yml:38-39` **[S]** | today it already destroys enriched prose (`.claude/rules/second-brain.md:52` **[S]**); after archival it would also duplicate notes |
| `listMergedPrNumbers` paginates past `--limit 500` | `lib/pr.mjs:27` **[S]** | side finding: backfill silently truncates once the repo passes 500 merged PRs (it is at #270) |
| Tests: `archive.test.mjs` (cutoff math, link rewrite with `#`/`|`, idempotency, refusal paths); `check.test.mjs` cases for archived frontmatter, duplicate PR, and quarter mismatch | `tools/brain-sync/test/` | CI runs these (`.github/workflows/ci.yml:29-32`) **[S]** |
| Rule and docs | `.claude/rules/second-brain.md`; `.brain/README.md`; a new ADR plus its `_moc-decisions.md` row | an ADR for the decision; one line telling agents: "Archived history: read `.brain/archive/_moc-archive.md` and open only the path it names; do not Grep `archive/` blindly" |

### 4.7 `docs/plans/` in end-user projects (plugin change)
- New plugin-shipped verb, e.g. `node ${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs archive [--keep N]
  [--apply]`, placed with the other dependency-free tools (`plugins/sdlc/tools/rollup/cli.mjs:2-7`
  **[S]**). It:
  1. Moves `docs/plans/<slug>/` to `docs/plans/_archive/<Q>/<slug>/` when
     `_telemetry.json.completed_at` (falling back to `started_at`, then the checkpoint `written_at`)
     falls in a quarter `≤ Qc − 2`.
  2. Writes `docs/plans/_archive/<Q>/_index.md`: slug | date | workflow | stack | cost | phases |
     the journal note | path.
  3. Moves that quarter's `## <date> · <slug>` entries from `_journal.md` into
     `_archive/<Q>/_journal.md`, and leaves a one-line "Archived: 2026-Q3 → path" pointer in the hot
     journal. Entry spans are already unambiguous because every entry ends with `---`
     (`session-recorder.md:67-69`) **[S]**.
  4. Optionally, with `--slim`, keeps only `_brief.md`, `_telemetry.json` and `report.html`. The
     phase `.md` files are ~60% of a run's bytes in the one complete sample **[M]**.
- **The rollup must include archived runs**, or `/sdlc:report` silently loses history:
  `rollupWorkspace` lists only direct children of `docs/plans/` and `continue`s past any folder
  without `_telemetry.json` (`rollup.mjs:284-290`) **[S]**. Scan `_archive/*/*/_telemetry.json`
  too, and exclude `_archive` from the slug list.
- Side effects to accept **[I]**: an archived run cannot be resumed (the `--resume` preview already
  degrades to a full run when checkpoints are missing, `plugins/sdlc/tools/resolve/plan.mjs:221`
  **[S]**). A reused slug no longer collides with the old folder (`plan.mjs:632` **[S]**).
- Host packages: any change under `plugins/sdlc/` must be re-emitted to `dist/antigravity/` (ADR-0029,
  `.brain/decisions/ADR-0029-one-ssot-emitted-host-packages.md`) **[S]**.

---

## 5. Risks and open questions

1. **Is shrinking worth it now?** The hot index would fall from 139 to ~15–30 rows, and Grep noise
   would drop by roughly a third to a half **[M]**. The per-session baseline would not change. If
   the owner's real pain is Obsidian clutter, the "Excluded files" setting alone gets most of the
   benefit at zero tooling cost **[I]**.
2. **Agents ignoring the archive rule.** Grep over `.brain/` will still hit `archive/` unless agents
   follow the rule line or the search tool honours an ignore file. Whether Claude Code's Grep honours
   a `.ignore`/`.rgignore` under `.brain/` was **not verified**.
3. **Brain-sync PR ordering.** The archive PR touches `changes/_moc-changes.md`. The existing rule
   ("merge the outstanding brain-sync PR first", `.claude/rules/second-brain.md`) applies, and a
   conflict is resolved with `reindex` **[S]**.
4. **Un-enriched notes get frozen as stubs.** 31 Jun–Jul notes still carry `_Enrich:` placeholders
   **[M]**. Decide whether archiving waits for enrichment, or whether the quarter summary
   (`## Overview`) replaces it.
5. **Cold tier and SHA stability.** Cold pointers rely on commit SHAs. Any later history rewrite
   (option G) breaks them, so these options exclude each other **[S]**/**[I]**.
6. **`CHANGELOG.md` (97.9 KB, 31 version sections) grows the same way** **[M]**. Keep a Changelog
   expects "an entry for every single version" **[S]**, so split it, don't delete: move pre-cutoff
   versions to `docs/changelog/<year>.md` with a link line. Out of scope here.
7. **End-user `docs/plans/` reality is unmeasured.** There is no sample beyond this repo's 2 runs,
   and the plugin does not say whether `docs/plans/` is committed. Both are needed before sizing the
   `--slim` default.
8. **Quarter ambiguity.** `--keep 1` (the owner's literal "two or more quarters old") and `--keep 2`
   ("two full quarters elapsed") differ by one quarter. Pick one in the ADR.

---

## 6. Sources

**External (primary)**
- Obsidian Help, Settings: https://obsidian.md/help/settings
- Obsidian Help, Internal links: https://obsidian.md/help/links
- Obsidian forum bug report (unofficial): https://forum.obsidian.md/t/files-and-links-excluded-files-not-hidden-in-search/106205
- git-diff (`-M`, `diff.renames`): https://git-scm.com/docs/git-diff
- git-log (`--follow`): https://git-scm.com/docs/git-log
- git-blame (rename following, `-C`/`-M`): https://git-scm.com/docs/git-blame
- git-sparse-checkout: https://git-scm.com/docs/git-sparse-checkout
- Partial clone: https://git-scm.com/docs/partial-clone
- git-submodule / gitsubmodules: https://git-scm.com/docs/git-submodule, https://git-scm.com/docs/gitsubmodules
- git-switch (`--orphan`): https://git-scm.com/docs/git-switch
- git-filter-repo README and manual: https://github.com/newren/git-filter-repo, https://raw.githubusercontent.com/newren/git-filter-repo/main/Documentation/git-filter-repo.txt
- Michael Nygard, "Documenting Architecture Decisions" (2011): https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions
- adr.github.io: https://adr.github.io/ ; MADR: https://adr.github.io/madr/
- Keep a Changelog 1.1.0: https://keepachangelog.com/en/1.1.0/
- Claude Code, "How Claude remembers your project": https://code.claude.com/docs/en/memory
- Anthropic Engineering, "Effective context engineering for AI agents": https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents

**In-repo**
- `tools/brain-sync/cli.mjs` (`writeNote` 24-40, backfill 45-51, reindex 59-69, check 70-74)
- `tools/brain-sync/lib/check.mjs` (REQUIRED 4-16, `isMoc` 30, frontmatter 59-63, links 65-77, index completeness 83-85)
- `tools/brain-sync/lib/index.mjs:16-39`, `lib/render.mjs:19-67`, `lib/pr.mjs:25-33`
- `tools/brain-sync/test/check.test.mjs`
- `.github/workflows/brain-sync.yml:36-51`, `.github/workflows/ci.yml:26-32`
- `.claude/rules/second-brain.md`, `CLAUDE.md:12,20`, `.brain/README.md`, `.brain/.obsidian/app.json`
- `.brain/_templates/adr.md`, `.brain/_templates/plan.md`, `.brain/components/koin-plugin.md`
- `plugins/sdlc/agents/session-recorder.md:26-79`, `plugins/sdlc/agents/project-researcher.md:44,54`
- `plugins/sdlc/tools/rollup/rollup.mjs:278-310`, `plugins/sdlc/tools/report/cli.mjs:31`, `plugins/sdlc/tools/resolve/plan.mjs:216-221,632`
- `.gitignore:5-8`, `docs/README.md` (the "Not documentation: `docs/plans/`" note)
