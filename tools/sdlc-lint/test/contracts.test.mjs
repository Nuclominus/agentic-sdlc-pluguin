import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { parseContracts } from "../lib/contracts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "..", "fixtures", "compliance");
const REPO = resolve(HERE, "..", "..", "..");

test("parses every sdlc-contract block and ignores other fenced blocks", () => {
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-ok.md"));
  assert.deepEqual(errors, []);
  assert.deepEqual(contracts.map((c) => c.id), ["5b-0-enrich", "6-journal"]);
  assert.equal(contracts[0].requires, "bash_match");
  assert.equal(contracts[0].cardinality, "once-per-run");
  assert.equal(contracts[0].since, "2026-07-07");
  assert.deepEqual(contracts[0].applies_when, []);
});

test("parses applies_when into structured conditions", () => {
  const { contracts } = parseContracts(join(FIX, "skill-contracts-ok.md"));
  assert.deepEqual(contracts[1].applies_when, [
    { field: "headless_mode", op: "==", value: false },
  ]);
});

test("every error class is reported, and none is thrown", () => {
  let res;
  assert.doesNotThrow(() => { res = parseContracts(join(FIX, "skill-contracts-bad.md")); });
  const joined = res.errors.join("\n");
  assert.match(joined, /duplicate id 'dup'/);
  assert.match(joined, /unknown requires 'telepathy'/);
  assert.match(joined, /uncompilable pattern/);
  assert.match(joined, /since must be YYYY-MM-DD/);
  assert.match(joined, /unparseable applies_when condition/);
  assert.match(joined, /not a mapping|missing required field/);
});

test("a contract with errors is excluded from the returned set", () => {
  const { contracts } = parseContracts(join(FIX, "skill-contracts-bad.md"));
  assert.equal(contracts.some((c) => c.id === "bad-regex"), false);
});

test("a missing file is an error, not a throw", () => {
  const { contracts, errors } = parseContracts(join(FIX, "no-such-file.md"));
  assert.deepEqual(contracts, []);
  assert.match(errors.join(" "), /cannot read/);
});

test("the real orchestrator SKILL.md parses with zero errors", () => {
  const { errors } = parseContracts(
    join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"));
  assert.deepEqual(errors, []);
});

test("the orchestrator declares exactly the live contract set", () => {
  const { contracts } = parseContracts(
    join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"));
  assert.deepEqual(contracts.map((c) => c.id).sort(), [
    // 0-resolve joined the set when Steps 0→1d collapsed into one command (ADR-0019). It is the
    // shape that measures 100% over 28 runs: one Bash line, once per run.
    // 3b-1a-expertise-block joined it when ADR-0021 made platform expertise something the
    // orchestrator hands over rather than something the agent body already carried (PR-4).
    // 3b-1a-skill-scope joined it with ADR-0037: the inverse of the mandate contract — catalog
    // skills a role used that the matrix never gave it, judged from the seal's recorded matrix.
    "0-resolve", "2-4-anchor", "3b-1a-expertise-block", "3b-1a-mandatory-skill", "3b-1a-skill-scope", "3d-1b-phase-cost",
    "5b-finish", "6-journal",
  ]);
  assert.equal(contracts.every((c) => c.until === null), true);
});

test("the archive declares exactly the retired set, each with a window", () => {
  const { contracts, errors } = parseContracts(
    join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/contracts-retired.md"));
  assert.deepEqual(errors, []);
  assert.deepEqual(contracts.map((c) => c.id).sort(), ["5-clock", "5b-0-enrich", "5b-2-report"]);
  assert.equal(contracts.every((c) => c.until === "2026-07-28"), true);
});

test("live and retired sets parse together without a duplicate id", () => {
  const base = join(REPO, "plugins/sdlc/skills/pipeline-orchestrator");
  const { contracts, errors } = parseContracts([join(base, "SKILL.md"), join(base, "contracts-retired.md")]);
  assert.deepEqual(errors, []);
  assert.equal(contracts.length, 11);
});

test("until is optional and defaults to null", () => {
  const { contracts } = parseContracts(join(FIX, "skill-contracts-ok.md"));
  assert.equal(contracts[0].until, null);
});

test("a retired contract carries its until date", () => {
  const { contracts, errors } = parseContracts(join(FIX, "contracts-retired-ok.md"));
  assert.deepEqual(errors, []);
  assert.equal(contracts[0].id, "5-clock");
  assert.equal(contracts[0].until, "2026-07-28");
});

test("a malformed or backwards until is an error, not a throw", () => {
  const { errors } = parseContracts(join(FIX, "skill-contracts-bad.md"));
  const joined = errors.join("\n");
  assert.match(joined, /until must be YYYY-MM-DD/);
  assert.match(joined, /precedes since/);
});

test("parseContracts accepts a list of files and unions them", () => {
  const { contracts, errors } = parseContracts([
    join(FIX, "skill-contracts-ok.md"), join(FIX, "contracts-retired-ok.md")]);
  assert.deepEqual(errors, []);
  assert.deepEqual(contracts.map((c) => c.id), ["5b-0-enrich", "6-journal", "5-clock"]);
});

test("an id duplicated ACROSS files is reported once and excluded", () => {
  const { contracts, errors } = parseContracts([
    join(FIX, "skill-contracts-ok.md"), join(FIX, "skill-contracts-ok.md")]);
  assert.match(errors.join("\n"), /duplicate id '5b-0-enrich'/);
  assert.equal(contracts.filter((c) => c.id === "5b-0-enrich").length, 1);
});

test("every bash_match pattern matches a command this document actually tells you to run", () => {
  // Review finding 1 on #121: `0-resolve` shipped as `resolve/cli\.mjs plan`, while the command it
  // guards is `node "…/resolve/cli.mjs" plan` — a closing quote where the pattern wanted a space.
  // It compiled, it parsed, it appeared in the live set, and it reported a flat 0% on every run.
  // The two sibling contracts already carried `"?\s+` for exactly this reason; nothing checked.
  //
  // compliance.mjs tests these patterns against transcript Bash commands, so an unmatchable one
  // is indistinguishable from a step the orchestrator never performed — the failure mode this
  // whole contract mechanism exists to detect.
  const file = join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md");
  const { contracts } = parseContracts(file);
  const text = readFileSync(file, "utf8");
  // Every fenced block except the contract declarations themselves — most shell in this document
  // is in untagged fences nested inside numbered lists, so filtering on ```bash finds two of them.
  const commands = [...text.matchAll(/^[ \t]*```(\w*)[^\n]*\n([\s\S]*?)^[ \t]*```/gm)]
    .filter((m) => m[1] !== "sdlc-contract")
    .map((m) => m[2]);
  assert.ok(commands.length > 20, `expected many fenced blocks, found ${commands.length} — the extraction is wrong, not the doc`);

  const bashContracts = contracts.filter((c) => c.requires === "bash_match");
  assert.ok(bashContracts.length > 0);
  for (const c of bashContracts) {
    const re = new RegExp(c.pattern);
    assert.ok(commands.some((cmd) => re.test(cmd)),
      `contract '${c.id}' pattern /${c.pattern}/ matches no shell block in SKILL.md. A pattern that ` +
      "cannot match reports 0% compliance forever, and reads as a step the orchestrator skipped");
  }
});

test("accepts a dispatch-scoped agent_prompt contract", () => {
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-dispatch.md"));
  const ok = contracts.find((c) => c.id === "3b-1a-expertise-block");
  assert.ok(ok, `expected the well-formed contract to parse; errors: ${errors.join("; ")}`);
  assert.equal(ok.requires, "agent_prompt");
  assert.equal(ok.cardinality, "every-dispatch");
  assert.equal(ok.dispatch_scope, "expertise_block_agents");
});

test("every-dispatch without a dispatch_scope is an error, not a silent default", () => {
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-dispatch.md"));
  assert.equal(contracts.some((c) => c.id === "scope-missing"), false);
  assert.ok(errors.some((e) => /scope-missing/.test(e) && /dispatch_scope/.test(e)), errors.join("; "));
});

test("a dispatch_scope that is not a telemetry path is rejected", () => {
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-dispatch.md"));
  assert.equal(contracts.some((c) => c.id === "scope-malformed"), false);
  assert.ok(errors.some((e) => /scope-malformed/.test(e)), errors.join("; "));
});

test("an uncompilable agent_prompt pattern is caught, as it is for bash_match", () => {
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-dispatch.md"));
  assert.equal(contracts.some((c) => c.id === "pattern-broken"), false);
  assert.ok(errors.some((e) => /pattern-broken/.test(e) && /uncompilable/.test(e)), errors.join("; "));
});

test("every-dispatch is rejected on a requires it cannot evaluate", () => {
  // Review finding 2 on #146: `scopedDispatches` compiles the pattern and tests it against the
  // dispatch prompt whatever `requires` says, while validation compiled it only for bash_match
  // and agent_prompt. `requires: agent_dispatch` + an uncompilable pattern therefore parsed
  // cleanly and threw out of `new RegExp` at audit time — breaking auditRun's "never throws"
  // contract and aborting the whole corpus run.
  const { contracts, errors } = parseContracts(join(FIX, "skill-contracts-dispatch-bad.md"));
  assert.equal(contracts.some((c) => c.id === "wrong-requires"), false);
  assert.ok(errors.some((e) => /wrong-requires/.test(e) && /agent_prompt/.test(e)), errors.join("; "));
});

test("the orchestrator drives the docs-repo land CLI at each stage it owns (ADR-0044)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  for (const re of [
    /land\/cli\.mjs"?\s+setup --adopt "\{CONTEXT\.docs_repo\.worktree\}"/,
    /land\/cli\.mjs"?\s+mark <branch> in-progress --run/,
    /mark <branch> docs-committed/,
    /mark <branch> pr-open --pr/,
    /mark <branch> awaiting-decision/,
    /land\/cli\.mjs"?\s+status <branch> --handoff/,
    /land\/cli\.mjs"?\s+land <branch>/,
  ]) assert.match(text, re);
  assert.match(text, /\| `docs_repo` \| `CONTEXT\.docs_repo`/);
});

test("document-writer regenerates an existing PR and comments per run in docs-repo mode (ADR-0044 D24)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  assert.match(text, /gh pr edit/);
  assert.match(text, /gh pr comment/);
  assert.match(text, /DOCS_COMMIT: <sha\|none>/);
});

test("Step 6b shows the handoff on every managed run and asks to land only at awaiting-decision (R68)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const s6b = text.slice(text.indexOf("### Step 6b"), text.indexOf("## Base prompts per phase"));
  assert.match(s6b, /whenever `CONTEXT\.docs_repo\.managed`/);
  assert.match(s6b, /git worktree list --porcelain/);
  assert.match(s6b, /\(cd "<main root>" && node "\$\{CLAUDE_PLUGIN_ROOT\}\/tools\/land\/cli\.mjs" land <branch> \[--docs-only\] --json\); \(cd "<main root>" && node "\$\{CLAUDE_PLUGIN_ROOT\}\/tools\/land\/cli\.mjs" status <branch> --handoff\)/);
});

test("the final-wave fixes are in the orchestrator prose (R69)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const s6b = text.slice(text.indexOf("### Step 6b"), text.indexOf("## Base prompts per phase"));
  assert.doesNotMatch(text, /set\s+`CONTEXT\.worktree_guard`\s+to\s+`null`/, "I2: no post-adopt guard nulling");
  assert.doesNotMatch(text, /`plan\.worktree_guard` is `null` in a managed/, "I2: the guard is never null");
  assert.doesNotMatch(text, /⛔ docs_repo: runs happen in a task worktree/, "M2: the start HALTs live in the resolver");
  assert.doesNotMatch(s6b, /cd "\$\(git worktree list/, "M5: no cd-and-chain");
  assert.match(s6b, /worktree is gone/, "M5: say the cwd is gone after cleanup");
  assert.match(s6b, /\*\*Later\*\* first/, "M6: Later first when checks failed");
  assert.match(text, /only when `CONTEXT\.docs_repo` is set; otherwise continue to item 3/, "M7");
  assert.match(text, /rmdir "\{CONTEXT\.docs_repo\.worktree\}\/docs\/plans\/\{task_slug\}"/, "M1: drop the clock-only run dir");
  const docsMarks = text.slice(text.indexOf("**After the documentation phase returns, in docs repo mode**"));
  assert.match(docsMarks.slice(0, 400), /3d-3/, "I1: docs marks run after the 3d-3 checkpoint");
});

test("document-writer's docs-repo flow survives re-runs and rejected pushes (R69)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  assert.match(text, /git -C "<worktree>\/<path>" log --grep='\^docs: <slug>\$' --format=%H -1 HEAD --not <remote>\/<main_branch>/, "N1");
  assert.doesNotMatch(text, /log -F --grep/, "N1: no fixed-string grep");
  assert.match(text, /Run <slug>/, "I1: per-run comment heading");
  assert.match(text, /--body-file "<worktree>\/docs\/plans\//, "M4: absolute body file");
  assert.match(text, /\(cd "<worktree>" && gh pr view <docs_repo_branch> --json state,url,headRefOid\)/, "M4: gh runs with repo context");
  assert.match(text, /push is rejected/, "N2");
});

test("document-writer pushes the code branch and edits only an OPEN PR in docs-repo mode (R68)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  assert.match(text, /--json state,url/);
  assert.match(text, /git -C "<worktree>" add -A -- \. ':\(exclude\)<path>'/);
  assert.match(text, /git -C "<worktree>" push/);
});

test("the R70 review fixes are in the orchestrator and document-writer prose", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const dw = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  const s2c = text.slice(text.indexOf("2c. **Docs repo mode**"), text.indexOf("3. Do NOT recreate `_brief.md`"));
  assert.match(text, /set `CONTEXT\.docs_repo\.stage = "setup"`/, "I1: a successful adopt sets the stage");
  assert.match(s2c, /`null`, `setup`, `in-progress` or `failed`/, "I1: 2c marks a freshly adopted or local-failed branch");
  assert.match(text, /echo "clock: started"/, "M3: the docs-mode clock says whether this run started it");
  assert.match(text, /only when item 1 printed `clock: started`/, "M3: never remove an earlier run's clock");
  const marks = text.slice(text.indexOf("**After the documentation phase returns, in docs repo mode**"), text.indexOf("## Hard rules for the orchestrator"));
  assert.match(marks, /`PUSH_REJECTED: <reason>`[^]*no `awaiting-decision` mark/, "M1");
  assert.match(marks, /PR_STATE: MERGED/, "M2: a merged PR is recorded, not reopened");
  const s6b = text.slice(text.indexOf("### Step 6b"), text.indexOf("## Base prompts per phase"));
  assert.match(s6b, /rejected code push/, "M1: 6b skips the auto-mark and prints the reason");
  assert.match(s6b, /--docs-only/, "M2: Land now follows the handoff's next step");
  assert.match(dw, /`MERGED`[^]*PR_STATE: MERGED/, "M2: document-writer never opens a second PR for a merged branch");
});

test("the R71 review fixes are in the orchestrator and document-writer prose", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const dw = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  const s2b = text.slice(text.indexOf("2b. **Docs repo mode**"), text.indexOf("3. Create `docs/plans/{task_slug}/_brief.md`"));
  const s2c = text.slice(text.indexOf("2c. **Docs repo mode**"), text.indexOf("3. Do NOT recreate `_brief.md`"));
  const s6b = text.slice(text.indexOf("### Step 6b"), text.indexOf("## Base prompts per phase"));
  const marks = text.slice(text.indexOf("**After the documentation phase returns, in docs repo mode**"), text.indexOf("## Hard rules for the orchestrator"));
  assert.match(s2b, /print every `warnings` entry of `setup --adopt` verbatim/, "I1: adopt warnings are shown");
  assert.match(s2c, /adopt exactly as in the\s+fresh-run item 2b/, "I1: 2c adopts (and prints warnings) like 2b");
  assert.match(dw, /merge-base --is-ancestor HEAD <remote>\/<base>/, "I2: a merged PR is reused only when HEAD is contained");
  assert.match(dw, /open a new PR/, "I2: new commits after a merge get a new PR");
  assert.match(s6b, /adopted worktree left in place/, "M1");
  assert.match(s6b, /`Open run\(s\)`/, "M2: no land question with open runs");
  assert.match(dw, /PUSH_REJECTED: <reason>/, "M3: a distinct rejected-push line");
  assert.match(marks, /`PUSH_REJECTED: <reason>` line/, "M3: the orchestrator keys on it");
  assert.match(marks, /`PR_URL: null`/, "M3: a null URL is never passed as --pr");
  assert.doesNotMatch(text, /A docs phase re-run on `--resume` marks again/, "M5: no overclaim");
  assert.match(s6b, /05-pr\.md/, "M5: the awaiting-decision path recovers the PR URL");
  assert.match(dw, /"<worktree>\/docs\/plans\/<run>\/"/, "M8: absolute run paths");
  assert.match(dw, /Write this run's summary to "<worktree>\/docs\/plans\/\{task_slug\}\/05-comment\.md"/, "M8: the comment file is written first");
});

test("the R72 fixes: no duplicate PR after a squash merge, a safe PR URL recovery", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const dw = readFileSync(join(REPO, "plugins/sdlc/agents/document-writer.md"), "utf8");
  const s6b = text.slice(text.indexOf("### Step 6b"), text.indexOf("## Base prompts per phase"));
  assert.match(dw, /--json state,url,headRefOid/, "N1: the merged PR's head is read");
  assert.match(dw, /rev-list --count <headRefOid>\.\.HEAD/, "N1: new commits are counted from the merged head");
  assert.match(dw, /merge-base --is-ancestor HEAD <remote>\/<base>/, "N1: the ancestor check stays as a fast path");
  assert.match(s6b, /has a `PR_URL:` line/, "N3: only a PR_URL line");
  assert.match(s6b, /gh repo view --json nameWithOwner/, "N3: or a URL of this repository");
  assert.doesNotMatch(s6b, /holds a PR URL\s+\(`https:\/\/…\/pull\/N`\)/, "N3: never any /pull/N in the body");
});

test("loops are judged by counters through run/cli.mjs, never by verdict prose (ADR-0045 PR-2)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const loop = text.slice(text.indexOf("**3-loop."), text.indexOf("**3-resume-skip"));
  assert.match(loop, /run\/cli\.mjs"?\s+loop \{task_slug\} --phase \{phase\} --summary/, "3-judge runs the command");
  assert.match(loop, /run\/cli\.mjs"?\s+delta \{task_slug\} --phase \{loop_phase\} --report/, "3-delta runs the command");
  assert.match(loop, /--answer continue\|abort/, "3-escalate records the ask answer");
  for (const d of ["advance", "return", "repeat", "ask", "cap", "stall", "unread"]) assert.match(loop, new RegExp(`\`${d}\``), `decision ${d} is handled`);
  for (const a of ["fix", "update-ac", "accept"]) assert.match(loop, new RegExp(`--answer ${a}`), `3-qa-ask records ${a}`);
  assert.match(loop, /`wont_fix:` block/, "WONT_FIX lines reach the reviewer");
  assert.doesNotMatch(text, /keys off "findings present\?"/, "no prose verdict");
  assert.doesNotMatch(text, /PAUSE for user direction \(do not silently continue\)/, "the old max_rounds pause is gone");
  assert.match(text, /policy_values: \{review, test, security, qa, global\} copied verbatim from plan\.policy/, "3-checkpoint-init stores the thresholds");
  const gate = text.slice(text.indexOf("**3-gate."), text.indexOf("**3-loop."));
  assert.match(gate, /Under `plan\.policy\.security\.mode: loop`/, "security loop amends the gate");
  assert.match(gate, /re-dispatch\s+`security` \*\*alone\*\*/, "a parallel group is not re-run");
});

test("agents report counts; the orchestrator owns thresholds and round limits (ADR-0045 PR-2)", () => {
  const read = (a) => readFileSync(join(REPO, `plugins/sdlc/agents/${a}.md`), "utf8");
  const reviewer = read("reviewer");
  assert.doesNotMatch(reviewer, /Loop cap|exceeded 3 rounds/, "no reviewer-owned cap");
  assert.doesNotMatch(reviewer, /approved` requires|Blocks approval|REVIEW_STATUS/, "no reviewer-owned approval rule");
  assert.match(reviewer, /FINDINGS: critical=N important=N suggestion=N withdrawn=N/);
  assert.match(reviewer, /## Withdrawn/);
  for (const sev of ["**Critical**", "**Important**", "**Suggestion**"]) assert.ok(reviewer.includes(sev), `severity ${sev} kept`);
  assert.match(read("developer"), /WONT_FIX: <finding> — <reason>/);
  for (const a of ["tester", "qa-engineer"]) {
    const t = read(a);
    assert.match(t, /at most 3 attempts to fix a failing test's own code/, `${a} keeps only the hygiene cap`);
    assert.doesNotMatch(t, /next pipeline run/, `${a} does not decide what happens next`);
    assert.match(t, /AC: total=N covered=N waived=N uncovered=N/, `${a} returns the AC count line`);
  }
});

test("WONT_FIX is offered only where something consumes it: review-loop rounds (#288 review)", () => {
  const dev = readFileSync(join(REPO, "plugins/sdlc/agents/developer.md"), "utf8");
  assert.match(dev, /`WONT_FIX` only in a review-loop round/, "developer.md scopes WONT_FIX to review rounds");
  assert.match(dev, /test, qa or security round[^]*under `BLOCKERS`/, "elsewhere a disagreement is a blocker");
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  assert.match(text, /--max-rounds \{loop\.max_rounds\}/, "a custom loop phase passes its own limit");
  assert.match(text, /`repeat`[^]{0,240}first\s+unread round/, "an unread round is redone once");
  assert.match(text, /--answer update-ac\|accept\|continue\|abort/, "a stalled qa ask keeps the AC choices");
});

test("second-review fixes are in the orchestrator prose (#288)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const loop = text.slice(text.indexOf("**3-gate."), text.indexOf("**3-resume-skip"));
  assert.match(loop, /run\/cli\.mjs"?\s+delta \{task_slug\} --phase \{review_phase\} --from \{phase\}/, "review re-entry opens a pass on the delta");
  assert.match(loop, /--phase \{review_phase\} --pass \{pass\}/, "the pass is judged under its own label");
  assert.match(loop, /no re-entry ever starts and the run is unchanged/, "standard is untouched");
  assert.match(loop, /\*\*aspect-aware\*\* phase[^]{0,200}judged ONCE, after its whole fan-out/, "aspects are judged once, summed");
  assert.match(loop, /\{reason\} — continuing \(on_cap: continue\)/, "3-escalate prints the reason, not a bare count");
  assert.doesNotMatch(loop, /continuing with \{blocking\} blocking/);
  assert.match(loop, /`after` is exactly `\[security\]` loops/, "one gate rule, shared with the resolver");
});

test("third-review fixes are in the orchestrator prose (#288)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  assert.match(text, /run_id: plan\.run_id/, "3-checkpoint-init copies the machine-minted run id");
  assert.match(text, /A resumed\s+run never rewrites `_run\.json`/, "resume behaviour is stated");
  assert.match(text, /\| `run_id`[^|\n]*\| `CONTEXT\.run_id`/, "the plan key is mapped");
  const qaAsk = text.slice(text.indexOf("**3-qa-ask."), text.indexOf("**3-delta."));
  assert.match(qaAsk, /--from qa/, "a QA fix goes through the review re-entry");
  assert.match(text, /--aspects \{N\}/, "aspect-aware rounds pass their expected line count");
  assert.match(text, /share the review budget/, "re-entry passes share one budget");
  const remediation = text.slice(text.indexOf("### remediation"), text.indexOf("### documentation"));
  assert.doesNotMatch(remediation, /bypasses the review\s+loop/, "the remediation prompt holds under security.mode: loop");
});

test("every review re-entry loop call carries the loop phase's kind and limit (#288 fourth review)", () => {
  const text = readFileSync(join(REPO, "plugins/sdlc/skills/pipeline-orchestrator/SKILL.md"), "utf8");
  const reentry = text.slice(text.indexOf("**Review re-entry"), text.indexOf("Decisions:", text.indexOf("**Review re-entry")));
  assert.match(reentry, /--phase \{review_phase\} --pass \{pass\} \{review_flags\}/, "the judge call");
  assert.match(reentry, /`\{review_flags\}` is `--kind review --max-rounds \{loop\.max_rounds\}`/, "defined once");
  const escalate = text.slice(text.indexOf("**3-escalate."), text.indexOf("**3-qa-ask."));
  assert.match(escalate, /--pass \{pass\} \{review_flags\}/, "the answer inside a pass carries them too");
});

test("the journal entry names a non-standard policy and leaves a standard run's line unchanged (ADR-0045 PR-3)", () => {
  const recorder = readFileSync(join(REPO, "plugins", "sdlc", "agents", "session-recorder.md"), "utf8");
  assert.match(recorder, /`policy` \(the orchestration policy, ADR-0045; absent means `standard`\)/);
  assert.match(recorder, /When `policy` is present\s+and is not `standard`, append ` · policy \{policy\}` to the\s+metrics line/);
  assert.match(recorder, /local journal only; in docs_repo mode `run\.md` carries it/);
  assert.match(recorder, /the archive reads it from `_telemetry\.json`\s+into `run\.md`'s `policy` key \(`null` for a `standard` run\)/);
  assert.match(recorder, /`⏱ 9m 41s · \$6\.09 · 7 phases · policy goal`/);
  assert.match(recorder, /A `standard` run, or one\s+whose telemetry has no `policy`, adds nothing/);
});
