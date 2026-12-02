// Orchestration policies (ADR-0045): the shipped validator, discovery, precedence and the merge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv/dist/2020.js";
import {
  discoverPolicies, validatePolicy, resolvePolicyName, readRunPolicy, locatePolicy, checkPolicyName, checkRequiredPhases,
  mergePolicy, applyPolicyToPhases, renderPolicyPrint, BUILTIN_DEFAULTS, DEFAULT_POLICY,
} from "../../../plugins/sdlc/tools/resolve/policy.mjs";
import { parseYaml } from "../../../plugins/sdlc/tools/resolve/yaml.mjs";
import { iterFiles } from "../../../plugins/sdlc/tools/resolve/fsglob.mjs";

const REPO = new URL("../../../", import.meta.url).pathname;
const schema = JSON.parse(readFileSync(join(REPO, "schemas", "policy.schema.json"), "utf8"));
const ajvValidate = new Ajv({ allErrors: true, strict: false }).compile(schema);

const ANDROID_FEATURE = [
  { name: "business_analysis" },
  { name: "development", heal: { max_attempts: 2 } },
  { name: "review", loop: { return_to: "development", max_rounds: 3 } },
  { parallel: ["security", "test"] },
  { name: "remediation", gate: { after: ["security"], min_severity: "high" }, heal: { max_attempts: 2 } },
  { name: "qa", heal: { max_attempts: 2 } },
  { name: "documentation" },
];
const DEFAULT_RECIPE = [
  { name: "business_analysis" },
  { name: "development" },
  { name: "qa" },
  { name: "security" },
  { name: "remediation", gate: { after: ["security"], min_severity: "high" } },
  { name: "documentation" },
];
const GOAL = {
  name: "goal",
  requires_phases: ["review", "test"],
  review: { max_rounds: 5, min_severity: "low" },
  test: { max_rounds: 3, require: { failing: 0, uncovered: 0, skipped: 0 }, allow_waived: true },
  security: { mode: "loop", max_rounds: 3, min_severity: "low" },
  qa: { on_findings: "ask" },
  global: { on_cap: "ask", stall_detection: true, cost_cap_multiplier: 2 },
};

// ---------------------------------------------------------------- differential gate

const shipped = [...iterFiles(join(REPO, "plugins"), "**/policies/*.yaml")].filter((f) => !f.includes("/test-fixtures/"));

test("the core ships the standard policy", () => {
  assert.ok(shipped.some((f) => f.endsWith("/plugins/sdlc/policies/standard.yaml")));
});

for (const file of shipped) {
  test(`validator parity: ${file.replace(REPO, "")}`, () => {
    const doc = parseYaml(readFileSync(file, "utf8"));
    const mine = validatePolicy(doc);
    assert.equal(mine.length === 0, ajvValidate(doc), `shipped validator says ${mine.join("; ") || "valid"}`);
  });
}

test("the core ships goal with exactly the values ADR-0045 decided", () => {
  const file = join(REPO, "plugins", "sdlc", "policies", "goal.yaml");
  const { description, ...doc } = parseYaml(readFileSync(file, "utf8"));
  assert.equal(typeof description, "string");
  assert.deepEqual(doc, GOAL);
  assert.deepEqual(validatePolicy(doc), []);
});

test("validator parity: a fully specified policy is valid to both", () => {
  assert.deepEqual(validatePolicy(GOAL), []);
  assert.equal(ajvValidate(GOAL), true);
});

const MALFORMED = {
  "missing name": { review: { max_rounds: 2 } },
  "bad name casing": { name: "Goal" },
  "unknown top-level key": { name: "x-y", strict: true },
  "requires_phases not an array": { name: "x-y", requires_phases: "review" },
  "requires_phases repeats": { name: "x-y", requires_phases: ["review", "review"] },
  "requires_phases empty string": { name: "x-y", requires_phases: [""] },
  "review unknown knob": { name: "x-y", review: { rounds: 2 } },
  "review rounds out of range": { name: "x-y", review: { max_rounds: 11 } },
  "review bad severity": { name: "x-y", review: { min_severity: "suggestion" } },
  "test require unknown counter": { name: "x-y", test: { require: { flaky: 0 } } },
  "test require negative": { name: "x-y", test: { require: { failing: -1 } } },
  "test allow_waived not boolean": { name: "x-y", test: { allow_waived: "yes" } },
  "security bad mode": { name: "x-y", security: { mode: "repeat" } },
  "security loop with one round": { name: "x-y", security: { mode: "loop", max_rounds: 1 } },
  "qa bad on_findings": { name: "x-y", qa: { on_findings: "ignore" } },
  "global bad on_cap": { name: "x-y", global: { on_cap: "retry" } },
  "global zero multiplier": { name: "x-y", global: { cost_cap_multiplier: 0 } },
  "global huge multiplier": { name: "x-y", global: { cost_cap_multiplier: 11 } },
  "section not a mapping": { name: "x-y", qa: "ask" },
};

for (const [label, doc] of Object.entries(MALFORMED)) {
  test(`validator parity (malformed): ${label}`, () => {
    assert.ok(validatePolicy(doc).length > 0, "the shipped validator must reject it");
    assert.equal(ajvValidate(doc), false, "and ajv must agree it is invalid");
  });
}

// ---------------------------------------------------------------- name + file

test("name precedence: --policy beats active_policy beats standard", () => {
  assert.deepEqual(resolvePolicyName({ args: "add x --policy=goal", activePolicy: "lenient" }), { name: "goal", tier: "--policy" });
  assert.deepEqual(resolvePolicyName({ args: "add x", activePolicy: "lenient" }), { name: "lenient", tier: "active_policy" });
  assert.deepEqual(resolvePolicyName({ args: "add x" }), { name: DEFAULT_POLICY, tier: "default" });
});

test("a --policy with no value halts instead of silently running standard", () => {
  assert.match(resolvePolicyName({ args: "add x --policy goal" }).halt, /--policy=NAME/);
  assert.match(resolvePolicyName({ args: "add x --policy" }).halt, /--policy=NAME/);
  assert.match(resolvePolicyName({ args: "add x --policy=" }).halt, /empty policy name/);
});

test("a word that merely contains --policy is not the flag", () => {
  assert.equal(resolvePolicyName({ args: "document the x--policy=foo idea" }).name, DEFAULT_POLICY);
});

function scratch() { return mkdtempSync(join(tmpdir(), "sdlc-policy-")); }
function policyFile(dir, name, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.yaml`), body);
}

test("discovery: project policies first, then enabled plugins; disabled plugins are skipped", () => {
  const dir = scratch();
  try {
    policyFile(join(dir, "proj", ".sdlc", "sdlc-policies"), "goal", "name: goal\n");
    policyFile(join(dir, "a", "policies"), "goal", "name: goal\n");
    policyFile(join(dir, "b", "policies"), "lenient", "name: lenient\n");
    const installs = new Map([["a@m", { installPath: join(dir, "a") }], ["b@m", { installPath: join(dir, "b") }]]);
    const found = discoverPolicies({ projectRoot: join(dir, "proj"), installs, enabled: { "b@m": false } });
    assert.deepEqual(found.map((p) => `${p.origin}:${p.name}`), ["project:goal", "plugin:goal"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a project policy shadows a plugin one of the same name", () => {
  const policies = [
    { name: "goal", origin: "plugin", file: "/p/goal.yaml", doc: { name: "goal" } },
    { name: "goal", origin: "project", file: "/proj/goal.yaml", doc: { name: "goal" } },
  ];
  const r = locatePolicy("goal", policies);
  assert.equal(r.policy.origin, "project");
  assert.deepEqual(r.shadowed, ["/p/goal.yaml"]);
});

test("two plugins shipping one name halt as ambiguous", () => {
  const r = locatePolicy("goal", [
    { name: "goal", origin: "plugin", file: "/a/goal.yaml" },
    { name: "goal", origin: "plugin", file: "/b/goal.yaml" },
  ]);
  assert.equal(r.policy, null);
  assert.match(r.halt, /ambiguous/);
});

test("an unknown policy halts with the available names", () => {
  const r = locatePolicy("strict", [{ name: "standard", origin: "plugin", file: "/s.yaml" }, { name: "goal", origin: "project", file: "/g.yaml" }]);
  assert.equal(r.policy, null);
  assert.match(r.halt, /Policy 'strict' not found/);
  assert.match(r.halt, /goal \(project\), standard/);
});

test("standard resolves even where no policies/ directory exists", () => {
  const r = locatePolicy(DEFAULT_POLICY, []);
  assert.equal(r.policy.origin, "builtin");
  assert.deepEqual(r.policy.doc, { name: DEFAULT_POLICY });
});

// ---------------------------------------------------------------- requires_phases

test("requires_phases passes when the resolved recipe runs every phase, parallel members included", () => {
  assert.equal(checkRequiredPhases({ policyName: "goal", required: ["review", "test"], phases: ANDROID_FEATURE, workflowName: "android-feature" }), null);
});

test("requires_phases refuses a recipe without them and names the recipes that qualify", () => {
  const recipes = [
    { name: "android-feature", doc: { phases: ["business_analysis", { name: "review", loop: {} }, { parallel: ["security", "test"] }] } },
    { name: "default", doc: { phases: ["development", "qa"] } },
  ];
  const halt = checkRequiredPhases({ policyName: "goal", required: ["review", "test"], phases: DEFAULT_RECIPE, workflowName: "default", recipes });
  assert.match(halt, /Policy 'goal' requires phase\(s\) review, test, which workflow 'default' does not run/);
  assert.match(halt, /Workflows that run them: android-feature$/m);
});

// ---------------------------------------------------------------- merge

test("standard merges to the recipe's values, then the built-in defaults", () => {
  const { values, sources } = mergePolicy({ doc: { name: "standard" }, phases: ANDROID_FEATURE });
  assert.equal(values.review.max_rounds, 3);
  assert.equal(sources["review.max_rounds"], "recipe");
  assert.equal(values.security.min_severity, "high");
  assert.equal(sources["security.min_severity"], "recipe");
  assert.equal(values.review.min_severity, "high");
  assert.equal(sources["review.min_severity"], "default");
  assert.equal(values.test.require, null, "no policy means the test phase is not gated");
  assert.equal(values.qa.on_findings, "record");
  assert.equal(values.global.cost_cap_multiplier, 1);
  assert.ok(!Object.values(sources).includes("policy"));
});

test("a recipe's own tuning survives under standard", () => {
  const debug = [{ name: "development" }, { name: "review", loop: { return_to: "development", max_rounds: 2 } }];
  assert.equal(mergePolicy({ doc: { name: "standard" }, phases: debug }).values.review.max_rounds, 2);
});

test("no recipe value means the built-in default", () => {
  const { values, sources } = mergePolicy({ doc: { name: "standard" }, phases: [{ name: "development" }] });
  assert.deepEqual(values.review, BUILTIN_DEFAULTS.review);
  assert.equal(sources["review.max_rounds"], "default");
});

test("a policy value beats the recipe's", () => {
  const { values, sources } = mergePolicy({ doc: GOAL, phases: ANDROID_FEATURE });
  assert.equal(values.review.max_rounds, 5);
  assert.equal(values.review.min_severity, "low");
  assert.equal(values.security.min_severity, "low");
  assert.deepEqual(values.test.require, { failing: 0, uncovered: 0, skipped: 0 });
  assert.equal(values.global.cost_cap_multiplier, 2);
  for (const k of ["review.max_rounds", "security.min_severity", "test.require", "qa.on_findings"]) assert.equal(sources[k], "policy");
});

test("merged values never alias the policy document", () => {
  const { values } = mergePolicy({ doc: GOAL, phases: ANDROID_FEATURE });
  values.test.require.failing = 9;
  assert.equal(GOAL.test.require.failing, 0);
});

// ---------------------------------------------------------------- applied to phases

test("overrides land in the recipe fields the orchestrator reads, without mutating the input", () => {
  const { values } = mergePolicy({ doc: GOAL, phases: ANDROID_FEATURE });
  const { phases, warnings } = applyPolicyToPhases(ANDROID_FEATURE, { doc: GOAL, values });
  assert.deepEqual(warnings, []);
  assert.equal(phases.find((p) => p.name === "review").loop.max_rounds, 5);
  assert.equal(phases.find((p) => p.name === "remediation").gate.min_severity, "low");
  assert.equal(ANDROID_FEATURE.find((p) => p.name === "review").loop.max_rounds, 3, "the recipe object is untouched");
});

test("standard leaves the phases exactly as the recipe resolved them", () => {
  const { values } = mergePolicy({ doc: { name: "standard" }, phases: ANDROID_FEATURE });
  assert.deepEqual(applyPolicyToPhases(ANDROID_FEATURE, { doc: { name: "standard" }, values }).phases, ANDROID_FEATURE);
});

test("a knob aimed at a phase this run lacks is warned about, not applied", () => {
  const doc = { name: "lenient", review: { max_rounds: 1 }, qa: { on_findings: "ask" } };
  const phases = [{ name: "development" }, { name: "documentation" }];
  const { values } = mergePolicy({ doc, phases });
  const { warnings } = applyPolicyToPhases(phases, { doc, values });
  assert.ok(warnings.some((w) => /sets review\.\* but this workflow runs no 'review' phase/.test(w)));
  assert.ok(warnings.some((w) => /sets qa\.\* but this workflow runs no 'qa' phase/.test(w)));
});

test("review.max_rounds on a review phase with no loop is ignored and said so", () => {
  const doc = { name: "x-y", review: { max_rounds: 4 } };
  const phases = [{ name: "development" }, { name: "review" }];
  const { values } = mergePolicy({ doc, phases });
  const r = applyPolicyToPhases(phases, { doc, values });
  assert.equal(r.phases[1].loop, undefined);
  assert.ok(r.warnings.some((w) => /no loop/.test(w)));
});

// ---------------------------------------------------------------- print

test("standard prints nothing; any other policy prints one summary line", () => {
  const std = mergePolicy({ doc: { name: "standard" }, phases: ANDROID_FEATURE });
  assert.equal(renderPolicyPrint({ name: "standard", origin: "plugin", ...std.values, sources: std.sources }), null);

  const goal = mergePolicy({ doc: GOAL, phases: ANDROID_FEATURE });
  const line = renderPolicyPrint({ name: "goal", origin: "project", ...goal.values, sources: goal.sources });
  assert.match(line, /^ {3}policy: goal \(project\) — review ≤5× blocks ≥low/);
  assert.match(line, /test ≤3× \(failing≤0, uncovered≤0, skipped≤0\)/);
  assert.match(line, /security loop ≤3× ≥low · qa ask · on cap ask · stall detection · cap ×2/);
});

// ---------------------------------------------------------------- review fixes

test("a quoted --policy value resolves without its quotes", () => {
  assert.equal(resolvePolicyName({ args: 'add x --policy="goal"' }).name, "goal");
  assert.equal(resolvePolicyName({ args: "add x --policy='goal'" }).name, "goal");
  assert.match(resolvePolicyName({ args: 'add x --policy=""' }).halt, /empty policy name/);
});

test("a resumed run keeps its policy ahead of active_policy, and a different --policy halts", () => {
  assert.deepEqual(resolvePolicyName({ args: "--resume=x", activePolicy: "lenient", savedPolicy: "goal" }), { name: "goal", tier: "resume" });
  assert.deepEqual(resolvePolicyName({ args: "--resume=x --policy=goal", savedPolicy: "goal" }), { name: "goal", tier: "--policy" });
  assert.match(resolvePolicyName({ args: "--resume=x --policy=standard", savedPolicy: "goal" }).halt, /started with policy 'goal'/);
});

test("readRunPolicy reads _run.json.policy and tolerates its absence", () => {
  const dir = scratch();
  try {
    assert.equal(readRunPolicy(dir), null, "no _run.json");
    writeFileSync(join(dir, "_run.json"), JSON.stringify({ task_slug: "x", workflow: "w", resolved_phases: [] }));
    assert.equal(readRunPolicy(dir), null, "a run from before policies");
    writeFileSync(join(dir, "_run.json"), JSON.stringify({ task_slug: "x", workflow: "w", policy: "goal", resolved_phases: [] }));
    assert.equal(readRunPolicy(dir), "goal");
    writeFileSync(join(dir, "_run.json"), "{not json");
    assert.equal(readRunPolicy(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a policy file whose name differs from its file name is refused", () => {
  assert.match(checkPolicyName({ file: "/p/strict.yaml", name: "strict", doc: { name: "goal" } }), /declares name 'goal'.*'strict'/);
  assert.equal(checkPolicyName({ file: "/p/goal.yaml", name: "goal", doc: { name: "goal" } }), null);
  assert.equal(checkPolicyName(locatePolicy(DEFAULT_POLICY, []).policy), null, "the built-in standard has no file");
});

test("requires_phases names the skip that removed a phase instead of suggesting the same workflow", () => {
  const recipes = [{ name: "android-feature", doc: { phases: ["development", { name: "review" }, { parallel: ["security", "test"] }] } }];
  const phases = ANDROID_FEATURE.filter((p) => p.name !== "review");
  const halt = checkRequiredPhases({
    policyName: "goal", required: ["review", "test"], phases, workflowName: "android-feature", recipes,
    skipped: new Map([["review", "skip_phases"]]),
  });
  assert.match(halt, /which this run of workflow 'android-feature' does not include/);
  assert.match(halt, /Skipped this run: review \(skip_phases\)/);
  assert.doesNotMatch(halt, /Workflows that run them/);
});

test("requires_phases never offers the current workflow as the alternative", () => {
  const recipes = [{ name: "w", doc: { phases: ["development", { name: "review" }] } }, { name: "other", doc: { phases: ["review"] } }];
  const halt = checkRequiredPhases({ policyName: "g", required: ["review"], phases: [{ name: "development" }], workflowName: "w", recipes });
  assert.match(halt, /Workflows that run them: other$/m);
});

test("security.min_severity with no gate on security is warned about, not silently dropped", () => {
  const doc = { name: "x-y", security: { min_severity: "low" } };
  const phases = [{ name: "business_analysis" }, { name: "security" }];
  const { values } = mergePolicy({ doc, phases });
  const r = applyPolicyToPhases(phases, { doc, values });
  assert.ok(r.warnings.some((w) => /sets security\.min_severity but no phase in this workflow is gated on 'security'/.test(w)));
});

test("a knob aimed at a phase a skip removed says so", () => {
  const doc = { name: "x-y", security: { mode: "loop" } };
  const phases = [{ name: "development" }, { name: "qa" }];
  const { values } = mergePolicy({ doc, phases });
  const r = applyPolicyToPhases(phases, { doc, values, skipped: new Map([["security", "skip rule 'lightweight-no-db'"]]) });
  assert.deepEqual(r.warnings, ["WARN: policy 'x-y' sets security.* but the 'security' phase is skipped this run (skip rule 'lightweight-no-db') — ignored"]);
});

test("security.mode: loop needs a gate whose after is exactly [security], as 3-gate does", () => {
  const doc = { name: "x-y", security: { mode: "loop" } };
  const phases = [{ name: "development" }, { name: "review" }, { name: "security" },
    { name: "remediation", gate: { after: ["review", "security"], min_severity: "high" } }];
  const { values } = mergePolicy({ doc, phases });
  assert.ok(applyPolicyToPhases(phases, { doc, values }).warnings.some((w) => /security\.mode: loop/.test(w)));
});

test("security.mode: loop with one round is refused; gate mode does not care", () => {
  assert.ok(validatePolicy({ name: "x-y", security: { mode: "loop", max_rounds: 1 } }).some((e) => /max_rounds must be at least 2/.test(e)));
  assert.deepEqual(validatePolicy({ name: "x-y", security: { mode: "gate", max_rounds: 1 } }), []);
  assert.equal(ajvValidate({ name: "x-y", security: { mode: "gate", max_rounds: 1 } }), true);
});

test("security.mode: loop with no gate on security says there is nothing to loop through", () => {
  const doc = { name: "x-y", security: { mode: "loop" } };
  const phases = [{ name: "development" }, { name: "security" }, { name: "documentation" }];
  const { values } = mergePolicy({ doc, phases });
  const r = applyPolicyToPhases(phases, { doc, values });
  assert.deepEqual(r.warnings, ["WARN: policy 'x-y' sets security.mode: loop but no phase in this workflow is gated on 'security' alone (gate.after: [security]) — nothing to loop through, ignored"]);
  const gated = [...phases, { name: "remediation", gate: { after: ["security"], min_severity: "high" } }];
  assert.deepEqual(applyPolicyToPhases(gated, { doc, values }).warnings, []);
});

test("requires_phases with one phase skipped and another absent names both and the way out", () => {
  const recipes = [{ name: "w", doc: { phases: ["development", { name: "review" }] } }, { name: "full", doc: { phases: ["review", "test"] } }];
  const halt = checkRequiredPhases({
    policyName: "goal", required: ["review", "test"], phases: [{ name: "development" }], workflowName: "w", recipes,
    skipped: new Map([["review", "skip_phases"]]),
  });
  assert.match(halt, /Skipped this run: review \(skip_phases\)/);
  assert.match(halt, /Not in the workflow: test/);
  assert.match(halt, /Workflows that run them: full$/m);
  assert.match(halt, /Remove the skip and pass --workflow=NAME/);
});

test("a resumed run whose policy is gone halts with a resume-specific way out", () => {
  const r = locatePolicy("goal", [{ name: "standard", origin: "plugin", file: "/s.yaml" }], { resumed: true });
  assert.equal(r.policy, null);
  assert.match(r.halt, /This run started with policy 'goal' \(\.checkpoint\/_run\.json\)/);
  assert.match(r.halt, /Restore <project>\/\.sdlc\/sdlc-policies\/goal\.yaml/);
  assert.doesNotMatch(r.halt, /Omit --policy/);
});
