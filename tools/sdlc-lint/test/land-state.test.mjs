import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STAGES,
  LOCAL_LANDING,
  TRANSITIONS,
  stateKey,
  readState,
  writeState,
  listStates,
  transition,
  IllegalTransition,
  canStartRun,
  DOCS_FIRST_LANDING,
} from "../../../plugins/sdlc/tools/land/state.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "land-state-"));
const mk = (stage, extra = {}) => ({
  branch: "feat/x",
  stage,
  worktree: "/w",
  docs_path: "docs",
  runs: [],
  pr: null,
  docs_branch_pushed: false,
  history: [],
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const walk = (s, ...stages) => stages.reduce((acc, to) => transition(acc, to), s);

test("STAGES matches D18 plus the ADR-0048 pr stages and the ADR-0049 docs-first stages", () => {
  assert.deepEqual(STAGES, [
    "setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision",
    "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
    "docs-pushed", "code-pushed", "pr:code-merging", "pr:docs-merging", "pr:bump-merging",
    "docs-first:docs-merging", "docs-first:pin-pushed", "docs-first:code-merging",
    "landed", "cleaned", "abandoned", "failed",
  ]);
  assert.deepEqual(LOCAL_LANDING, [
    "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
  ]);
});

test("every transition target is a known stage", () => {
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    assert.ok(STAGES.includes(from), from);
    for (const to of tos) assert.ok(STAGES.includes(to), `${from} -> ${to}`);
  }
});

test("branch with slash round-trips", () => {
  const dir = tmp();
  const s = writeState(dir, "feat/login", mk("setup", { branch: "feat/login" }));
  assert.equal(stateKey("feat/login"), "feat%2Flogin");
  assert.deepEqual(readdirSync(join(dir, "sdlc", "land")), ["feat%2Flogin.json"]);
  assert.deepEqual(readState(dir, "feat/login"), s);
  assert.notEqual(s.updated_at, "2026-01-01T00:00:00.000Z");
});

test("readState: missing is null, corrupt throws naming the file", () => {
  const dir = tmp();
  assert.equal(readState(dir, "nope"), null);
  mkdirSync(join(dir, "sdlc", "land"), { recursive: true });
  const f = join(dir, "sdlc", "land", "bad.json");
  writeFileSync(f, "{not json");
  assert.throws(() => readState(dir, "bad"), (e) => e.message.includes(f));
});

test("readState: valid JSON that is not a land state throws naming the file, never reads as missing", () => {
  const dir = tmp();
  mkdirSync(join(dir, "sdlc", "land"), { recursive: true });
  for (const body of ["null", "[]", "{}", '{"branch":"b","stage":"bogus"}', '{"branch":"b","stage":"setup","runs":"r"}']) {
    const f = join(dir, "sdlc", "land", "b.json");
    writeFileSync(f, body);
    assert.throws(() => readState(dir, "b"), (e) => e.message.includes(f) && /not a land state/.test(e.message), body);
  }
});

test("writeState leaves no temp files", () => {
  const dir = tmp();
  writeState(dir, "a", mk("setup", { branch: "a" }));
  writeState(dir, "a", mk("in-progress", { branch: "a" }));
  assert.deepEqual(readdirSync(join(dir, "sdlc", "land")), ["a.json"]);
});

test("listStates ignores non-json files", () => {
  const dir = tmp();
  assert.deepEqual(listStates(dir), []);
  writeState(dir, "a", mk("setup", { branch: "a" }));
  writeState(dir, "b/c", mk("setup", { branch: "b/c" }));
  writeFileSync(join(dir, "sdlc", "land", "a.md"), "handoff");
  assert.deepEqual(listStates(dir).map((s) => s.branch).sort(), ["a", "b/c"]);
});

test("legal path setup -> cleaned walks every forward edge", () => {
  const full = [
    "in-progress", "docs-committed", "pr-open", "awaiting-decision",
    "landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped",
    "docs-pushed", "code-pushed", "landed", "cleaned",
  ];
  const end = walk(mk("setup"), ...full);
  assert.equal(end.stage, "cleaned");
  assert.equal(end.history.length, full.length);
  assert.deepEqual(end.history[0].from, "setup");
  assert.ok(end.history[0].at);
});

test("skip paths: no-docs and docs-only", () => {
  const a = walk(mk("awaiting-decision"), "landing:code-merged-local", "code-pushed", "landed");
  assert.equal(a.stage, "landed");
  const b = walk(
    mk("awaiting-decision"),
    "landing:docs-merged-local", "landing:gitlink-bumped", "docs-pushed", "code-pushed", "landed",
  );
  assert.equal(b.stage, "landed");
});

test("re-entry and loops", () => {
  for (const l of LOCAL_LANDING) {
    assert.equal(transition(mk(l), "landing:docs-merged-local").stage, "landing:docs-merged-local");
    assert.equal(transition(mk(l), "landing:code-merged-local").stage, "landing:code-merged-local");
  }
  assert.equal(transition(mk("awaiting-decision"), "in-progress").stage, "in-progress");
  assert.equal(transition(mk("docs-committed"), "awaiting-decision").stage, "awaiting-decision");
  assert.equal(transition(mk("landing:docs-merged-local"), "landing:gitlink-bumped").stage, "landing:gitlink-bumped");
  assert.equal(transition(mk("landing:code-merged-local"), "code-pushed").stage, "code-pushed");
  assert.equal(transition(mk("landed"), "cleaned").stage, "cleaned");
});

test("illegal jump throws", () => {
  assert.throws(() => transition(mk("awaiting-decision"), "landed"), /illegal transition awaiting-decision -> landed/);
  assert.throws(() => transition(mk("cleaned"), "setup"), /illegal transition/);
  assert.throws(() => transition(mk("abandoned"), "in-progress"), /illegal transition/);
});

test("transition is pure", () => {
  const s = mk("setup");
  const frozen = JSON.stringify(s);
  const n = transition(s, "in-progress", { run: "a" });
  assert.equal(JSON.stringify(s), frozen);
  assert.notEqual(n, s);
});

test("failed returns to awaiting-decision only from local landing", () => {
  const ok = mk("failed", { failed_at: "landing:code-merged-local", reason: "r", next_action: "n" });
  const back = transition(ok, "awaiting-decision");
  assert.equal(back.stage, "awaiting-decision");
  assert.equal(back.failed_at, undefined);
  assert.equal(back.reason, undefined);
  assert.equal(back.next_action, undefined);
  const bad = mk("failed", { failed_at: "docs-pushed" });
  assert.throws(() => transition(bad, "awaiting-decision"), /illegal transition/);
});

test("failed records failed_at, defaults to the stage left; resume clears it", () => {
  const f = transition(mk("docs-pushed"), "failed", { reason: "push rejected", next_action: "rerun land" });
  assert.equal(f.stage, "failed");
  assert.equal(f.failed_at, "docs-pushed");
  assert.equal(f.reason, "push rejected");
  assert.equal(f.next_action, "rerun land");
  const g = transition(mk("landing:gitlink-bumped"), "failed", { failed_at: "landing:gitlink-bumped", reason: "r", next_action: "n" });
  assert.equal(g.failed_at, "landing:gitlink-bumped");
  const r = transition(f, "code-pushed");
  assert.equal(r.stage, "code-pushed");
  assert.equal(r.failed_at, undefined);
  assert.equal(transition(mk("awaiting-decision"), "abandoned").stage, "abandoned");
  for (const s of ["landing:docs-merged-local", "landing:code-merged-local", "landing:gitlink-bumped", "docs-pushed", "code-pushed"]) {
    assert.equal(transition(mk(s), "failed").stage, "failed");
  }
});

test("canStartRun encodes D21", () => {
  for (const s of ["setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision"]) {
    assert.equal(canStartRun(mk(s)).ok, true, s);
  }
  assert.equal(canStartRun(mk("failed", { failed_at: "landing:gitlink-bumped" })).ok, true);
  for (const s of ["docs-pushed", "code-pushed", "landed", "abandoned", "cleaned"]) {
    const r = canStartRun(mk(s));
    assert.equal(r.ok, false, s);
    assert.ok(r.reason, s);
  }
  assert.equal(canStartRun(mk("failed", { failed_at: "docs-pushed" })).ok, false);
});

test("runs dedupe", () => {
  const s = transition(mk("awaiting-decision"), "in-progress", { run: "a" });
  const t = transition(s, "in-progress", { run: "a" });
  assert.deepEqual(t.runs, ["a"]);
  assert.deepEqual(transition(t, "in-progress", { run: "b" }).runs, ["a", "b"]);
});

test("extra fields merge into state", () => {
  const s = transition(mk("setup"), "in-progress", { pr: { url: "u", number: 3 } });
  assert.deepEqual(s.pr, { url: "u", number: 3 });
});

test("resume from failed is constrained to the failed stage onward", () => {
  const f = (failed_at) => mk("failed", { failed_at });
  assert.throws(() => transition(f("docs-pushed"), "landing:docs-merged-local"), /illegal transition/);
  assert.throws(() => transition(f("code-pushed"), "docs-pushed"), /illegal transition/);
  assert.equal(transition(f("docs-pushed"), "code-pushed").stage, "code-pushed");
  assert.equal(transition(f("landing:gitlink-bumped"), "landing:docs-merged-local").stage, "landing:docs-merged-local");
});

test("failure fields in extra are ignored unless going to failed", () => {
  const s = transition(mk("setup"), "in-progress", { failed_at: "x", reason: "r", next_action: "n" });
  assert.equal("failed_at" in s, false);
  assert.equal("reason" in s, false);
});

test("resume from failed cannot skip stages (D9 docs-first)", () => {
  const f = (failed_at) => mk("failed", { failed_at });
  assert.throws(() => transition(f("landing:docs-merged-local"), "code-pushed"), /illegal transition/);
  assert.throws(() => transition(f("landing:docs-merged-local"), "docs-pushed"), /illegal transition/);
  assert.equal(transition(f("landing:docs-merged-local"), "landing:code-merged-local").stage, "landing:code-merged-local");
  assert.equal(transition(f("landing:code-merged-local"), "code-pushed").stage, "code-pushed");
  assert.equal(transition(f("landing:code-merged-local"), "landing:docs-merged-local").stage, "landing:docs-merged-local");
  assert.equal(transition(f("docs-pushed"), "docs-pushed").stage, "docs-pushed");
});

test("failed with missing or unknown failed_at resumes nowhere", () => {
  for (const bad of [undefined, "bogus"]) {
    const s = mk("failed", bad === undefined ? {} : { failed_at: bad });
    for (const to of ["landing:docs-merged-local", "code-pushed", "docs-pushed", "awaiting-decision", "abandoned"]) {
      assert.throws(() => transition(s, to), /illegal transition/, `${bad} -> ${to}`);
    }
  }
});

test("transition to failed rejects an unknown failed_at", () => {
  assert.throws(() => transition(mk("docs-pushed"), "failed", { failed_at: "x-explicit" }), /invalid failed_at/);
});

test("failed -> abandoned only from a local failed_at (D21)", () => {
  for (const l of LOCAL_LANDING) assert.equal(transition(mk("failed", { failed_at: l }), "abandoned").stage, "abandoned");
  for (const p of ["docs-pushed", "code-pushed"]) {
    assert.throws(() => transition(mk("failed", { failed_at: p }), "abandoned"), /illegal transition/);
  }
});

test("abandon is legal from every pre-landing stage; in-progress shortcuts", () => {
  for (const s of ["setup", "in-progress", "docs-committed", "pr-open", "awaiting-decision"]) {
    assert.equal(transition(mk(s), "abandoned").stage, "abandoned", s);
  }
  for (const s of ["docs-pushed", "code-pushed", "landed", "cleaned"]) {
    assert.throws(() => transition(mk(s), "abandoned"), /illegal transition/, s);
  }
  assert.equal(transition(mk("in-progress"), "awaiting-decision").stage, "awaiting-decision");
  assert.equal(transition(mk("in-progress"), "pr-open").stage, "pr-open");
});

test("listStates reports a corrupt file instead of throwing", () => {
  const dir = tmp();
  writeState(dir, "a", mk("setup", { branch: "a" }));
  const bad = join(dir, "sdlc", "land", "bad.json");
  writeFileSync(bad, "{nope");
  const all = listStates(dir);
  assert.equal(all.length, 2);
  const c = all.find((e) => e.corrupt);
  assert.equal(c.file, bad);
  assert.ok(c.error.includes(bad));
  assert.equal(all.find((e) => !e.corrupt).branch, "a");
});

test("listStates reports valid JSON that is not a land state as corrupt", () => {
  const dir = tmp();
  writeState(dir, "a", mk("setup", { branch: "a" }));
  const land = join(dir, "sdlc", "land");
  const bodies = {
    "n.json": "null", "arr.json": "[]", "empty.json": "{}", "nostage.json": '{"branch":"x"}',
    "badstage.json": '{"branch":"x","stage":"bogus"}', "runs.json": '{"branch":"x","stage":"setup","runs":"r1"}',
    "hist.json": '{"branch":"x","stage":"setup","history":{}}',
  };
  for (const [f, body] of Object.entries(bodies)) writeFileSync(join(land, f), body);
  const all = listStates(dir);
  assert.deepEqual(all.filter((e) => !e.corrupt).map((e) => e.branch), ["a"]);
  const corrupt = all.filter((e) => e.corrupt);
  assert.deepEqual(corrupt.map((e) => e.file).sort(), Object.keys(bodies).map((f) => join(land, f)).sort());
  for (const c of corrupt) assert.match(c.error, /not a land state/);
});

test("failed_at must equal the stage being left", () => {
  const bad = ["failed", "docs-pushed", "setup", "landing:code-merged-local"];
  for (const at of bad) {
    assert.throws(
      () => transition(mk("landing:docs-merged-local"), "failed", { failed_at: at }),
      /invalid failed_at/,
      at,
    );
  }
  assert.equal(transition(mk("landing:docs-merged-local"), "failed", { failed_at: "landing:docs-merged-local" }).failed_at, "landing:docs-merged-local");
});

test("failed@failed can never resume to code-pushed", () => {
  assert.throws(() => transition(mk("landing:docs-merged-local"), "failed", { failed_at: "failed" }), /invalid failed_at/);
  assert.throws(() => transition(mk("failed", { failed_at: "failed" }), "code-pushed"), /illegal transition/);
});

test("abandon is legal from every local landing stage (nothing pushed yet)", () => {
  for (const l of LOCAL_LANDING) assert.equal(transition(mk(l), "abandoned").stage, "abandoned", l);
});

test("canStartRun explains local landing stages and the point of no return separately", () => {
  for (const l of LOCAL_LANDING) {
    const r = canStartRun(mk(l));
    assert.equal(r.ok, false, l);
    assert.match(r.reason, /nothing is pushed/, l);
    assert.match(r.reason, /land/, l);
    assert.match(r.reason, /abandon/, l);
    assert.doesNotMatch(r.reason, /point of no return/, l);
  }
  for (const s of ["docs-pushed", "code-pushed"]) {
    assert.match(canStartRun(mk(s)).reason, /past the point of no return; only land may continue/, s);
  }
});

test("illegal transitions throw the typed IllegalTransition", async () => {
  const { IllegalTransition } = await import("../../../plugins/sdlc/tools/land/state.mjs");
  assert.equal(typeof IllegalTransition, "function");
  assert.throws(() => transition(mk("cleaned"), "setup"), IllegalTransition);
});

test("pr landing stages chain to landed and fail resumably (ADR-0048)", () => {
  let s = { branch: "b", stage: "awaiting-decision" };
  for (const to of ["pr:code-merging", "pr:docs-merging", "pr:bump-merging", "landed"]) s = transition(s, to);
  assert.equal(s.stage, "landed");
  const failed = transition({ branch: "b", stage: "pr:docs-merging" }, "failed", { reason: "x", next_action: "y" });
  assert.equal(transition(failed, "pr:docs-merging").stage, "pr:docs-merging");
  assert.throws(() => transition(failed, "abandoned"), IllegalTransition);
  assert.throws(() => transition(failed, "awaiting-decision"), IllegalTransition);
  const early = transition({ branch: "b", stage: "pr:code-merging" }, "failed", { reason: "x", next_action: "y" });
  assert.equal(transition(early, "abandoned").stage, "abandoned");
  assert.throws(() => transition({ branch: "b", stage: "pr:docs-merging" }, "abandoned"), IllegalTransition);
  assert.equal(canStartRun({ stage: "pr:code-merging" }).ok, false);
});

test("docs-first stages chain to landed, take the shortcuts, fail resumably and stay abandonable (ADR-0049)", () => {
  assert.deepEqual(DOCS_FIRST_LANDING, ["docs-first:docs-merging", "docs-first:pin-pushed", "docs-first:code-merging"]);
  const s = walk({ branch: "b", stage: "awaiting-decision" }, ...DOCS_FIRST_LANDING, "landed");
  assert.equal(s.stage, "landed");
  assert.equal(walk({ branch: "b", stage: "awaiting-decision" }, "docs-first:pin-pushed", "docs-first:code-merging").stage, "docs-first:code-merging");
  assert.equal(walk({ branch: "b", stage: "awaiting-decision" }, "docs-first:code-merging", "landed").stage, "landed");
  assert.equal(walk({ branch: "b", stage: "docs-first:docs-merging" }, "docs-first:code-merging").stage, "docs-first:code-merging");
  assert.throws(() => transition({ branch: "b", stage: "docs-first:docs-merging" }, "landed"), IllegalTransition);
  assert.throws(() => transition({ branch: "b", stage: "docs-first:pin-pushed" }, "landed"), IllegalTransition);
  assert.throws(() => transition({ branch: "b", stage: "docs-first:code-merging" }, "docs-first:pin-pushed"), IllegalTransition);
  assert.throws(() => transition({ branch: "b", stage: "pr:code-merging" }, "docs-first:code-merging"), IllegalTransition);
  for (const at of DOCS_FIRST_LANDING) {
    const failed = transition({ branch: "b", stage: at }, "failed", { reason: "x", next_action: "y" });
    assert.equal(transition(failed, at).stage, at);
    assert.equal(transition(failed, "abandoned").stage, "abandoned");
    assert.throws(() => transition(failed, "awaiting-decision"), IllegalTransition);
    assert.equal(transition({ branch: "b", stage: at }, "abandoned").stage, "abandoned");
    assert.equal(canStartRun({ stage: at }).ok, false);
  }
});
