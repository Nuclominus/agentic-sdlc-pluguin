import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import {
  parseCountLine, parseCounts, blockingCount, isStall, capAction, decide,
  recordRound, recordAnswer, prepareDelta, readLoops, snapshotTree,
} from "../lib/run.mjs";
import { finishRun } from "../lib/run.mjs";
import { loadCheckpoints } from "../../../plugins/sdlc/tools/run/reentry.mjs";
import { BUILTIN_DEFAULTS } from "../../../plugins/sdlc/tools/resolve/policy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const CLI = join(REPO, "plugins", "sdlc", "tools", "run", "cli.mjs");

const STANDARD = structuredClone(BUILTIN_DEFAULTS);
const GOAL = {
  review: { max_rounds: 5, min_severity: "low" },
  test: { max_rounds: 3, require: { failing: 0, uncovered: 0, skipped: 0 }, allow_waived: true },
  security: { mode: "loop", max_rounds: 3, min_severity: "low" },
  qa: { on_findings: "ask" },
  global: { on_cap: "ask", stall_detection: true, cost_cap_multiplier: 2 },
};
const with_ = (base, patch) => {
  const out = structuredClone(base);
  for (const [s, v] of Object.entries(patch)) out[s] = { ...out[s], ...v };
  return out;
};

function runDir({ policy = "goal", values = GOAL } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "loop-"));
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  const run = { task_slug: "x", workflow: "demo-flow", policy, resolved_phases: [{ name: "review", kind: "loop" }] };
  if (values) run.policy_values = values;
  writeFileSync(join(dir, ".checkpoint", "_run.json"), JSON.stringify(run));
  return dir;
}
const cp = (dir) => join(dir, ".checkpoint");
const noSnap = () => null;

// ---------------------------------------------------------------- count lines

test("parseCountLine reads each contract line, with bullets, backticks or other lines around it", () => {
  assert.deepEqual(parseCountLine("FINDINGS: critical=1 important=0 suggestion=2", "FINDINGS"), { critical: 1, important: 0, suggestion: 2 });
  assert.deepEqual(parseCountLine("REVIEW_STATUS: x\n- `FINDINGS: critical=0 important=3 suggestion=0 withdrawn=1`\nMUST_FIX: []", "FINDINGS"),
    { critical: 0, important: 3, suggestion: 0, withdrawn: 1 });
  assert.deepEqual(parseCountLine("ISSUES_FOUND: critical=0 high=1 medium=2 low=3", "ISSUES_FOUND"), { critical: 0, high: 1, medium: 2, low: 3 });
  assert.deepEqual(parseCountLine("STACK: x\nTESTS: added=4 passing=3 failing=1 skipped=0\nAC: total=5 covered=3 waived=1 uncovered=1", "AC"),
    { total: 5, covered: 3, waived: 1, uncovered: 1 });
});

test("parseCountLine reads two lines passed on one line, which is how --summary carries them", () => {
  const one = "TESTS: added=1 passing=2 failing=3 skipped=0 AC: total=5 covered=4 waived=1 uncovered=0";
  assert.deepEqual(parseCountLine(one, "TESTS"), { added: 1, passing: 2, failing: 3, skipped: 0 });
  assert.deepEqual(parseCountLine(one, "AC"), { total: 5, covered: 4, waived: 1, uncovered: 0 });
});

test("parseCountLine refuses a line missing a key the decision needs", () => {
  assert.equal(parseCountLine("ISSUES_FOUND: critical=1 high=0", "ISSUES_FOUND"), null);
  assert.equal(parseCountLine("FINDINGS: none", "FINDINGS"), null);
  assert.equal(parseCountLine("no lines at all", "TESTS"), null);
  assert.equal(parseCountLine("MAC: uncovered=1 waived=0", "AC"), null, "AC must not match inside another key");
});

test("parseCounts names the lines it could not read", () => {
  const r = parseCounts("test", "TESTS: added=1 passing=1 failing=0 skipped=0");
  assert.deepEqual(r.missing, ["AC"]);
  assert.ok(r.counts.TESTS);
});

// ---------------------------------------------------------------- thresholds

test("review blocking count follows the severity map, medium behaving as high", () => {
  const counts = { FINDINGS: { critical: 1, important: 2, suggestion: 4 } };
  const at = (min) => blockingCount("review", counts, with_(STANDARD, { review: { min_severity: min } }));
  assert.equal(at("critical"), 1);
  assert.equal(at("high"), 3);
  assert.equal(at("medium"), 3);
  assert.equal(at("low"), 7);
});

test("the approved-with-Suggestions round advances under standard and loops under low", () => {
  const counts = { FINDINGS: { critical: 0, important: 0, suggestion: 2 } };
  assert.equal(blockingCount("review", counts, STANDARD), 0);
  assert.equal(blockingCount("review", counts, GOAL), 2);
});

test("security blocking count sums at and above min_severity", () => {
  const counts = { ISSUES_FOUND: { critical: 1, high: 1, medium: 1, low: 1 } };
  for (const [min, n] of [["critical", 1], ["high", 2], ["medium", 3], ["low", 4]]) {
    assert.equal(blockingCount("security", counts, with_(STANDARD, { security: { min_severity: min } })), n);
  }
});

test("test blocking count is the excess over each tolerance, waivers counted only when not allowed", () => {
  const counts = { TESTS: { failing: 2, skipped: 1 }, AC: { uncovered: 1, waived: 2 } };
  assert.equal(blockingCount("test", counts, GOAL), 4);
  assert.equal(blockingCount("test", counts, with_(GOAL, { test: { allow_waived: false } })), 6);
  assert.equal(blockingCount("test", counts, with_(GOAL, { test: { require: { failing: 2 } } })), 0, "an unset metric is unconstrained");
});

test("qa without a test.require judges failing and uncovered at zero", () => {
  const counts = { TESTS: { failing: 1, skipped: 5 }, AC: { uncovered: 1, waived: 0 } };
  assert.equal(blockingCount("qa", counts, with_(STANDARD, { qa: { on_findings: "ask" } })), 2);
});

test("a missing line makes the blocking count null, never zero", () => {
  assert.equal(blockingCount("review", {}, STANDARD), null);
  assert.equal(blockingCount("test", { TESTS: { failing: 0, skipped: 0 } }, GOAL), null);
});

// ---------------------------------------------------------------- stall, on_cap, decide

test("stall: the blocking count must strictly fall from one round to the next", () => {
  assert.equal(isStall(3, 2), false);
  assert.equal(isStall(3, 3), true);
  assert.equal(isStall(3, 4), true);
  assert.equal(isStall(null, 3), false, "a first round has nothing to stall against");
  assert.equal(isStall(3, null), false, "an unread round is escalated as unread, not as a stall");
});

test("on_cap matrix: headless turns ask into abort and leaves the rest alone", () => {
  assert.equal(capAction("ask", false), "ask");
  assert.equal(capAction("ask", true), "abort");
  assert.equal(capAction("continue", false), "continue");
  assert.equal(capAction("continue", true), "continue");
  assert.equal(capAction("abort", false), "abort");
  assert.equal(capAction("abort", true), "abort");
});

test("decide: advance, return, cap — review under goal", () => {
  assert.equal(decide({ kind: "review", round: 1, blocking: 0, values: GOAL }).decision, "advance");
  const r = decide({ kind: "review", round: 2, blocking: 2, previous: 3, values: GOAL });
  assert.deepEqual([r.decision, r.action, r.max_rounds], ["return", null, 5]);
  const c = decide({ kind: "review", round: 5, blocking: 1, previous: 2, values: GOAL });
  assert.deepEqual([c.decision, c.action], ["cap", "ask"]);
  assert.equal(decide({ kind: "review", round: 5, blocking: 1, previous: 2, values: GOAL, headless: true }).action, "abort");
});

test("decide: a stall escalates before the cap is reached, only with stall_detection", () => {
  const s = decide({ kind: "review", round: 2, blocking: 2, previous: 2, values: GOAL });
  assert.deepEqual([s.decision, s.action], ["stall", "ask"]);
  const off = with_(GOAL, { global: { stall_detection: false } });
  assert.equal(decide({ kind: "review", round: 2, blocking: 2, previous: 2, values: off }).decision, "return");
});

test("decide: on_cap continue and abort pass straight through", () => {
  for (const onCap of ["continue", "abort"]) {
    const v = with_(GOAL, { global: { on_cap: onCap } });
    assert.equal(decide({ kind: "test", round: 3, blocking: 1, previous: 2, values: v }).action, onCap);
  }
});

test("decide: an unread round is redone once, then escalates per on_cap instead of passing or looping", () => {
  assert.equal(decide({ kind: "review", round: 1, blocking: null, values: STANDARD }).decision, "repeat");
  const u = decide({ kind: "review", round: 2, blocking: null, values: STANDARD, retriedUnread: true });
  assert.deepEqual([u.decision, u.action], ["unread", "ask"]);
  assert.equal(decide({ kind: "review", round: 3, blocking: null, values: STANDARD }).decision, "unread", "no redo past the cap");
});

test("decide: a clean review round that skipped a MANDATORY skill is redone, never advanced", () => {
  const r = decide({ kind: "review", round: 1, blocking: 0, values: STANDARD, blocked: true });
  assert.equal(r.decision, "repeat");
  assert.equal(decide({ kind: "review", round: 3, blocking: 0, values: STANDARD, blocked: true }).decision, "cap");
  assert.equal(decide({ kind: "review", round: 1, blocking: 2, values: STANDARD, blocked: true }).decision, "return", "findings still go to development");
  assert.equal(decide({ kind: "test", round: 1, blocking: 0, values: GOAL, blocked: true }).decision, "advance", "only review rounds are redone");
});

test("decide: no test.require means the test phase only records", () => {
  assert.equal(decide({ kind: "test", round: 1, blocking: 3, values: STANDARD }).decision, "advance");
});

test("decide: security in gate mode never loops — the remediation gate owns it", () => {
  assert.equal(decide({ kind: "security", round: 1, blocking: 4, values: STANDARD }).decision, "advance");
  assert.equal(decide({ kind: "security", round: 1, blocking: 4, values: GOAL }).decision, "return");
  assert.equal(decide({ kind: "security", round: 3, blocking: 1, previous: 2, values: GOAL }).decision, "cap");
});

test("decide: qa record advances, ask asks (abort headless), loop returns", () => {
  const v = (on) => with_(GOAL, { qa: { on_findings: on } });
  assert.equal(decide({ kind: "qa", round: 1, blocking: 2, values: v("record") }).decision, "advance");
  const a = decide({ kind: "qa", round: 1, blocking: 2, values: v("ask") });
  assert.deepEqual([a.decision, a.action], ["ask", "ask"]);
  assert.equal(decide({ kind: "qa", round: 1, blocking: 2, values: v("ask"), headless: true }).action, "abort");
  assert.equal(decide({ kind: "qa", round: 1, blocking: 2, values: v("loop") }).decision, "return");
  assert.equal(decide({ kind: "qa", round: 3, blocking: 1, previous: 2, values: v("loop") }).decision, "cap");
});

// ---------------------------------------------------------------- state on disk

test("recordRound numbers rounds from disk and feeds the previous count to the stall rule", () => {
  const dir = runDir();
  try {
    const r1 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=1 suggestion=2", snapshot: noSnap });
    assert.deepEqual([r1.round, r1.blocking, r1.decision, r1.policy], [1, 3, "return", "goal"]);
    const r2 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=3", snapshot: noSnap });
    assert.deepEqual([r2.round, r2.decision], [2, "stall"]);
    const loops = readLoops(cp(dir));
    assert.equal(loops.policy, "goal");
    assert.deepEqual(loops.rounds.map((r) => [r.phase, r.round, r.blocking]), [["review", 1, 3], ["review", 2, 3]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recordRound counts each phase's rounds separately", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=1 important=0 suggestion=0", snapshot: noSnap });
    const t = recordRound({ checkpointDir: cp(dir), phase: "test", summary: "TESTS: added=1 passing=1 failing=1 skipped=0\nAC: total=1 covered=1 waived=0 uncovered=0" });
    assert.deepEqual([t.round, t.blocking, t.decision], [1, 1, "return"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recordRound snapshots the tree on every return and never on an advance", () => {
  const dir = runDir();
  let calls = 0;
  const snap = () => { calls += 1; return "tree-sha"; };
  try {
    const r = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=1 important=0 suggestion=0", snapshot: snap });
    assert.equal(r.snapshot, "tree-sha");
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=0", snapshot: snap });
    recordRound({ checkpointDir: cp(dir), phase: "security", summary: "ISSUES_FOUND: critical=1 high=0 medium=0 low=0", snapshot: snap });
    assert.equal(calls, 2, "the review return and the security return; the advance takes none");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recordRound without policy_values judges against the built-in defaults and says so", () => {
  const dir = runDir({ policy: "standard", values: null });
  try {
    const r = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=2", snapshot: noSnap });
    assert.equal(r.decision, "advance");
    assert.ok(r.warnings.some((w) => /no policy_values/.test(w)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recordRound rejects a kind it cannot judge", () => {
  const dir = runDir();
  try {
    assert.throws(() => recordRound({ checkpointDir: cp(dir), phase: "iterate", summary: "" }), /unknown loop kind 'iterate'/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recordAnswer records the user's choice on the round that asked, and only a valid one", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "qa", summary: "TESTS: added=1 passing=0 failing=1 skipped=0\nAC: total=2 covered=1 waived=0 uncovered=1" });
    assert.throws(() => recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "continue" }), /not one of fix \| update-ac \| accept \| abort/);
    const a = recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "accept", note: "AC-2 offline mode" });
    assert.deepEqual([a.answer, a.note], ["accept", "AC-2 offline mode"]);
    assert.equal(readLoops(cp(dir)).rounds[0].answer, "accept");
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=0", snapshot: noSnap });
    assert.throws(() => recordAnswer({ checkpointDir: cp(dir), phase: "review", answer: "continue" }), /nothing to answer/);
    assert.throws(() => recordAnswer({ checkpointDir: cp(dir), phase: "security", answer: "continue" }), /no recorded round/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCheckpoints ignores _loops.json like _run.json — run state, not a phase", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=0", snapshot: noSnap });
    const { units, warnings } = loadCheckpoints(cp(dir));
    assert.equal(units.size, 0);
    assert.deepEqual(warnings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- delta review (real git)

function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), "loop-git-"));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "init");
  return { root, git };
}

test("snapshotTree captures untracked files without touching the user's index", () => {
  const { root, git } = gitRepo();
  try {
    writeFileSync(join(root, "new.txt"), "fresh\n");
    const before = git("status", "--porcelain");
    const tree = snapshotTree(root);
    assert.match(tree, /^[0-9a-f]{40,64}$/);
    assert.match(git("ls-tree", "--name-only", tree), /new\.txt/);
    assert.equal(git("status", "--porcelain"), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("snapshotTree is null outside a git repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-nogit-"));
  try { assert.equal(snapshotTree(dir), null); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("prepareDelta hands the next review round the previous report and the fix diff", () => {
  const { root } = gitRepo();
  const plan = join(root, "docs", "plans", "x");
  try {
    mkdirSync(join(plan, ".checkpoint"), { recursive: true });
    writeFileSync(join(plan, ".checkpoint", "_run.json"), JSON.stringify({ task_slug: "x", workflow: "w", policy: "goal", resolved_phases: [{ name: "review", kind: "loop" }], policy_values: GOAL }));
    const report = join(plan, "03-review.md");
    writeFileSync(report, "# Review round 1\n- Important: a.txt:1\n");
    recordRound({ checkpointDir: join(plan, ".checkpoint"), phase: "review", summary: "FINDINGS: critical=0 important=1 suggestion=0", cwd: root });

    writeFileSync(join(root, "a.txt"), "two\n");
    writeFileSync(join(root, "b.txt"), "added in the fix\n");
    writeFileSync(join(plan, "02-development.md"), "dev report\n");
    const d = prepareDelta({ checkpointDir: join(plan, ".checkpoint"), phase: "review", report, cwd: root });
    assert.equal(d.round, 2);
    assert.equal(readFileSync(d.previous_findings, "utf8"), "# Review round 1\n- Important: a.txt:1\n");
    const diff = readFileSync(d.fix_diff, "utf8");
    assert.match(diff, /^-one$/m);
    assert.match(diff, /^\+two$/m);
    assert.match(diff, /b\.txt/);
    assert.doesNotMatch(diff, /docs\/plans/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prepareDelta degrades to null pieces rather than inventing them", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=1 important=0 suggestion=0", snapshot: noSnap });
    const d = prepareDelta({ checkpointDir: cp(dir), phase: "review", report: join(dir, "missing.md"), cwd: dir });
    assert.deepEqual([d.previous_findings, d.fix_diff], [null, null]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- telemetry + CLI

test("finish copies the policy name and every recorded round into _telemetry.json", () => {
  const dir = runDir();
  try {
    writeFileSync(join(dir, "_telemetry.json"), JSON.stringify({ task_slug: "x", phases: [] }));
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=1 suggestion=0", snapshot: noSnap });
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=0", snapshot: noSnap });
    finishRun(dir, { noReport: true, enrich: () => ({}), skillScope: () => null });
    const tel = JSON.parse(readFileSync(join(dir, "_telemetry.json"), "utf8"));
    assert.equal(tel.policy, "goal");
    assert.deepEqual(tel.loop_rounds.map((r) => [r.round, r.decision]), [[1, "return"], [2, "advance"]]);
    assert.equal(tel.workflow, "demo-flow");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("finish adds no loop_rounds when no loop was judged", () => {
  const dir = runDir();
  try {
    writeFileSync(join(dir, "_telemetry.json"), JSON.stringify({ task_slug: "x", phases: [] }));
    finishRun(dir, { noReport: true, enrich: () => ({}), skillScope: () => null });
    const tel = JSON.parse(readFileSync(join(dir, "_telemetry.json"), "utf8"));
    assert.equal(tel.loop_rounds, undefined);
    assert.equal(tel.policy, "goal");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cli loop reads SDLC_NONINTERACTIVE itself, so a headless ask comes back abort", () => {
  const dir = runDir();
  try {
    writeFileSync(join(dir, ".checkpoint", "_run.json"), JSON.stringify({ task_slug: "x", workflow: "w", policy: "goal",
      resolved_phases: [{ name: "qa", kind: "plain" }], policy_values: GOAL }));
    const run = (env, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
    const r = run({ SDLC_NONINTERACTIVE: "1" }, "loop", dir, "--phase", "qa", "--summary",
      "TESTS: added=1 passing=0 failing=1 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0", "--json");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.ok, out.decision, out.action], [true, "ask", "abort"]);
    const a = run({}, "loop", dir, "--phase", "qa", "--answer", "abort", "--json");
    assert.equal(JSON.parse(a.stdout).answer, "abort");
    assert.equal(run({}, "loop", dir, "--phase", "qa").status, 2, "neither --summary nor --answer is a usage error");
    assert.equal(run({}, "loop", dir, "--phase", "qa", "--summary", "x", "--answer", "abort").status, 2, "both is a usage error");
    const d = run({}, "delta", dir, "--phase", "qa", "--report", "nope.md", "--json");
    assert.equal(JSON.parse(d.stdout).ok, true);
    assert.ok(existsSync(join(dir, ".checkpoint", "_loops.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- review fixes (#288)

test("the round after a repeat is compared with the last judged round, not the repeat's 0", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=3 suggestion=0", snapshot: noSnap });
    const r2 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=0", blocked: true, snapshot: noSnap });
    assert.equal(r2.decision, "repeat");
    const r3 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "FINDINGS: critical=0 important=0 suggestion=1", snapshot: noSnap });
    assert.equal(r3.decision, "return", "3 → 1 is progress, not a stall");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a loop phase not named review is capped by its own max_rounds", () => {
  const dir = runDir({ values: STANDARD });
  try {
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    for (let i = 1; i <= 3; i++) {
      const r = recordRound({ checkpointDir: cp(dir), phase: "iterate", kind: "review", summary: s, maxRounds: 5, snapshot: noSnap });
      assert.deepEqual([r.round, r.max_rounds, r.decision], [i, 5, "return"]);
    }
    assert.throws(() => recordRound({ checkpointDir: cp(dir), phase: "iterate", kind: "review", summary: s, maxRounds: 0, snapshot: noSnap }), /max_rounds must be an integer 1–10/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cli loop takes --max-rounds for a custom loop phase", () => {
  const dir = runDir({ values: STANDARD });
  try {
    const r = spawnSync(process.execPath, [CLI, "loop", dir, "--phase", "iterate", "--kind", "review", "--max-rounds", "5",
      "--summary", "FINDINGS: critical=1 important=0 suggestion=0", "--json"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).max_rounds, 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("prepareDelta never hands git a snapshot that is not a tree id", () => {
  const dir = runDir();
  try {
    writeFileSync(join(cp(dir), "_loops.json"), JSON.stringify({ run: readLoops(cp(dir)).run, policy: "goal", rounds: [
      { phase: "review", round: 1, decision: "return", snapshot: `--output=${join(dir, "pwned")}` }] }));
    let called = false;
    const d = prepareDelta({ checkpointDir: cp(dir), phase: "review", report: null, cwd: dir, snapshot: () => { called = true; return "a".repeat(40); } });
    assert.equal(d.fix_diff, null);
    assert.equal(called, false);
    assert.equal(existsSync(join(dir, "pwned")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshotTree leaves out docs/plans and untracked files too large to be source", () => {
  const { root, git } = gitRepo();
  try {
    mkdirSync(join(root, "docs", "plans", "x"), { recursive: true });
    writeFileSync(join(root, "docs", "plans", "x", "02-development.md"), "report\n");
    writeFileSync(join(root, "small.txt"), "small\n");
    writeFileSync(join(root, "huge.bin"), Buffer.alloc(6 * 1024 * 1024));
    writeFileSync(join(root, "a.txt"), "changed\n");
    const names = git("ls-tree", "-r", "--name-only", snapshotTree(root)).split("\n");
    assert.ok(names.includes("small.txt"));
    assert.ok(names.includes("a.txt"));
    assert.ok(!names.includes("huge.bin"), "an untracked file over the size limit is not hashed");
    assert.ok(!names.some((n) => n.startsWith("docs/plans/")), "run artifacts are not part of the reviewed tree");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an unread round is redone once before it escalates", () => {
  const dir = runDir({ values: STANDARD });
  try {
    const r1 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "Findings - none", headless: true, snapshot: noSnap });
    assert.deepEqual([r1.decision, r1.action], ["repeat", null]);
    const r2 = recordRound({ checkpointDir: cp(dir), phase: "review", summary: "still no line", headless: true, snapshot: noSnap });
    assert.deepEqual([r2.decision, r2.action], ["unread", "abort"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a qa round that stalls or caps under on_findings: ask still accepts update-ac and accept", () => {
  const dir = runDir();
  try {
    const s = "TESTS: added=1 passing=0 failing=0 skipped=0 AC: total=2 covered=1 waived=0 uncovered=1";
    recordRound({ checkpointDir: cp(dir), phase: "qa", summary: s });
    recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "fix" });
    const r2 = recordRound({ checkpointDir: cp(dir), phase: "qa", summary: s });
    assert.equal(r2.decision, "stall");
    assert.equal(recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "update-ac", note: "AC-2: offline only" }).answer, "update-ac");
    assert.throws(() => recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "fix" }), /not one of/, "no rounds left to fix in");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- second review fixes (#288)

function setRun(dir, extra = {}) {
  writeFileSync(join(cp(dir), "_run.json"), JSON.stringify({ task_slug: "x", workflow: "demo-flow", policy: "goal",
    resolved_phases: [{ name: "review", kind: "loop" }], policy_values: GOAL, ...extra }));
}

test("a fresh run that reuses the slug does not inherit the previous run's rounds", () => {
  const dir = runDir();
  try {
    setRun(dir, { written_at: "2026-12-01T10:00:00Z" });
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    for (let i = 0; i < 3; i++) recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap });
    setRun(dir, { written_at: "2026-12-02T09:00:00Z" });
    assert.deepEqual(readLoops(cp(dir)).rounds, [], "the old run's rounds are not this run's");
    const r = recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap });
    assert.deepEqual([r.round, r.decision], [1, "return"]);
    writeFileSync(join(dir, "_telemetry.json"), JSON.stringify({ task_slug: "x", phases: [] }));
    finishRun(dir, { noReport: true, enrich: () => ({}), skillScope: () => null });
    assert.equal(JSON.parse(readFileSync(join(dir, "_telemetry.json"), "utf8")).loop_rounds.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a resumed run (same _run.json) keeps counting its rounds", () => {
  const dir = runDir();
  try {
    setRun(dir, { written_at: "2026-12-01T10:00:00Z" });
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap });
    assert.equal(recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap }).round, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a test, qa or security return also snapshots, so review can re-enter on that delta", () => {
  const dir = runDir();
  let calls = 0;
  try {
    const r = recordRound({ checkpointDir: cp(dir), phase: "test", summary: "TESTS: added=1 passing=0 failing=1 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0", snapshot: () => { calls += 1; return "b".repeat(40); } });
    assert.deepEqual([r.decision, r.snapshot, calls], ["return", "b".repeat(40), 1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review re-entry after a test return: delta --from opens a pass, and the pass counts its own rounds", () => {
  const { root } = gitRepo();
  const plan = join(root, "docs", "plans", "x");
  const cpd = join(plan, ".checkpoint");
  try {
    mkdirSync(cpd, { recursive: true });
    writeFileSync(join(cpd, "_run.json"), JSON.stringify({ task_slug: "x", workflow: "w", policy: "goal", written_at: "2026-12-02T09:00:00Z", resolved_phases: [{ name: "review", kind: "loop" }], policy_values: GOAL }));
    const report = join(plan, "03-review.md");
    writeFileSync(report, "# Review round 3\n");
    for (let i = 0; i < 2; i++) recordRound({ checkpointDir: cpd, phase: "review", summary: "FINDINGS: critical=1 important=0 suggestion=0", snapshot: noSnap });
    recordRound({ checkpointDir: cpd, phase: "test", summary: "TESTS: added=1 passing=0 failing=1 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0", cwd: root });
    writeFileSync(join(root, "a.txt"), "fixed by the test round\n");
    const d = prepareDelta({ checkpointDir: cpd, phase: "review", report, from: "test", cwd: root });
    assert.equal(d.pass, "after-test-1");
    assert.equal(d.round, 1);
    assert.match(readFileSync(d.fix_diff, "utf8"), /^\+fixed by the test round$/m);
    const r = recordRound({ checkpointDir: cpd, phase: "review", pass: d.pass, summary: "FINDINGS: critical=0 important=0 suggestion=1", cwd: root });
    assert.deepEqual([r.round, r.pass, r.max_rounds, r.decision], [1, "after-test-1", 3, "return"], "a pass starts at round 1 with what the main loop left of the review limit (5 − 2)");
    writeFileSync(join(root, "a.txt"), "and again\n");
    const d2 = prepareDelta({ checkpointDir: cpd, phase: "review", pass: d.pass, report, cwd: root });
    assert.deepEqual([d2.pass, d2.round], ["after-test-1", 2]);
    assert.match(readFileSync(d2.fix_diff, "utf8"), /^\+and again$/m);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delta --from refuses a phase whose last round did not loop back", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "test", summary: "TESTS: added=1 passing=1 failing=0 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0", snapshot: noSnap });
    assert.throws(() => prepareDelta({ checkpointDir: cp(dir), phase: "review", from: "test", report: null, cwd: dir }), /did not loop back/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshotTree skips a broken untracked symlink instead of giving up", () => {
  const { root, git } = gitRepo();
  try {
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    writeFileSync(join(root, "kept.txt"), "kept\n");
    const tree = snapshotTree(root);
    assert.match(tree ?? "", /^[0-9a-f]{40,64}$/);
    assert.ok(git("ls-tree", "--name-only", tree).split("\n").includes("kept.txt"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("snapshotTree reads untracked names literally, never as pathspec magic", () => {
  const { root, git } = gitRepo();
  try {
    writeFileSync(join(root, ":odd.txt"), "colon\n");
    writeFileSync(join(root, "huge.bin"), Buffer.alloc(6 * 1024 * 1024));
    writeFileSync(join(root, "h*"), "star\n");
    const names = git("ls-tree", "--name-only", snapshotTree(root)).split("\n");
    assert.ok(names.includes(":odd.txt"));
    assert.ok(names.includes("h*"));
    assert.ok(!names.includes("huge.bin"), "a glob-looking name must not pull in the oversized file");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an aspect-aware phase is judged once, on the summed counts of every aspect", () => {
  const two = "TESTS: added=2 passing=2 failing=1 skipped=0\nAC: total=2 covered=1 waived=0 uncovered=1\n" +
    "TESTS: added=3 passing=1 failing=2 skipped=1\nAC: total=3 covered=3 waived=0 uncovered=0";
  const { counts } = parseCounts("qa", two, 2);
  assert.deepEqual(counts.TESTS, { added: 5, passing: 3, failing: 3, skipped: 1 });
  assert.deepEqual(counts.AC, { total: 5, covered: 4, waived: 0, uncovered: 1 });
});

test("a blocked clean review at the cap says it is unverified, not clean", () => {
  const r = decide({ kind: "review", round: 3, blocking: 0, values: STANDARD, blocked: true });
  assert.equal(r.decision, "cap");
  assert.match(r.reason, /unverified/);
  assert.doesNotMatch(r.reason, /0 blocking/);
});

// ---------------------------------------------------------------- third review fixes (#288)

test("rounds follow the machine-minted run_id: a resume that rewrites _run.json keeps counting", () => {
  const dir = runDir();
  try {
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    setRun(dir, { run_id: "run-a", written_at: "2026-12-01T10:00:00Z" });
    recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap });
    setRun(dir, { run_id: "run-a", written_at: "2026-12-02T12:00:00Z" });
    assert.equal(recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap }).round, 2, "same run, rewritten manifest");
    setRun(dir, { run_id: "run-b", written_at: "2026-12-02T12:00:00Z" });
    assert.equal(recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap }).round, 1, "a fresh run with the same slug restarts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a qa ask round snapshots, and its fix answer opens a review re-entry", () => {
  const dir = runDir();
  try {
    const s = "TESTS: added=1 passing=0 failing=1 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0";
    const r = recordRound({ checkpointDir: cp(dir), phase: "qa", summary: s, snapshot: () => "c".repeat(40) });
    assert.deepEqual([r.decision, r.snapshot], ["ask", "c".repeat(40)]);
    assert.throws(() => prepareDelta({ checkpointDir: cp(dir), phase: "review", from: "qa", report: null, cwd: dir, snapshot: noSnap }), /did not loop back/, "no answer yet");
    recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "fix" });
    assert.equal(prepareDelta({ checkpointDir: cp(dir), phase: "review", from: "qa", report: null, cwd: dir, snapshot: noSnap }).pass, "after-qa-1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a qa ask answered accept does not open a review re-entry", () => {
  const dir = runDir();
  try {
    recordRound({ checkpointDir: cp(dir), phase: "qa", summary: "TESTS: added=1 passing=0 failing=1 skipped=0 AC: total=1 covered=1 waived=0 uncovered=0", snapshot: noSnap });
    recordAnswer({ checkpointDir: cp(dir), phase: "qa", answer: "accept", note: "known" });
    assert.throws(() => prepareDelta({ checkpointDir: cp(dir), phase: "review", from: "qa", report: null, cwd: dir }), /did not loop back/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an aspect-aware round with one garbled or missing aspect line is unread, never clean", () => {
  const good = "TESTS: added=1 passing=1 failing=0 skipped=0\nAC: total=1 covered=1 waived=0 uncovered=0";
  assert.deepEqual(parseCounts("qa", `${good}\nTESTS: garbled\nAC: total=1 covered=1 waived=0 uncovered=0`, 2).missing, ["TESTS"]);
  assert.deepEqual(parseCounts("qa", good, 2).missing, ["TESTS", "AC"], "one aspect's lines are missing");
  assert.deepEqual(parseCounts("qa", `${good}\n${good}`, 2).missing, []);
  const dir = runDir();
  try {
    const r = recordRound({ checkpointDir: cp(dir), phase: "qa", aspects: 2, summary: good, snapshot: noSnap });
    assert.equal(r.blocking, null);
    assert.notEqual(r.decision, "advance");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cli loop takes --aspects", () => {
  const dir = runDir();
  try {
    const one = "TESTS: added=1 passing=1 failing=0 skipped=0\nAC: total=1 covered=1 waived=0 uncovered=0";
    const r = spawnSync(process.execPath, [CLI, "loop", dir, "--phase", "qa", "--aspects", "2", "--summary", `${one}\n${one}`, "--json"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).decision, "advance");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review re-entry passes share the review budget: a pass gets what the main loop left, at least 1", () => {
  const dir = runDir();
  try {
    setRun(dir, { run_id: "r" });
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    for (let i = 0; i < 4; i++) recordRound({ checkpointDir: cp(dir), phase: "review", summary: s, snapshot: noSnap });
    const p1 = recordRound({ checkpointDir: cp(dir), phase: "review", pass: "after-test-1", summary: s, snapshot: noSnap });
    assert.deepEqual([p1.round, p1.max_rounds, p1.decision], [1, 1, "cap"], "5 rounds total, 4 used: one left");
    const p2 = recordRound({ checkpointDir: cp(dir), phase: "review", pass: "after-qa-1", summary: s, snapshot: noSnap });
    assert.deepEqual([p2.round, p2.max_rounds], [1, 1], "an exhausted budget still allows one review of the new code");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- fourth review fixes (#288)

test("a re-entry pass on a review loop not named review uses that phase's own limit", () => {
  const dir = runDir();
  try {
    setRun(dir, { run_id: "r" });
    const s = "FINDINGS: critical=1 important=0 suggestion=0";
    recordRound({ checkpointDir: cp(dir), phase: "code-review", kind: "review", maxRounds: 4, summary: s, snapshot: noSnap });
    const p = recordRound({ checkpointDir: cp(dir), phase: "code-review", kind: "review", maxRounds: 4, pass: "after-test-1", summary: s, snapshot: noSnap });
    assert.deepEqual([p.round, p.max_rounds, p.decision], [1, 3, "return"], "4 − 1 used, not review.max_rounds (5) − 1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a prose mention of a key is not a count line; a garbled count line still is unread", () => {
  const tests = "TESTS: added=1 passing=1 failing=0 skipped=0";
  const ac = "AC: total=1 covered=1 waived=0 uncovered=0";
  assert.deepEqual(parseCounts("qa", `${tests}\n${ac}\nOPEN_ISSUES: [AC: see table]`).missing, [], "`AC: see table` carries no name=N pair");
  assert.deepEqual(parseCounts("qa", `${tests}\n${ac}\n${ac}`).missing, ["AC"], "a second real line is still a count mismatch");
  assert.deepEqual(parseCounts("qa", `TESTS: failing two\n${ac}`).missing, ["TESTS"], "a garbled line is unread");
  assert.deepEqual(parseCounts("qa", `TESTS: added=1 failing=0\n${ac}`).missing, ["TESTS"], "a line missing a required key is unread");
});
