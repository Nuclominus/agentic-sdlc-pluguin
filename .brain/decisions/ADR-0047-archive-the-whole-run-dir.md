---
adr: 47
status: accepted
date: 2026-12-03
supersedes: null
---

# ADR-0047 — Archive the whole run dir; migrate-runs empties the legacy dir and rewrites its links

## Context

[[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] D32 says `land archive` "copies the
run directory". The code copied less: only top-level files matching `*.md` / `*.json`. A run
directory holds more than that. `run finish` writes `report.html` into it, and QA and debugging
phases leave screenshots, device evidence, Figma exports and leak dumps in subdirectories. All of
it was silently dropped from the archive. A real legacy vault (about 200 runs, 89 MB) has 731
`.webp`, 185 `report.html`, `.svg`, `.txt`, `.db` and `.patch` files, in `figma/`, `device/`,
`evidence/` and `qa/` subdirectories. The largest file is 1.5 MB.

`migrate-runs` (D36) already moved each run directory whole with `git mv`. It still left two
problems:

- Everything in the legacy directory that is not a run (`_index.md`, `_briefs/`,
  `_model-enforcement.log`, an unfolded `_journal.md`) stayed behind. The legacy directory
  survived the migration as a husk, even though D31–D34 retire it.
- Nothing rewrote the links into the legacy directory. In the same vault, about 100 references
  point at `sdlc/plans/<slug>/…`: vault-root wikilinks in module and screen notes, relative
  markdown links in the hand-kept run index and the SDLC MOC, and above all vault paths in inline
  code (19 in a single audit note). Every one would break when the runs move to
  `sdlc/runs/<date>-<slug>/`.

## Decision

**Archive (`placeRun`)**

- Archive every regular file of the run directory, at any depth and of any type. One predicate
  in `archive.mjs` (`runFiles`, `hiddenPath`) decides what counts as run content.
- Leave out any path with a segment starting with `.` (`.checkpoint/`, `.DS_Store`, editor
  swap files). `.checkpoint/` is resume state, not a record of the run, and it holds the
  archive's own publish manifest.
- Never follow or copy a symlink in the run directory. Each one gets a warning, so nothing
  outside the run reaches the shared remote.
- An interim run's copy is deleted once it is archived, so what the archive leaves out of it must
  go somewhere: its dot paths (except `.checkpoint/` and `.DS_Store`) and its symlinks, kept as
  symlinks, go under `runs-kept` with a warning. A relative link that leaves the run is kept
  absolute, so it still resolves from there.
- Per-file size cap `runs_archive_max_file_mb`: a top-level `.sdlc/sdlc.local.yaml` key, beside
  `runs_archive`. The default is 10 and `0` means no limit. An invalid value warns and falls back
  to 10, without disabling docs_repo. A larger file stays out with a warning. An interim run keeps
  it under `runs-kept`, the same way as a file the docs repo ignores. `run.md` and
  `_telemetry.json` are never held back for size.
- The archive only adds and updates files, never deletes one. Re-running `land archive <slug>`
  picks up files added since the last archive while the source still exists. Publish-manifest
  keys are relative posix paths, so the flat names of older manifests still match.
- The generated block of `run.md` gains an `## Artifacts` section: each top-level file as a link,
  each subdirectory as one line with its file count. This keeps the list readable for a run with
  hundreds of screenshots.

**Migration (`migrate-runs`)**

- Run directories still move whole with `git mv`. The archive's exclusions (dot paths, symlinks,
  size) do not apply here. These files are already tracked in the docs repo, so leaving them out
  would mean deleting them.
- Everything else in the source directory moves into `dirname(runs_archive)`, beside the archive.
  A name already taken there gets a `-legacy` suffix. An unfolded journal becomes
  `_journal-legacy.md` beside the Dataview journal note. After `--apply` the legacy directory is
  gone.
- In the same commit, links into the source directory are rewritten in every tracked `.md` file
  of the docs repo, including the moved files. The rewrite uses the map of planned moves and
  relocations. It covers:
  - vault-root wikilinks, keeping `|alias`, `#heading`, `^block`, the `!` of an embed and a
    table-escaped `\|`, and partial-path wikilinks that Obsidian resolves by their trailing
    segments (rewritten to the same number of segments). A note is scanned when it names the
    source directory or any directory under it followed by `/`, because such a link may start
    at the run or below it (a wikilink to `add-billing/01-analysis`) and never name the source;
  - markdown links, reference-style link definitions and HTML `src`/`href`, with relative ones
    recomputed from the file's new place, keeping a trailing `/`, an `#anchor` and the original
    percent-encoding (brackets in file names included);
  - vault paths in inline code, also behind the `docs_repo.path/` prefix that code-repo-relative
    paths use.
- The rewrite leaves these alone:
  - fenced code blocks, also inside a blockquote, and indented code blocks;
  - notes that are not valid UTF-8 (listed with `skip`: rewriting them would corrupt their bytes);
  - the generated `run.md` and the Dataview journal note, which a legacy file's rewritten text
    never overwrites;
  - basename wikilinks, which Obsidian resolves by name, not by folder;
  - `docs/plans/…` paths. They are historical code-repo paths and still true of the task worktree
    (D31). The run records are facts and are not rewritten.
- A link to a file that does not exist after the migration, or to the source directory itself, is
  left as written and reported as `unresolved`. Rewriting it would only swap one dead link for
  another. A file under the source that does not move (a run archive inside it) still resolves,
  so a link to it is left alone and not reported.
- A tracked symlink that moves, or that points into the source, is retargeted to the same file at
  its new place, since the archive may sit at another depth, also when its target is untracked
  (only a target under the source moves). An absolute symlink is left alone. One that points at
  the source directory itself, or at a missing file under it, is reported as `unresolved`.
- The dry run and `/sdlc:doctor` print:
  - the relocations;
  - the rewrites per file;
  - the unresolved links;
  - a `hint` for each note that describes the legacy layout, i.e. a relocated note or a note that
    names the source directory itself (update its prose by hand, D34);
  - each code repo file that names `<docs_repo.path>/<source>`. These are listed, never changed.

## Consequences

- HTML reports, screenshots and test evidence now reach the archive. `/sdlc:report` and
  `/sdlc:aar` can link to them, and teammates see them in the vault.
- The docs repo grows with binary files. The size cap bounds a single file, not a run. A project
  that needs a tighter bound lowers the cap or ignores file types in the docs repo's
  `.gitignore`, which the archive honours.
- A file is no longer kept out just because of its type. A secret-looking file such as
  `secret.env` is archived unless the docs repo ignores it. Dot files (`.env`) stay out.
- A migrated vault no longer has a legacy-directory husk, and its links keep working. What the
  migration cannot judge (dead links, prose about the old layout, code repo mentions) is listed
  for a human instead of guessed at.

## Related

- Implemented by: the PR that adds this ADR (`feat/archive-whole-run-dir`).
- Relates to: [[decisions/ADR-0044-docs-repo-submodule-with-local-landing]] (D32 archive, D34
  journal, D36 migration).
