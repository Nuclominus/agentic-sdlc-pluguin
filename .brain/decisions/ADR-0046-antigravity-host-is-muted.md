---
adr: 46
status: accepted
date: 2026-12-01
supersedes: null
---

# ADR-0046 — The Antigravity host is muted: no committed package, no drift gate

## Context

[[decisions/ADR-0029-one-ssot-emitted-host-packages]] made `plugins/` the one authoring surface
and had `tools/sdlc-lint emit` render a host package for each non-Claude host. The package was
committed under `dist/antigravity/` (about 275 files), and `sdlc-lint all` (so CI) failed whenever
it drifted from `plugins/`.

Two things changed:

1. **The Antigravity support is outdated.** The host facts in [[planning/j1-multi-host]] were
   measured on `agy` 1.1.27–1.2.0 in September 2026 and have not been re-verified since. Nobody
   installs or runs the package, so the package is no longer evidence of anything.
2. **The gate taxes every PR.** Any change under `plugins/sdlc/**`, including resolver changes
   that have nothing to do with Antigravity, had to re-run `emit --host all` and commit the
   regenerated `dist/` diff. Parallel PRs touching the resolver also collided on those files.

## Decision

Mute the host instead of deleting it, following the owner's rule to prefer reversible
deactivation over removal.

- **Delete the generated package.** `dist/antigravity/` is build output and can be rebuilt from
  the emitter at any time.
- **Drop the gate.** `sdlc-lint all` no longer runs the `emit` check, so CI no longer requires
  `dist/` to exist or match, and `dist/` is git-ignored. In `tools/sdlc-lint/test/emit.test.mjs`
  only "the committed dist/ is in sync with the SSOT" is skipped (`Antigravity host muted
  (ADR-0046)`). The tests that used to read the committed package now run against a fresh
  emission in a temp dir, and a new test asserts the live tree still emits without errors.
- **Keep the tooling dormant.** The `emit` subcommand, `tools/sdlc-lint/lib/emit/*`,
  `tools/sdlc-lint/hosts/antigravity.json`, `plugins/sdlc/hosts/antigravity/overlays/**`,
  `plugins/sdlc/config/models/antigravity.yaml`, and the host branches in the resolver
  (`plugins/sdlc/tools/resolve/{roots,plan,deps}.mjs`) and in `plugins/sdlc/tools/land/*` stay as
  they are and are not refactored.

## Consequences

- A change under `plugins/` no longer needs an `emit` re-run or a `dist/` diff.
- The dormant code is still exercised: the emitter, the overlay anchors and the resolver's host
  branches run in `npm test` against a temp emission. What is no longer checked is the host
  itself: nothing re-probes `agy`, so the host facts and `hosts/antigravity.json` go stale.
- **To revive the host:** re-probe the current `agy` CLI and update the host facts and
  `hosts/antigravity.json`; drop `dist/` from `.gitignore`; run
  `node tools/sdlc-lint/cli.mjs emit --host antigravity`; remove the `MUTED` skip in
  `emit.test.mjs`; put the `emit` check back into `runAll` in `tools/sdlc-lint/cli.mjs`; then
  supersede this ADR.
- Codex (J1 Phase 2) was never started and is not affected; it would reuse the same dormant
  emitter.

## Related
- Implemented by: #282
- Relates to: [[decisions/ADR-0029-one-ssot-emitted-host-packages]], [[planning/j1-multi-host]], [[planning/roadmap]]
