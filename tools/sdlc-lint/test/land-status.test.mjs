import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { hostname } from "node:os";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { prStatus } from "../../../plugins/sdlc/tools/land/pr.mjs";
import { collectStatus, renderStatus, renderHandoff, writeHandoff, run } from "../../../plugins/sdlc/tools/land/status.mjs";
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
    state: "OPEN", reviewDecision: "APPROVED", url: "https://x/pr/1",
    statusCheckRollup: [
      { conclusion: "SUCCESS" }, { conclusion: "NEUTRAL" }, { conclusion: "SKIPPED" },
      { conclusion: "FAILURE" }, { conclusion: "TIMED_OUT" },
      { status: "IN_PROGRESS", conclusion: "" }, { state: "PENDING" }, { state: "SUCCESS" }, { state: "ERROR" },
    ],
  });
  assert.deepEqual(prStatus("b", { cwd: fx.clone, exec }), {
    state: "OPEN", url: "https://x/pr/1", reviewDecision: "APPROVED", checks: { pass: 4, fail: 3, pending: 2 },
  });
});

test("prStatus: runs gh in the given cwd", () => {
  let seen;
  prStatus("feat/a", { cwd: "/some/dir", exec: (c, a, o) => { seen = { c, a, o }; return noPr(); } });
  assert.equal(seen.c, "gh");
  assert.deepEqual(seen.a.slice(0, 3), ["pr", "view", "feat/a"]);
  assert.equal(seen.o.cwd, "/some/dir");
});

test("collectStatus: merged PR before landing derives pr-merged-externally with a --docs-only next action", () => {
  seed("feat/a");
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "MERGED", statusCheckRollup: [] }) });
  assert.equal(row.derived, "pr-merged-externally");
  assert.equal(row.pr.state, "MERGED");
  assert.match(row.nextAction, /\/sdlc:land/);
  assert.match(row.nextAction, /--docs-only/);
});

test("collectStatus: merged PR on a landed branch is not derived", () => {
  seed("feat/a", { stage: "landed" });
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "MERGED" }) });
  assert.equal(row.derived, null);
  assert.equal(row.nextAction, "/sdlc:land cleanup feat/a");
});

test("collectStatus: next action by stage", () => {
  seed("a", { stage: "awaiting-decision" });
  seed("b", { stage: "landing:gitlink-bumped" });
  seed("c", { stage: "failed", failed_at: "docs-pushed", reason: "r", next_action: "/sdlc:land c --resume" });
  seed("d", { stage: "failed", failed_at: "code-pushed" });
  seed("e", { stage: "landed" });
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr, all: true }).map((r) => [r.branch, r]));
  assert.equal(rows.a.nextAction, "/sdlc:land a");
  assert.equal(rows.b.nextAction, "/sdlc:land b");
  assert.equal(rows.c.nextAction, "/sdlc:land c --resume");
  assert.equal(rows.d.nextAction, "/sdlc:land d");
  assert.equal(rows.e.nextAction, "/sdlc:land cleanup e");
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

test("collectStatus: docsAhead counts local docs commits offline, null when the checkout is gone", () => {
  seed("feat/a");
  seed("feat/gone", { worktree: join(fx.root, "nowhere") });
  const docs = join(fx.clone, DOCS);
  writeFileSync(join(docs, "n.md"), "n\n");
  fx.git(docs, "add", "n.md");
  fx.git(docs, "commit", "-m", "docs: n");
  const rows = Object.fromEntries(collectStatus({ cwd: fx.clone, exec: noPr }).map((r) => [r.branch, r]));
  assert.equal(rows["feat/a"].docsAhead, 1);
  assert.equal(rows["feat/gone"].docsAhead, null);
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
  seed("feat/a", { stage: "awaiting-decision", pr: "https://x/pr/1" });
  const [row] = collectStatus({ cwd: fx.clone, exec: ghJson({ state: "OPEN", url: "https://x/pr/1", reviewDecision: "APPROVED", statusCheckRollup: [] }) });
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
  assert.equal(out.text, readFileSync(out.result.handoff_path, "utf8"));
});
