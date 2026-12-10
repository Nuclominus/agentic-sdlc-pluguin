import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landHarness, DOCS } from "./helpers/land-harness.mjs";
import { fakeGh, protectMain } from "./helpers/fake-gh.mjs";
import { run as landRun } from "../../../plugins/sdlc/tools/land/land.mjs";
import { run as retireRun } from "../../../plugins/sdlc/tools/land/retire.mjs";
import { readState } from "../../../plugins/sdlc/tools/land/state.mjs";
import { run as statusRun } from "../../../plugins/sdlc/tools/land/status.mjs";
import { run as doctorRun } from "../../../plugins/sdlc/tools/land/doctor.mjs";

const { fx, common, codeR, docsR, commitFile, prepared, otherClone, path } = landHarness();

let gh;

function docsFirst(extra = "") {
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), `docs_repo:\n  path: ${DOCS}\nlanding:\n  mode: pr-docs-first\n${extra}`);
}

beforeEach(() => {
  gh = fakeGh();
  protectMain(fx.codeRemote);
  protectMain(fx.docsRemote);
  docsFirst();
});

const land = (args) => landRun(args, { cwd: fx.clone, json: false, verb: "land", exec: gh.exec });
const abandon = (args) => retireRun(args, { cwd: fx.clone, json: false, verb: "abandon", exec: gh.exec });
const codePr = (b) => gh.open({ repo: fx.codeRemote, head: b, title: `feat: ${b}` });
const docsPr = () => gh.prs.find((x) => x.repo === fx.docsRemote);
const stage = (b) => readState(common(), b).stage;
const subject = (rev) => codeR("log", "-1", "--format=%s", rev);
const asPushedByMerge = { ...process.env, FAKE_GH_MERGE: "1" };

function docsMainCommit(name, ref = "main") {
  const dir = join(fx.root, `docs-${name}`);
  fx.git(fx.root, "clone", "-q", fx.docsRemote, dir);
  commitFile(dir, `${name}.md`, `${name}\n`, `docs: ${name}`);
  const r = spawnSync("git", ["push", "origin", `HEAD:refs/heads/${ref}`], { cwd: dir, env: asPushedByMerge, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return fx.git(dir, "rev-parse", "HEAD");
}

function bumpBase(to) {
  const dir = otherClone();
  fx.git(dir, "pull", "--ff-only", "origin", "main");
  fx.git(dir, "update-index", "--cacheinfo", `160000,${to},${DOCS}`);
  fx.git(dir, "commit", "-m", "chore: another branch's pin");
  assert.equal(spawnSync("git", ["push", "origin", "HEAD:main"], { cwd: dir, env: asPushedByMerge }).status, 0);
}

test("happy path: docs PR first, then a pin commit on the code PR, no bump PR; nothing pushed to either main", async () => {
  const b = "feat/login";
  const p = await prepared(b);
  const code = codePr(b);

  let r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "docs-first:docs-merging");
  assert.equal(r.result.mode, "pr-docs-first");
  const docs = docsPr();
  assert.ok(docs, "docs PR opened");
  assert.equal(r.result.waiting.kind, "docs");
  assert.equal(r.result.waiting.number, docs.number);
  assert.equal(docs.auto, true);
  assert.equal(code.auto, false, "the code PR waits for the docs PR");
  assert.equal(codeR("rev-parse", `refs/heads/${b}`), p.codeTip);

  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "docs-first:docs-merging", "still open: no stage change");

  gh.complete(docs.number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "docs-first:code-merging");
  assert.equal(r.result.waiting.kind, "code");
  assert.equal(code.auto, true);
  const docsMerge = docsR("rev-parse", "main");
  assert.equal(subject(`refs/heads/${b}`), `chore: pin docs submodule at ${docsMerge.slice(0, 12)}`);
  assert.equal(codeR("rev-parse", `refs/heads/${b}:${DOCS}`), docsMerge);
  assert.equal(codeR("rev-parse", `refs/heads/${b}^`), p.codeTip);
  assert.equal(fx.git(p.wt, "rev-parse", "HEAD"), codeR("rev-parse", `refs/heads/${b}`), "the local branch follows the pushed pin");

  gh.complete(code.number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsMerge);
  assert.equal(gh.prs.length, 2, "no bump PR");
  assert.equal(existsSync(p.wt), false);
  assert.deepEqual(path(b), ["docs-first:docs-merging", "docs-first:pin-pushed", "docs-first:code-merging", "landed", "cleaned"]);
  const st = readState(common(), b);
  assert.equal(st.landing_mode, "pr-docs-first");
  assert.equal(st.docs_merge_commit, docsMerge);
  assert.equal(st.code_pr.number, code.number);
});

test("auto-merge disallowed: land merges the docs PR, pins and merges the code PR in one call", async () => {
  gh.policy.autoAllowed = false;
  const b = "direct";
  const p = await prepared(b);
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.equal(codeR("show", "main:feature.txt"), b);
  assert.ok(docsR("log", "--format=%s", "main").includes("docs: feature"));
  assert.equal(gh.prs.length, 2);
  assert.ok(p.codeTip);
  const codeMerge = gh.calls.find((c) => c.repo === gh.prs[0].repo && c.args[1] === "merge" && !c.args.includes("--auto"));
  assert.ok(codeMerge?.args.includes("--match-head-commit"), JSON.stringify(gh.calls.map((c) => c.args)));
});

test("no docs change and the base already covers the docs main tip: no docs PR, no pin", async () => {
  gh.policy.autoAllowed = false;
  const b = "nodocs";
  const p = await prepared(b, { docs: false });
  codePr(b);
  const gitlink = codeR("rev-parse", `main:${DOCS}`);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(gh.prs.length, 1);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), gitlink);
  assert.ok(codeR("rev-list", "main").includes(p.codeTip), "the code PR merged as is");
  assert.deepEqual(path(b), ["docs-first:code-merging", "landed", "cleaned"]);
});

test("no docs change but the base gitlink is behind the docs main tip: the code PR is pinned to the tip", async () => {
  gh.policy.autoAllowed = false;
  const b = "behind";
  await prepared(b, { docs: false });
  const tip = docsMainCommit("elsewhere");
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), tip);
  assert.deepEqual(path(b), ["docs-first:pin-pushed", "docs-first:code-merging", "landed", "cleaned"]);
});

for (const [name, arrange, why] of [
  ["missing", () => {}, /no pull request for/],
  ["closed", (b) => { codePr(b).state = "CLOSED"; }, /is closed/],
  ["retargeted", (b) => { codePr(b).base = "dev"; }, /no pull request for cp-retargeted/],
]) {
  test(`a ${name} code PR is refused before anything is pushed or opened`, async () => {
    const b = `cp-${name}`;
    await prepared(b);
    arrange(b);
    const r = await land([b]);
    assert.equal(r.code, 1, r.text);
    assert.match(r.result.error, why);
    assert.equal(stage(b), "awaiting-decision");
    assert.equal(docsPr(), undefined, "no docs PR");
    assert.notEqual(spawnSync("git", ["--git-dir", fx.docsRemote, "rev-parse", "--verify", "-q", `refs/heads/${b}`]).status, 0, "docs branch not pushed");
  });
}

test("a code PR closed while the docs PR waits: auto-merge on the docs PR is turned off and the land fails before docs merge", async () => {
  const b = "closedlater";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  const docs = docsPr();
  assert.equal(docs.auto, true);
  code.state = "CLOSED";
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "docs-first:docs-merging");
  assert.match(st.reason, /closed/);
  assert.match(st.next_action, /reopen code PR/);
  assert.equal(docs.auto, false);
  assert.equal(docs.state, "OPEN");
  code.state = "OPEN";
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "docs-first:docs-merging");
  assert.equal(docs.auto, true);
});

test("a code PR retargeted while the docs PR waits fails the land before the docs merge", async () => {
  const b = "retargetlater";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  code.base = "dev";
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "docs-first:docs-merging");
  assert.match(st.reason, /targets dev, not main/);
  assert.equal(docsPr().auto, false);
  assert.equal(docsPr().state, "OPEN");
});

test("the base moved its gitlink past the pin while the code PR waited: the pin is rebuilt and the code PR still merges", async () => {
  const b = "moved";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  assert.equal((await land([b])).code, 0);
  const later = docsMainCommit("later");
  bumpBase(later);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "docs-first:code-merging");
  assert.equal(codeR("rev-parse", `refs/heads/${b}:${DOCS}`), later);
  gh.complete(code.number);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), later);
  assert.equal((await land([b])).result.stage, "cleaned");
});

test("the base moved its gitlink behind the docs merge: land merges the base into the branch, then pins", async () => {
  const b = "rebuilt";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  const between = docsMainCommit("between");
  bumpBase(between);
  gh.complete(docsPr().number);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  const docsMerge = docsR("rev-parse", "main");
  assert.equal(subject(`refs/heads/${b}`), `chore: pin docs submodule at ${docsMerge.slice(0, 12)}`);
  assert.match(subject(`refs/heads/${b}^`), /^Merge origin\/main into rebuilt/);
  gh.complete(code.number);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsMerge);
});

test("a base gitlink that diverged from the docs main branch fails the pin and pushes nothing", async () => {
  const b = "diverged";
  const p = await prepared(b);
  codePr(b);
  await land([b]);
  const side = docsMainCommit("side", "side");
  bumpBase(side);
  gh.complete(docsPr().number);
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "docs-first:docs-merging");
  assert.equal(st.last_error.step, "pin");
  assert.match(st.reason, /diverged/);
  assert.equal(codeR("rev-parse", `refs/heads/${b}`), p.codeTip);
});

test("a code PR merged by hand before the pin lands with a warning that the base gitlink lags", async () => {
  const b = "early";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  code.auto = true;
  gh.complete(code.number);
  gh.complete(docsPr().number);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.match(r.result.warnings.join("\n"), /merged before the docs pin/);
  assert.notEqual(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("a gitlink move on the branch is not undone: the pin replaces it", async () => {
  gh.policy.autoAllowed = false;
  const b = "gl";
  const p = await prepared(b);
  fx.git(p.wt, "update-index", "--cacheinfo", `160000,${p.docsTip},${DOCS}`);
  fx.git(p.wt, "commit", "-m", "chore: move the pointer");
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.doesNotMatch(codeR("log", "--format=%s", "main"), /undo the docs submodule move/);
  assert.match(codeR("log", "--format=%s", "main"), /chore: move the pointer/);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("--docs-only is refused in pr-docs-first mode", async () => {
  const b = "flag";
  await prepared(b);
  codePr(b);
  const r = await land([b, "--docs-only"]);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /--docs-only belongs to the local landing mode; in pr-docs-first mode/);
});

test("squash merges land and clean up; the pin is squashed into the code commit", async () => {
  docsFirst("  merge_method: squash\n");
  gh.policy.autoAllowed = false;
  const b = "squashy";
  await prepared(b);
  codePr(b);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned", JSON.stringify(r.result.warnings));
  assert.equal(codeR("show", "main:feature.txt"), b);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  assert.doesNotMatch(subject("main"), /pin docs submodule/);
});

test("abandon while the docs PR waits closes it and leaves the code PR open", async () => {
  const b = "drop";
  await prepared(b);
  const code = codePr(b);
  assert.equal((await land([b])).code, 0);
  const docs = docsPr();
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(docs.state, "CLOSED");
  assert.equal(code.state, "OPEN");
  assert.doesNotMatch(r.text, /revert/);
  assert.equal(stage(b), "abandoned");
});

test("abandon after the docs PR merged warns that it cannot be un-merged and points at a revert", async () => {
  const b = "dropafter";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  const docs = docsPr();
  gh.complete(docs.number);
  assert.equal((await land([b])).code, 0);
  assert.equal(code.auto, true);
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, new RegExp(`docs PR #${docs.number} is already merged into main.*revert`, "s"));
  assert.equal(code.auto, false);
  assert.equal(code.state, "OPEN");
  assert.equal(stage(b), "abandoned");
});

test("abandon is refused once the code PR merged", async () => {
  const b = "toolate";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  await land([b]);
  gh.complete(code.number);
  const r = await abandon([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /already merged/);
  assert.equal(stage(b), "docs-first:code-merging");
});

const handoff = async (b) => (await statusRun([b, "--handoff"], { cwd: fx.clone, exec: gh.exec })).text;
const authed = (cmd, args, opts) => (cmd === "gh" && args[0] === "auth" ? { status: 0, stdout: "", stderr: "Logged in" } : gh.exec(cmd, args, opts));
const doctor = async (exec = authed) => (await doctorRun([], { cwd: fx.clone, exec })).result.findings;

test("the handoff names the pr-docs-first mode, its stage chain and the PR it waits on", async () => {
  const b = "shown";
  await prepared(b);
  codePr(b);
  let text = await handoff(b);
  assert.match(text, /Landing mode: pr-docs-first \(docs PR first, then a commit pinning the docs submodule on the code PR; no bump PR\)\./);
  assert.match(text, /\*\*\[awaiting-decision\]\*\* → docs-first:docs-merging → docs-first:pin-pushed → docs-first:code-merging → landed → cleaned/);
  await land([b]);
  text = await handoff(b);
  assert.match(text, /Waiting on: docs PR #\d+ — OPEN/);
  assert.match(text, /Docs PR: #\d+/);
});

test("doctor checks gh and reports a closed code PR for a docs-first branch, and no docs-without-code once docs merged", async () => {
  const b = "doc";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  await land([b]);
  let f = await doctor();
  assert.ok(f.some((x) => x.id === "gh-auth" && x.level === "ok"));
  assert.equal(f.some((x) => x.id === "docs-without-code"), false);
  code.state = "CLOSED";
  f = await doctor();
  const closed = f.find((x) => x.id === "landing-pr-closed");
  assert.ok(closed, JSON.stringify(f));
  assert.match(closed.message, /code PR #\d+ was closed without merging/);
});

test("review: local commits the code PR does not carry stop the pin instead of being pushed with it", async () => {
  const b = "localextra";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  fx.git(p.wt, "commit", "--allow-empty", "-m", "feat: unreviewed");
  gh.complete(docsPr().number);
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, new RegExp(`commits code PR #${code.number} does not carry`));
  assert.equal(codeR("rev-parse", `refs/heads/${b}`), p.codeTip);
  assert.equal(stage(b), "docs-first:docs-merging");
});

test("review: an early code merge that left the base gitlink off the docs main branch says so", async () => {
  docsFirst("  merge_method: squash\n");
  const b = "offmain";
  const p = await prepared(b);
  fx.git(p.wt, "update-index", "--cacheinfo", `160000,${p.docsTip},${DOCS}`);
  fx.git(p.wt, "commit", "-m", "chore: move the pointer");
  const code = codePr(b);
  await land([b]);
  code.auto = true;
  gh.complete(code.number);
  gh.complete(docsPr().number);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.result.warnings.join("\n"), /which is not on origin\/main of the docs repo/);
});

test("review: no docs PR and a code PR merged before land: no false pin warning", async () => {
  const b = "nodocsmerged";
  const p = await prepared(b, { docs: false });
  docsMainCommit("ahead");
  fx.git(p.wt, "push", "-q", "origin", b);
  const code = codePr(b);
  code.auto = true;
  gh.complete(code.number);
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.doesNotMatch(r.result.warnings.join("\n"), /merged before the docs pin/);
});

test("review: abandon is refused when the docs PR cannot be closed", async () => {
  const b = "noclose";
  await prepared(b);
  codePr(b);
  await land([b]);
  const exec = (cmd, args, opts) => (args[1] === "close" ? { status: 1, stdout: "", stderr: "HTTP 502" } : gh.exec(cmd, args, opts));
  const r = await retireRun([b], { cwd: fx.clone, json: false, verb: "abandon", exec });
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /could not close docs PR #\d+/);
  assert.equal(stage(b), "docs-first:docs-merging");
});

test("review: doctor reports a code PR closed while the docs PR waits", async () => {
  const b = "closedwait";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  code.state = "CLOSED";
  const closed = (await doctor()).find((x) => x.id === "landing-pr-closed");
  assert.ok(closed);
  assert.match(closed.message, new RegExp(`code PR #${code.number} was closed without merging`));
});

test("review: a head pushed onto the code PR after the pin stops the land and turns off its auto-merge", async () => {
  const b = "pushedafter";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  assert.equal((await land([b])).code, 0);
  assert.equal(code.auto, true);
  const dir = otherClone();
  fx.git(dir, "fetch", "-q", "origin");
  fx.git(dir, "checkout", "-q", "-B", b, `origin/${b}`);
  fx.git(dir, "update-index", "--cacheinfo", `160000,${codeR("rev-parse", `main:${DOCS}`)},${DOCS}`);
  fx.git(dir, "commit", "-m", "chore: move the pointer back");
  fx.git(dir, "push", "-q", "origin", `HEAD:refs/heads/${b}`);
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, /remote branch has commits your local branch lacks/);
  assert.match(r.result.error, new RegExp(`turned off auto-merge on code PR #${code.number}`));
  assert.equal(code.auto, false);
  assert.equal(code.state, "OPEN");
});

test("review: a base gitlink off the docs main branch stops the land before the docs PR merges", async () => {
  gh.policy.autoAllowed = false;
  const b = "offbase";
  const p = await prepared(b);
  codePr(b);
  bumpBase(docsMainCommit("side", "side"));
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "docs-first:docs-merging");
  assert.equal(st.last_error.step, "pin");
  assert.match(st.reason, /diverged/);
  assert.match(st.reason, /merging docs PR #\d+ would leave nothing code PR #\d+ could pin/);
  assert.equal(docsPr().state, "OPEN");
  assert.equal(codeR("rev-parse", `refs/heads/${b}`), p.codeTip);
});

test("review: a base gitlink that leaves docs main while the docs PR waits turns off its auto-merge", async () => {
  const b = "offbaselater";
  await prepared(b);
  codePr(b);
  await land([b]);
  const docs = docsPr();
  assert.equal(docs.auto, true);
  bumpBase(docsMainCommit("side2", "side2"));
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.equal(readState(common(), b).last_error.step, "pin");
  assert.equal(docs.auto, false);
  assert.equal(docs.state, "OPEN");
});

test("review: status does not tell a docs-first branch to wait for the docs PR once its code PR is closed", async () => {
  const b = "statusclosed";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  assert.equal(docsPr().auto, true);
  code.state = "CLOSED";
  let row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.doesNotMatch(row.nextAction, /wait for docs PR/);
  assert.match(row.nextAction, new RegExp(`reopen code PR #${code.number}`));
  assert.match(row.note, /still has auto-merge on/);
  code.state = "OPEN";
  code.base = "dev";
  row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.match(row.nextAction, new RegExp(`retarget code PR #${code.number} to main`));
  code.base = "main";
  code.state = "CLOSED";
  assert.equal((await land([b])).code, 1);
  row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.match(row.nextAction, new RegExp(`reopen code PR #${code.number}`));
});

test("review: an auto-merge that lands the old head while the pin is pushed lands with the lag warning and cleans up", async () => {
  const b = "pinrace";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  code.auto = true;
  let views = 0;
  const exec = (cmd, args, opts) => {
    const r = gh.exec(cmd, args, opts);
    if (args[1] === "view" && String(args[2]) === String(code.number) && code.state === "OPEN" && ++views === 2) gh.complete(code.number);
    return r;
  };
  const r = await landRun([b], { cwd: fx.clone, json: false, verb: "land", exec });
  assert.equal(code.state, "MERGED");
  assert.equal(r.code, 0, r.text);
  assert.match(r.result.warnings.join("\n"), /while land pushed the docs pin/);
  assert.match(r.result.warnings.join("\n"), /merged before the docs pin/);
  assert.equal(r.result.stage, "cleaned");
  assert.ok(p.codeTip);
});

test("review: a code PR merged into another base fails the land, and land follows a new code PR into the base", async () => {
  const b = "elsewhere";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  assert.equal((await land([b])).code, 0);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  let r = await land([b]);
  assert.equal(r.code, 1, r.text);
  const st = readState(common(), b);
  assert.equal(st.failed_at, "docs-first:code-merging");
  assert.match(st.reason, new RegExp(`code PR #${code.number} was merged into dev, not main`));
  assert.match(st.next_action, /open a new pull request/);
  const next = codePr(b);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(readState(common(), b).code_pr.number, next.number);
  assert.match(r.result.steps.join("\n"), new RegExp(`auto-merge \\(merge\\) on code PR #${next.number}`));
  assert.equal(next.auto, true);
  gh.complete(next.number);
  assert.equal((await land([b])).result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("review: abandon is not refused by a code PR merged into another base", async () => {
  const b = "elsewherequit";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  const r = await abandon([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(stage(b), "abandoned");
  assert.equal(docsPr().state, "CLOSED");
});

test("review: a replacement code PR already merged into the base lands the branch, and abandon is refused", async () => {
  const b = "elsewheredone";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  assert.equal((await land([b])).code, 0);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  assert.equal((await land([b])).code, 1);
  const next = codePr(b);
  next.auto = true;
  gh.complete(next.number);
  const quit = await abandon([b]);
  assert.equal(quit.code, 1, quit.text);
  assert.match(quit.result.error, new RegExp(`code PR #${next.number} is already merged into main`));
  const r = await land([b]);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.result.stage, "cleaned");
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
});

test("review: status at docs-merging points at a code PR merged into another base, and not at a closed one that has a replacement", async () => {
  const b = "statuselsewhere";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  assert.equal(docsPr().auto, true);
  Object.assign(code, { state: "MERGED", base: "dev" });
  let row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.match(row.nextAction, new RegExp(`code PR #${code.number} was merged into dev; open a new pull request`));
  assert.match(row.note, /still has auto-merge on/);
  Object.assign(code, { state: "CLOSED", base: "main" });
  codePr(b);
  row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.doesNotMatch(row.nextAction, /reopen code PR/);
});

test("review: with merge_method merge a base gitlink in the docs PR's history passes the gate; squash refuses it", async () => {
  const b = "inhistory";
  const p = await prepared(b);
  const code = codePr(b);
  await land([b]);
  bumpBase(p.docsTip);
  let r = await land([b]);
  assert.equal(r.code, 0, r.text);
  gh.complete(docsPr().number);
  r = await land([b]);
  assert.equal(r.code, 0, r.text);
  gh.complete(code.number);
  assert.equal(codeR("rev-parse", `main:${DOCS}`), docsR("rev-parse", "main"));
  docsFirst("  merge_method: squash\n");
  const c = "inhistorysquash";
  const q = await prepared(c);
  codePr(c);
  await land([c]);
  bumpBase(q.docsTip);
  r = await land([c]);
  assert.equal(r.code, 1, r.text);
  assert.equal(readState(common(), c).last_error.step, "pin");
});

test("review: an old merged PR from a reused branch name is never followed nor closes abandon", async () => {
  const b = "reused";
  await prepared(b);
  const old = codePr(b);
  Object.assign(old, { state: "MERGED", headOid: codeR("rev-parse", "main") });
  const code = codePr(b);
  await land([b]);
  assert.equal(readState(common(), b).code_pr.number, code.number);
  code.state = "CLOSED";
  const r = await land([b]);
  assert.equal(r.code, 1, r.text);
  assert.equal(readState(common(), b).code_pr.number, code.number);
  assert.match(readState(common(), b).reason, /closed without merging/);
  const quit = await abandon([b]);
  assert.equal(quit.code, 0, quit.text);
  assert.equal(stage(b), "abandoned");
});

test("review: status at code-merging points at land when a code PR merged elsewhere already has a replacement", async () => {
  const b = "statusreplaced";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  gh.complete(docsPr().number);
  assert.equal((await land([b])).code, 0);
  Object.assign(code, { state: "MERGED", base: "dev", auto: false });
  const next = codePr(b);
  const row = (await statusRun([b], { cwd: fx.clone, exec: gh.exec })).result.rows[0];
  assert.match(row.nextAction, new RegExp(`it follows code PR #${next.number}`));
});

test("review: abandon is refused when a replacement merged into the base while the recorded code PR is open on another base", async () => {
  const b = "retargetedmerged";
  await prepared(b);
  const code = codePr(b);
  await land([b]);
  code.base = "dev";
  const next = codePr(b);
  next.auto = true;
  gh.complete(next.number);
  const r = await abandon([b]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.result.error, new RegExp(`code PR #${next.number} is already merged into main`));
});
