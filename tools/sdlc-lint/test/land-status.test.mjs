import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { hostname } from "node:os";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { prStatus, defaultExec } from "../../../plugins/sdlc/tools/land/pr.mjs";
import { collectStatus, renderStatus, renderHandoff, writeHandoff, run, normaliseNext } from "../../../plugins/sdlc/tools/land/status.mjs";
import { writeState, stateKey } from "../../../plugins/sdlc/tools/land/state.mjs";

const DOCS = "docs-site";
let fx;
const saved = {};

beforeEach(() => {
  fx = makeFixture({ docsPath: DOCS });
  const env = {
    HOME: join(fx.root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\n`);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fx.cleanup();
});

const common = () => join(fx.clone, ".git");
const seed = (branch, extra = {}) =>
  writeState(common(), branch, { branch, stage: "pr-open", worktree: fx.clone, docs_path: DOCS, runs: ["r1"], pr: null, ...extra });
const ghJson = (o) => () => ({ status: 0, stdout: JSON.stringify(o), stderr: "" });
const noGh = () => ({ status: null, error: new Error("ENOENT"), stdout: "", stderr: "" });
const noPr = () => ({ status: 1, stdout: "", stderr: 'no pull requests found for branch "x"' });
const onBase = (...branches) => branches.forEach((b) => fx.git(fx.clone, "branch", b, "origin/main"));
const ahead = (b) => {
  fx.git(fx.clone, "checkout", "-q", "-b", b, "origin/main");
  writeFileSync(join(fx.clone, `${b.replace(/\//g, "-")}.txt`), "x\n");
  fx.git(fx.clone, "add", ".");
  fx.git(fx.clone, "reset", "-q", ".sdlc");
  fx.git(fx.clone, "commit", "-q", "-m", `feat: ${b}`);
  fx.git(fx.clone, "checkout", "-q", "main");
};

test("prStatus: gh missing is UNKNOWN, never throws", () => {
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec: noGh }), { state: "UNKNOWN" });
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec: () => { throw new Error("boom"); } }), { state: "UNKNOWN" });
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec: () => ({ status: 1, stdout: "", stderr: "network down" }) }), { state: "UNKNOWN" });
});

test("prStatus: no PR is NONE", () => {
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec: noPr }), { state: "NONE" });
});

test("prStatus: parses state, review decision, url and tallies checks", () => {
  const exec = ghJson({
    state: "OPEN", number: 1, reviewDecision: "APPROVED", url: "https://x/pr/1",
    statusCheckRollup: [
      { conclusion: "SUCCESS" }, { conclusion: "NEUTRAL" }, { conclusion: "SKIPPED" },
      { conclusion: "FAILURE" }, { conclusion: "TIMED_OUT" },
      { status: "IN_PROGRESS", conclusion: "" }, { state: "PENDING" }, { state: "SUCCESS" }, { state: "ERROR" },
    ],
  });
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec }), {
    state: "OPEN", number: 1, url: "https://x/pr/1", reviewDecision: "APPROVED", checks: { pass: 4, fail: 3, pending: 2 },
  });
});

test("prStatus: runs gh in the given cwd", () => {
  let seen;
  prStatus("feat/a", { cwd: "/some/dir", exec: (c, a, o) => { seen = { c, a, o }; return noPr(); } });
  assert.equal(seen.c, "gh");
  assert.deepEqual(seen.a.slice(0, 3), ["pr", "view", "feat/a"]);
  assert.equal(seen.o.cwd, "/some/dir");
});

test("prStatus: a branch name gh would read as a PR number is not queried", () => {
  let calls = 0;
  const exec = () => { calls += 1; return noPr(); };
  for (const b of ["123", "#12"]) {
    assert.deepEqual(prStatus(b, { cwd: fx.clone, exec }), { state: "UNKNOWN", reason: "the branch name reads as a PR number; not queried" });
  }
  assert.equal(calls, 0);
  seed("123");
  const [row] = collectStatus({ cwd: fx.clone, exec });
  const md = renderHandoff(row);
  assert.match(md, /State: UNKNOWN \(the branch name reads as a PR number; not queried\)/);
  assert.doesNotMatch(md, /gh unavailable/);
});

test("collectStatus: a merged PR derives only when the branch tip is already in the remote base", () => {
  seed("feat/sq");
  seed("feat/none");
  ahead("feat/sq");
  const [sq, none] = ["feat/sq", "feat/none"].map((b) => collectStatus({ cwd: fx.clone, branch: b, exec: ghJson({ state: "MERGED", number: 3, url: "https://x/pull/3", statusCheckRollup: [] }) })[0]);
  for (const row of [sq, none]) {
    assert.equal(row.pr.state, "MERGED");
    assert.equal(row.derived, null);
    assert.equal(row.nextAction, `/sdlc:land ${row.branch}`);
  }
});

test("collectStatus: merged PR before landing derives pr-merged-externally with a --docs-only next action", () => {
  seed("feat/a");
  onBase("feat/a");
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "MERGED", statusCheckRollup: [] }) });
  assert.equal(row.derived, "pr-merged-externally");
  assert.equal(row.pr.state, "MERGED");
  assert.match(row.nextAction, /\/sdlc:land/);
  assert.match(row.nextAction, /--docs-only/);
});

test("collectStatus: failed_at drives the derived check; code-pushed is never derived", () => {
  seed("f", failedAs("docs-pushed", "code-push", "r", "land f"));
  seed("g", failedAs("code-pushed", "cleanup", "r", "land g"));
  seed("h", { stage: "code-pushed" });
  seed("i", { stage: "landing:code-merged-local" });
  onBase("f", "g", "h", "i");
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: ghJson({ state: "MERGED", statusCheckRollup: [] }) }).map((r) => [r.branch, r]));
  assert.equal(rows.f.derived, "pr-merged-externally");
  assert.equal(rows.f.nextAction, "/sdlc:land f --docs-only");
  assert.equal(rows.g.derived, null);
  assert.equal(rows.h.derived, null);
  assert.equal(rows.h.nextAction, "finish /sdlc:land f first");
  assert.equal(rows.i.derived, "pr-merged-externally");
});

test("collectStatus: a gh PR whose number or url differs from the stored ref is ignored", () => {
  seed("feat/a", { pr: { url: "https://x/pull/5", number: 5 } });
  seed("feat/b", { pr: { url: "https://x/pull/7", number: null } });
  const exec = ghJson({ state: "MERGED", number: 3, url: "https://x/pull/3", statusCheckRollup: [] });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec }).map((r) => [r.branch, r]));
  for (const b of ["feat/a", "feat/b"]) {
    assert.equal(rows[b].derived, null);
    assert.equal(rows[b].pr, null);
    assert.equal(rows[b].nextAction, `/sdlc:land ${b}`);
  }
  assert.equal(rows["feat/a"].pr_ref.url, "https://x/pull/5");
  const md = renderHandoff(rows["feat/a"]);
  assert.match(md, /https:\/\/x\/pull\/5/);
  assert.match(md, /https:\/\/x\/pull\/3/);
  assert.match(md, /ignored/);
});

test("collectStatus: the stored PR ref survives when gh is not queried and its URL is shown", () => {
  seed("feat/a", { stage: "landed", pr: { url: "https://x/pull/9", number: 9 } });
  let calls = 0;
  const [row] = collectStatus({ cwd: fx.clone, exec: () => { calls += 1; return noPr(); } });
  assert.equal(calls, 0);
  assert.equal(row.pr, null);
  assert.deepEqual(row.pr_ref, { url: "https://x/pull/9", number: 9 });
  assert.match(renderHandoff(row), /URL: https:\/\/x\/pull\/9/);
  assert.match(renderStatus([row]), /https:\/\/x\/pull\/9/);
});

test("collectStatus: after one gh timeout no further gh call is made and every row is UNKNOWN", () => {
  for (const b of ["a", "b", "c"]) seed(b);
  let calls = 0;
  const timedOut = () => {
    calls += 1;
    return { status: null, signal: "SIGKILL", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  };
  const rows = collectStatus({ cwd: fx.clone, exec: timedOut });
  assert.equal(calls, 1);
  assert.deepEqual(rows.map((r) => r.pr.state), ["UNKNOWN", "UNKNOWN", "UNKNOWN"]);
  assert.match(renderHandoff(rows[0]), /UNKNOWN \(gh unavailable, not authenticated, or offline\)/);
});

test("defaultExec: a command that outlives the timeout yields an error, and prStatus maps it to UNKNOWN", () => {
  const r = defaultExec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 200 });
  assert.equal(r.error?.code, "ETIMEDOUT");
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec: () => r }), { state: "UNKNOWN" });
});

test("collectStatus: PR identity compares numbers when both are known, otherwise normalised urls", () => {
  seed("feat/a", { pr: { url: "https://x/pull/5", number: 5 } });
  seed("feat/b", { pr: { url: "https://x/pull/7/", number: null } });
  onBase("feat/a", "feat/b");
  const byBranch = { "feat/a": { number: 5, url: "https://X/pull/5/" }, "feat/b": { number: 7, url: "https://X/PULL/7" } };
  const exec = (c, a) => ({ status: 0, stderr: "", stdout: JSON.stringify({ state: "MERGED", statusCheckRollup: [], ...byBranch[a[2]] }) });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec }).map((r) => [r.branch, r]));
  for (const b of ["feat/a", "feat/b"]) {
    assert.equal(rows[b].pr?.state, "MERGED");
    assert.equal(rows[b].derived, "pr-merged-externally");
  }
});

test("collectStatus: gh calls stop early only after a missing gh or a timeout", () => {
  for (const b of ["a", "b", "c"]) seed(b);
  const failing = (code) => {
    let calls = 0;
    const exec = () => { calls += 1; return { status: null, stdout: "", stderr: "", error: Object.assign(new Error(code), { code }) }; };
    collectStatus({ cwd: fx.clone, exec });
    return calls;
  };
  assert.equal(failing("ENOENT"), 1);
  assert.equal(failing("ETIMEDOUT"), 1);
  assert.equal(failing("ENOBUFS"), 3);
});

test("collectStatus: an open run blocks the land offer; the next action says to finish or seal it", () => {
  seed("feat/a", { stage: "pr-open" });
  seed("feat/gone", { stage: "pr-open", worktree: join(fx.root, "nowhere") });
  const plans = join(fx.clone, "docs", "plans");
  mkdirSync(join(plans, "run-open", ".checkpoint"), { recursive: true });
  mkdirSync(join(plans, "run-done", ".checkpoint", "_sealed"), { recursive: true });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.deepEqual(rows["feat/a"].openRuns, ["run-open"]);
  assert.equal(rows["feat/a"].nextAction, `finish or seal run(s) run-open in ${fx.clone}`);
  assert.match(renderHandoff(rows["feat/a"]), /Open run\(s\): run-open/);
  assert.deepEqual(rows["feat/gone"].openRuns, []);
  assert.equal(rows["feat/gone"].nextAction, "/sdlc:land feat/gone");
});

test("collectStatus: merged PR on a landed branch is not derived", () => {
  seed("feat/a", { stage: "landed" });
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "MERGED" }) });
  assert.equal(row.derived, null);
  assert.equal(row.nextAction, "/sdlc:land cleanup feat/a");
});

const lastError = (step, reason, next_action) => ({ at: "2026-12-01T00:00:00.000Z", step, reason, next_action });
const failedAs = (failed_at, step, reason, next_action) =>
  ({ stage: "failed", failed_at, reason, next_action, last_error: lastError(step, reason, next_action) });

test("collectStatus: next action by stage", () => {
  seed("a", { stage: "awaiting-decision" });
  seed("b", { stage: "landing:gitlink-bumped" });
  seed("c", failedAs("landing:code-merged-local", "bump", "git update-index failed", "land c"));
  seed("d", failedAs("code-pushed", "cleanup", "x", "land d"));
  seed("e", { stage: "landed" });
  seed("f", { stage: "pr-open" });
  seed("g", { stage: "docs-committed" });
  seed("h", { stage: "setup" });
  seed("i", { stage: "in-progress" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr, all: true }).map((r) => [r.branch, r]));
  assert.equal(rows.a.nextAction, "/sdlc:land a");
  assert.equal(rows.b.nextAction, "/sdlc:land b");
  assert.equal(rows.c.nextAction, "/sdlc:land c");
  assert.equal(rows.d.nextAction, "/sdlc:land d");
  assert.equal(rows.e.nextAction, "/sdlc:land cleanup e");
  assert.equal(rows.f.nextAction, "/sdlc:land f");
  assert.equal(rows.g.nextAction, "/sdlc:land g");
  assert.equal(rows.h.nextAction, `run the pipeline in ${fx.clone}`);
  assert.equal(rows.i.nextAction, `run the pipeline in ${fx.clone}`);
});

test("collectStatus: land's CLI-form next_action is normalised only where it starts a command", () => {
  const prose = `merge origin/main into n in ${fx.clone} and resolve the conflict, then land n`;
  seed("n", failedAs("landing:docs-merged-local", "code-merge", "CONFLICT (content)", prose));
  seed("m", failedAs("landing:code-merged-local", "bump", "r", "land m"));
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.equal(rows.n.nextAction, `merge origin/main into n in ${fx.clone} and resolve the conflict, then /sdlc:land n`);
  assert.equal(rows.m.nextAction, "/sdlc:land m");
  assert.equal(normaliseNext("the island land is not a command"), "the island land is not a command");
  assert.equal(normaliseNext("/sdlc:land m"), "/sdlc:land m");
  assert.equal(normaliseNext("land feat/x --docs-only"), "/sdlc:land feat/x --docs-only");
});

test("collectStatus + renderHandoff: a land failure at awaiting-decision shows last_error and prefers its next action", () => {
  const docs = join(fx.clone, DOCS);
  const next = `resolve the conflict on docs branch a in ${docs} (rerun the pipeline or fix by hand), then land a`;
  seed("a", {
    stage: "awaiting-decision", last_error: lastError("docs-merge", "CONFLICT (content): Merge conflict in x.md", next),
    history: hist(["pr-open", "awaiting-decision", "2026-11-30T00:00:00.000Z"]),
  });
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  const want = `resolve the conflict on docs branch a in ${docs} (rerun the pipeline or fix by hand), then /sdlc:land a`;
  assert.equal(row.nextAction, want);
  const md = renderHandoff(row);
  assert.match(md, /Last land attempt failed at step `docs-merge`/);
  assert.match(md, /CONFLICT \(content\): Merge conflict in x\.md/);
  assert.ok(md.includes(want));
  assert.doesNotMatch(md, /then land a/);
});

const hist = (...steps) => steps.map(([from, to, at]) => ({ from, to, at }));

test("collectStatus: a stale last_error never turns a pre-decision stage into a land", () => {
  seed("a", {
    stage: "in-progress", last_error: lastError("docs-merge", "r", "land a"),
    history: hist(["pr-open", "awaiting-decision", "2026-11-30T00:00:00.000Z"], ["awaiting-decision", "in-progress", "2026-12-01T01:00:00.000Z"]),
  });
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.equal(row.nextAction, `run the pipeline in ${fx.clone}`);
  assert.match(renderHandoff(row), /Earlier land attempt failed at step `docs-merge`/);
});

test("collectStatus: last_error older than the latest transition is shown as earlier and its next step is not used", () => {
  seed("a", {
    stage: "awaiting-decision", last_error: lastError("docs-merge", "CONFLICT", "resolve the conflict, then land a"),
    history: hist(
      ["pr-open", "awaiting-decision", "2026-11-30T00:00:00.000Z"],
      ["awaiting-decision", "in-progress", "2026-12-01T01:00:00.000Z"],
      ["in-progress", "awaiting-decision", "2026-12-01T02:00:00.000Z"],
    ),
  });
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.equal(row.nextAction, "/sdlc:land a");
  const md = renderHandoff(row);
  assert.match(md, /Earlier land attempt failed at step `docs-merge`/);
  assert.doesNotMatch(md, /Last land attempt/);
  assert.doesNotMatch(md, /Its next step/);
});

test("collectStatus: default hides cleaned and abandoned, keeps landed; --all shows everything", () => {
  for (const [b, stage] of [["a", "pr-open"], ["b", "landed"], ["c", "cleaned"], ["d", "abandoned"]]) seed(b, { stage });
  assert.deepEqual(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => r.branch), ["a", "b"]);
  assert.deepEqual(collectStatus({ cwd: fx.clone, exec: noPr, all: true }).map((r) => r.branch), ["a", "b", "c", "d"]);
  assert.deepEqual(collectStatus({ cwd: fx.clone, exec: noPr, branch: "d" }).map((r) => r.branch), ["d"]);
});

test("collectStatus: lock holder is attached only to its own branch", () => {
  seed("feat/a");
  seed("feat/b");
  const h = { pid: process.pid, host: hostname(), branch: "feat/a", started_at: "2026-01-01T00:00:00Z" };
  writeFileSync(join(common(), "sdlc-merge.lock"), JSON.stringify(h));
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.deepEqual(rows["feat/a"].lock, h);
  assert.equal(rows["feat/b"].lock, null);
});

test("collectStatus: docsAhead counts the docs branch ref offline, null when the checkout or branch is gone and from docs-pushed on", () => {
  seed("feat/a");
  seed("feat/none");
  seed("feat/gone", { worktree: join(fx.root, "nowhere") });
  seed("feat/pushed", { stage: "docs-pushed", docs_commit: "abc" });
  seed("feat/fp", failedAs("docs-pushed", "code-push", "r", "land feat/fp"));
  const docs = join(fx.clone, DOCS);
  fx.git(docs, "checkout", "-b", "feat/a");
  writeFileSync(join(docs, "n.md"), "n\n");
  fx.git(docs, "add", "n.md");
  fx.git(docs, "commit", "-m", "docs: n");
  fx.git(docs, "checkout", "-b", "feat/pushed");
  fx.git(docs, "checkout", "-b", "feat/fp");
  fx.git(docs, "checkout", "--detach", "origin/main");
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr, all: true }).map((r) => [r.branch, r]));
  assert.equal(rows["feat/a"].docsAhead, 1);
  assert.equal(rows["feat/none"].docsAhead, null);
  assert.equal(rows["feat/gone"].docsAhead, null);
  assert.equal(rows["feat/pushed"].docsAhead, null);
  assert.equal(rows["feat/fp"].docsAhead, null);
});

test("collectStatus: a branch with docs on main but code not landed blocks the other lands, offline", () => {
  seed("x", { ...failedAs("docs-pushed", "code-push", "code push failed twice: rejected", "land x"), docs_commit: "abc", docs_published: "abc" });
  seed("y", { stage: "awaiting-decision" });
  seed("z", { stage: "in-progress" });
  seed("w", { stage: "landed" });
  let calls = 0;
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: () => { calls += 1; return noPr(); } }).map((r) => [r.branch, r]));
  assert.equal(rows.x.nextAction, "/sdlc:land x");
  assert.equal(rows.x.note, "docs already on main, code not landed — blocks other lands; abandon is closed");
  assert.match(renderHandoff(rows.x), /blocks other lands/);
  assert.equal(rows.y.nextAction, "finish /sdlc:land x first");
  assert.equal(rows.y.note ?? null, null);
  assert.equal(rows.z.nextAction, `run the pipeline in ${fx.clone}`);
  assert.equal(rows.w.nextAction, "/sdlc:land cleanup w");
  assert.equal(calls, 2);
});

test("collectStatus: a published docs sha with code not pushed also blocks", () => {
  seed("x", { ...failedAs("landing:gitlink-bumped", "docs-push", "docs push rejected", "land x"), docs_commit: "abc", docs_published: "abc" });
  seed("y", { stage: "pr-open" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.equal(rows.x.note, "docs may already be on main, code not landed — likely blocks other lands; abandon may be refused");
  assert.equal(rows.y.nextAction, "likely blocked: finish /sdlc:land x first");
  assert.equal(rows.y.blockedLand, "/sdlc:land y");
  assert.match(renderHandoff(rows.y), /If you insist: \/sdlc:land y/);
});

test("collectStatus: a branch at docs-pushed also blocks a likely blocker", () => {
  seed("x", { ...failedAs("docs-pushed", "code-push", "rejected", "land x"), docs_commit: "abc", docs_published: "abc" });
  seed("y", { ...failedAs("landing:gitlink-bumped", "docs-push", "rejected", "land y"), docs_commit: "def", docs_published: "def" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.equal(rows.x.nextAction, "/sdlc:land x");
  assert.equal(rows.y.nextAction, "finish /sdlc:land x first");
  assert.equal(rows.y.blockedLand, undefined);
  assert.match(rows.y.note, /docs may already be on main/);
});

test("renderStatus: fixed columns for two rows, null docsAhead shown as a dash", () => {
  const rows = [
    { branch: "feat/a", stage: "pr-open", runs: ["r1", "r2"], docsAhead: 2, pr: { state: "OPEN", checks: { pass: 3, fail: 1, pending: 0 } }, nextAction: "/sdlc:land feat/a" },
    { branch: "feat/b", stage: "failed", failed_at: "docs-pushed", runs: [], docsAhead: null, pr: { state: "NONE" }, nextAction: "/sdlc:land feat/b" },
  ];
  const lines = renderStatus(rows).split("\n");
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0].split("|").map((s) => s.trim()), ["branch", "stage", "runs", "docs↑", "PR", "next"]);
  assert.deepEqual(lines[1].split("|").map((s) => s.trim()), ["feat/a", "pr-open", "2", "2", "OPEN 3✓ 1✗", "/sdlc:land feat/a"]);
  assert.deepEqual(lines[2].split("|").map((s) => s.trim()), ["feat/b", "failed@docs-pushed", "0", "—", "NONE", "/sdlc:land feat/b"]);
});

test("renderHandoff: five sections and the current stage marked", () => {
  seed("feat/a", { stage: "awaiting-decision", pr: { url: "https://x/pull/1", number: 1 } });
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "OPEN", number: 1, url: "https://x/pull/1", reviewDecision: "APPROVED", statusCheckRollup: [] }) });
  const md = renderHandoff(row);
  for (const h of ["Where it stands", "Runs", "Pull request", "Merge stage", "Next step"]) assert.match(md, new RegExp(`^#+ ${h}$`, "m"));
  assert.match(md, /\*\*\[awaiting-decision\]\*\*/);
  assert.match(md, /setup → in-progress → docs-committed → pr-open/);
  assert.equal((md.match(/\*\*\[/g) ?? []).length, 1);
  assert.match(md, /\/sdlc:land feat\/a/);
  assert.match(md, /r1/);
});

test("renderHandoff: failed marks failed_at with the reason; abandoned says so", () => {
  seed("f", { stage: "failed", failed_at: "docs-pushed", reason: "push rejected" });
  seed("g", { stage: "abandoned" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr, all: true }).map((r) => [r.branch, r]));
  const f = renderHandoff(rows.f);
  assert.match(f, /\*\*\[docs-pushed\]\*\*/);
  assert.match(f, /failed/i);
  assert.match(f, /push rejected/);
  const g = renderHandoff(rows.g);
  assert.match(g, /abandoned/i);
  assert.doesNotMatch(g, /\*\*\[/);
  assert.match(f, /Landing mode: local/);
  assert.doesNotMatch(g, /Landing mode/);
});

test("renderHandoff: no landing mode line when docs_repo is disabled; its config warnings still show", () => {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  landing:\n    mode: pr\n");
  seed("feat/a", { stage: "awaiting-decision" });
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.equal(row.local_landing, false);
  const md = renderHandoff(row);
  assert.doesNotMatch(md, /Landing mode/);
  assert.match(md, /Config warning: docs_repo\.landing is ignored/);
  assert.match(md, /Config warning: docs_repo\.path is missing/);
});

test("renderHandoff: a failed handoff shows the reason once; last_error adds only step and next step unless its reason differs", () => {
  seed("f", failedAs("landing:code-merged-local", "bump", "git update-index failed", "land f"));
  seed("g", { ...failedAs("landing:code-merged-local", "bump", "git update-index failed", "land g"), reason: "older reason" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  const f = renderHandoff(rows.f);
  assert.equal(f.split("git update-index failed").length - 1, 1);
  assert.match(f, /Last land attempt failed at step `bump`/);
  assert.match(f, /Its next step: \/sdlc:land f/);
  const g = renderHandoff(rows.g);
  assert.match(g, /older reason/);
  assert.match(g, /git update-index failed/);
});

test("renderHandoff: a removed worktree is marked", () => {
  seed("feat/a", { worktree: join(fx.root, "nowhere") });
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.match(renderHandoff(row), new RegExp(`Worktree: ${join(fx.root, "nowhere")} \\(removed\\)`));
  seed("feat/a");
  const [live] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.doesNotMatch(renderHandoff(live), /\(removed\)/);
});

test("renderHandoff: a stale lock is annotated; an unreadable lock file is shown in handoff and list", async () => {
  seed("feat/a");
  const dead = { pid: 99999999, host: hostname(), branch: "feat/a", started_at: "2026-01-01T00:00:00Z" };
  writeFileSync(join(common(), "sdlc-merge.lock"), JSON.stringify(dead));
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.match(renderHandoff(row), /merge lock \(pid 99999999 on .+, stale\)/);
  writeFileSync(join(common(), "sdlc-merge.lock"), "{garbage");
  const [bad] = collectStatus({ cwd: fx.clone, exec: noPr });
  assert.match(renderHandoff(bad), /lock file unreadable — run \/sdlc:doctor/);
  const out = await run([], { cwd: fx.clone, json: false, verb: "status", exec: noPr });
  assert.match(out.text, /lock file unreadable — run \/sdlc:doctor/);
});

test("writeHandoff: writes <key>.md beside the state file and returns an absolute path", () => {
  seed("feat/a");
  const [row] = collectStatus({ cwd: fx.clone, exec: noPr });
  const p = writeHandoff(common(), row);
  assert.ok(isAbsolute(p));
  assert.equal(p, join(common(), "sdlc", "land", `${stateKey("feat/a")}.md`));
  assert.equal(readFileSync(p, "utf8"), renderHandoff(row));
});

test("run: list form returns lock, rows and corrupt entries; corrupt never throws", async () => {
  seed("feat/a");
  writeFileSync(join(common(), "sdlc", "land", "bad.json"), "{nope");
  const h = { pid: process.pid, host: hostname(), branch: "feat/a", started_at: "2026-01-01T00:00:00Z" };
  writeFileSync(join(common(), "sdlc-merge.lock"), JSON.stringify(h));
  const out = await run([], { cwd: fx.clone, json: true, verb: "status", exec: noPr });
  assert.equal(out.code, 0);
  assert.deepEqual(out.result.lock, h);
  assert.deepEqual(out.result.rows.map((r) => r.branch), ["feat/a"]);
  assert.equal(out.result.corrupt.length, 1);
  assert.match(out.text, /merge lock: held by/);
  assert.match(out.text, /bad\.json/);
  assert.match(out.text, /\/sdlc:doctor/);
});

test("run: a state file that is valid JSON but no land state is listed as corrupt, never thrown", async () => {
  seed("feat/a");
  writeFileSync(join(common(), "sdlc", "land", "nul.json"), "null");
  writeFileSync(join(common(), "sdlc", "land", "empty.json"), "{}");
  const out = await run([], { cwd: fx.clone, json: false, verb: "status", exec: noPr });
  assert.equal(out.code, 0);
  assert.deepEqual(out.result.rows.map((r) => r.branch), ["feat/a"]);
  assert.equal(out.result.corrupt.length, 2);
  assert.match(out.text, /nul\.json/);
  assert.match(out.text, /empty\.json/);
});

test("run: a corrupt state file for the queried branch is named as corrupt, not as missing", async () => {
  mkdirSync(join(common(), "sdlc", "land"), { recursive: true });
  const file = join(common(), "sdlc", "land", `${stateKey("feat/a")}.json`);
  writeFileSync(file, "{garbage");
  for (const args of [["feat/a"], ["feat/a", "--handoff"]]) {
    const out = await run(args, { cwd: fx.clone, json: true, verb: "status", exec: noPr });
    assert.equal(out.code, 1);
    assert.match(out.result.error, /corrupt/);
    assert.ok(out.result.error.includes(file));
    assert.match(out.result.error, /\/sdlc:doctor/);
    assert.doesNotMatch(out.result.error, /no land state/);
  }
});

test("run: unknown branch exits 1; --handoff needs exactly one branch", async () => {
  seed("feat/a");
  const ctx = { cwd: fx.clone, json: true, verb: "status", exec: noPr };
  assert.equal((await run(["nope"], ctx)).code, 1);
  assert.equal((await run(["--handoff"], ctx)).code, 2);
  assert.equal((await run(["a", "b", "--handoff"], ctx)).code, 2);
  assert.equal((await run(["--bogus"], ctx)).code, 2);
});

test("run: --handoff prints the markdown, rewrites the file and reports its path", async () => {
  seed("feat/a");
  const out = await run(["feat/a", "--handoff"], { cwd: fx.clone, json: true, verb: "status", exec: noPr });
  assert.equal(out.code, 0);
  assert.ok(isAbsolute(out.result.handoff_path));
  assert.ok(existsSync(out.result.handoff_path));
  assert.equal(out.result.row.branch, "feat/a");
  const file = readFileSync(out.result.handoff_path, "utf8");
  assert.equal(out.text, `${file}handoff: ${out.result.handoff_path}`);
  assert.doesNotMatch(file, /^handoff: /m);
});
