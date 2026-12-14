// Step 1 as code. Most of these assert the GRACEFUL half of the contract: a project's
// optional config file must never be able to stop a run, so every validation failure drops
// one entry and continues rather than aborting.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeProfiles, applyLocalOverrides, parseCostCaps, parseExtensionSkills,
  parseModelOverrides, renderOverridesPrint, renderModelPrint, renderStackPrint,
  mergeRoleExpertise, renderRoleExpertiseBlock, renderSkillsBlock,
  parseFrameworkOverrides, KNOWN_LOCAL_KEYS,
} from "../../../plugins/sdlc/tools/resolve/profile.mjs";

const vanilla = {
  stack: "vanilla",
  agents_per_phase: { business_analysis: "business-analyst", security: "security-analyst", documentation: "document-writer", development: "developer" },
};
const android = {
  stack: "android", workflow: "android-feature",
  agents_per_phase: { business_analysis: "android-ba", development: { android: "android-developer" }, security: "android-security" },
  convention_skills: ["android-foundation:android-architecture"],
  phase_injections: { development: "ANDROID DEV RULES" },
  post_pipeline_checks: ["./gradlew testDebugUnitTest"],
  heal_checks: ["./gradlew compileDebugKotlin"],
};
const retrofit = { stack: "retrofit", convention_skills: ["android-foundation:retrofit-conventions"], phase_injections: { development: "RETROFIT RULES" } };
const room = { stack: "room", convention_skills: ["android-foundation:room-conventions"], phase_injections: { development: "ROOM RULES" } };

function merged(extra = {}) {
  return mergeProfiles({ primary: android, active: { android }, additive: [room, retrofit], vanilla, ...extra });
}

test("aspect-agnostic phases come from the CORE, whatever the foundation declares (ADR-0021)", () => {
  const { profile } = merged();
  assert.equal(profile.agents_per_phase.business_analysis, "business-analyst",
    "the foundation's `android-ba` is ignored — the core manifest is the only roster");
  assert.equal(profile.agents_per_phase.documentation, "document-writer");
});

test("aspect-aware phases build a {aspect: agent} map around the core role", () => {
  const { profile } = merged();
  assert.deepEqual(profile.agents_per_phase.development, { android: "developer" },
    "the core's flat `development: developer` fans out over the active aspects");
});

test("neither a framework nor a foundation can win an agent slot", () => {
  const sneaky = { stack: "sneaky", agents_per_phase: { security: "sneaky-agent" } };
  const { profile } = mergeProfiles({ primary: android, active: { android }, additive: [sneaky], vanilla });
  assert.equal(profile.agents_per_phase.security, "security-analyst",
    "the framework is excluded from agent selection and the foundation's roster is ignored (ADR-0021)");
});

test("injections concatenate stack-first, then additive alphabetically by stack", () => {
  const { profile } = merged();
  assert.equal(profile.phase_prompts_injection.development, "ANDROID DEV RULES\n\nRETROFIT RULES\n\nROOM RULES",
    "retrofit before room — deterministic, not filesystem order");
});

test("convention skills union across stack and additive profiles", () => {
  const { profile } = merged();
  assert.deepEqual(profile.convention_skills.sort(), [
    "android-foundation:android-architecture", "android-foundation:retrofit-conventions", "android-foundation:room-conventions",
  ]);
});

test("a duplicated extra_phase name is an error, not a silent overwrite", () => {
  const a = { stack: "a", extra_phases: [{ name: "audit", after: "qa" }] };
  const b = { stack: "b", extra_phases: [{ name: "audit", after: "security" }] };
  const { profile, errors } = mergeProfiles({ primary: a, active: { x: a }, additive: [b], vanilla });
  assert.equal(profile.extra_phases.length, 1);
  assert.equal(errors[0].code, "extra_phase_conflict");
});

test("post_pipeline_checks REPLACE, extra_phase_prompts APPEND", () => {
  const { profile } = merged();
  const r = applyLocalOverrides(profile, {
    post_pipeline_checks: ["./gradlew :app:testDevelopmentDebugUnitTest"],
    extra_phase_prompts: { development: "Kermit is NOT a dependency here." },
  });
  assert.deepEqual(r.profile.post_pipeline_checks, ["./gradlew :app:testDevelopmentDebugUnitTest"]);
  assert.match(r.profile.phase_prompts_injection.development, /^ANDROID DEV RULES/, "plugin guidance survives");
  assert.match(r.profile.phase_prompts_injection.development, /Kermit is NOT a dependency here\.$/);
});

// Issue #238 / ADR-0039: a project that replaces the lists must still be able to call the
// foundation's variant-check script. Left raw, the token names the sdlc plugin in the
// orchestrator's Bash and the copied gate cannot open its script.
test("${CLAUDE_PLUGIN_ROOT} in a replaced check list binds to the primary foundation", () => {
  const { profile } = merged();
  const gate = 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/gradle-variant-check.sh" compile';
  const r = applyLocalOverrides(profile, { heal_checks: [gate], post_pipeline_checks: [gate, "./gradlew detekt"] },
    { pluginRoot: "/plugins/android-foundation" });
  assert.deepEqual(r.profile.heal_checks, ['sh "/plugins/android-foundation/scripts/gradle-variant-check.sh" compile']);
  assert.deepEqual(r.profile.post_pipeline_checks,
    ['sh "/plugins/android-foundation/scripts/gradle-variant-check.sh" compile', "./gradlew detekt"]);
  assert.deepEqual(r.warnings, []);
});

test("${CLAUDE_PLUGIN_ROOT} in a check override with no foundation stays raw and warns", () => {
  const { profile } = merged();
  const gate = 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/x.sh"';
  const r = applyLocalOverrides(profile, { heal_checks: [gate] });
  assert.deepEqual(r.profile.heal_checks, [gate]);
  assert.match(r.warnings.join("\n"), /heal_checks uses \$\{CLAUDE_PLUGIN_ROOT\} but no foundation is active/);
});

test("an empty array disables the plugin's checks entirely", () => {
  const { profile } = merged();
  const r = applyLocalOverrides(profile, { heal_checks: [] });
  assert.deepEqual(r.profile.heal_checks, [], "[] must mean 'off', not 'unset'");
  assert.equal(r.applied.heal_checks, "replaced (0 items)");
});

test("the plugin profile is not mutated by applying overrides", () => {
  const { profile } = merged();
  const before = JSON.stringify(profile);
  applyLocalOverrides(profile, { post_pipeline_checks: [], convention_skills_extra: ["acme:x"] });
  assert.equal(JSON.stringify(profile), before, "a fallback is only a fallback if it survives intact");
});

test("cost_caps: null survives, bad values are dropped with a warning, unknown names are fine", () => {
  const warnings = [];
  const caps = parseCostCaps({ "android-feature": 8, hotfix: null, "*": 5, bad: "eight", negative: -1 }, warnings);
  assert.equal(caps["android-feature"], 8);
  assert.equal(caps.hotfix, null, "explicit null is the only way to opt out of a shipped cap");
  assert.equal(caps["*"], 5);
  assert.ok(!("bad" in caps));
  assert.ok(!("negative" in caps));
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((w) => w.startsWith("WARN: cost_caps.")));
});

test("extension skills: dropped when unusable, downgraded when merely absent", () => {
  const warnings = [];
  const rows = parseExtensionSkills({
    skills: [
      { skill: "superpowers:test-driven-development", agents: ["android-developer"], policy: "mandatory" },
      { skill: "  ", agents: ["x"] },
      { skill: "acme:thing", agents: [] },
      { skill: "acme:other", agents: "all", policy: "nonsense" },
      { skill: "gone:missing", agents: ["x"], policy: "mandatory", when: "sometimes" },
    ],
  }, { availableSkills: new Set(["superpowers:test-driven-development", "acme:other"]) }, warnings);

  assert.equal(rows.length, 3, "the blank skill and the agent-less row are dropped");
  assert.equal(rows[0].policy, "mandatory");
  assert.equal(rows[1].agents, "all");
  assert.equal(rows[1].policy, "recommended", "an unknown policy falls back rather than aborting");
  const missing = rows[2];
  assert.equal(missing.policy, "recommended", "a missing skill must never block a project");
  assert.match(missing.when, /sometimes \(skill not installed — best-effort\)/);
});

test("an unavailable plugin downgrades its extension rows too", () => {
  const rows = parseExtensionSkills(
    { skills: [{ skill: "superpowers:x", agents: "all", policy: "mandatory" }] },
    { unavailablePlugins: { superpowers_unavailable: true } }, []);
  assert.equal(rows[0].policy, "recommended");
});

test("model overrides: one bad tier discards the whole file", () => {
  const ok = parseModelOverrides({ default: "sonnet", agents: { "business-analyst": "opus" } });
  assert.deepEqual(ok.overrides, { default: "sonnet", agents: { "business-analyst": "opus" } });
  assert.deepEqual(ok.warnings, []);

  const bad = parseModelOverrides({ default: "sonnet", agents: { "business-analyst": "gpt" } });
  assert.deepEqual(bad.overrides, {}, "a partly-applied tier map is harder to reason about than none");
  assert.match(bad.warnings[0], /unknown tier 'gpt'/);
});

test("the verbatim blocks are silent when nothing was overridden", () => {
  assert.equal(renderOverridesPrint({}), null);
  assert.equal(renderModelPrint({ agents: {} }), null);
  assert.match(renderOverridesPrint({ skip_phases: "security" }), /^🔧 Local overrides applied.*\n {3}skip_phases: security$/s);
  assert.match(renderModelPrint({ agents: { qa: "haiku" } }), /default: \(none\)\n {3}qa: haiku/);
});

test("only development and per-aspect declarations fan out; flat phases stay flat", () => {
  // Found on real project data, not in a fixture: making every non-agnostic phase an aspect
  // map turned `test: android-tester` into `{android: android-tester}`, which the dry-run row
  // then printed as `[object Object]`. Step 1a names the aspect-aware set exactly.
  const { profile } = merged();
  assert.deepEqual(profile.agents_per_phase.development, { android: "developer" }, "development always fans out");
  assert.equal(profile.agents_per_phase.security, "security-analyst");

  // The roster now lives in the core manifest, so that is where a per-aspect declaration lives too.
  const core = {
    stack: "vanilla",
    agents_per_phase: { development: "d", qa: { android: "qa-android", backend: "qa-backend" }, test: "t" },
  };
  const host = { stack: "multi" };
  const { profile: p2 } = mergeProfiles({ primary: host, active: { android: host }, additive: [], vanilla: core });
  assert.equal(p2.agents_per_phase.test, "t", "a flatly-declared phase stays a plain agent name");
  assert.equal(typeof p2.agents_per_phase.qa, "object", "a phase DECLARED per-aspect does fan out");
});

test("the stack banner degrades to em-dashes rather than fabricating aspects", () => {
  const out = renderStackPrint({ foundation: "x", priority: 0, source: "core/manifest.yaml", aspects: [], additive: [], forced: true });
  assert.match(out, /aspects: {2}—/);
  assert.match(out, /additive: —/);
  assert.match(out, /forced via --stack: yes/);
  assert.equal(renderStackPrint({ foundation: null }), null, "no winning foundation, no banner");
  assert.equal(renderStackPrint(null), null);
});

// ---- `frameworks:` and the unknown-key silence (issue #197) --------------------------------
//
// Two halves of one bug. `frameworks.enable/disable` was documented from v1.13.0 to v3.0.0 and
// read by nothing, and an unknown top-level key produced no diagnostic at all — so the config
// looked honoured. `disable` is restored (applied in resolveStack, where attachment is decided);
// `enable` is deliberately NOT: after ADR-0026 a framework is a row in a foundation's own
// manifest, so force-activating one whose dependency is absent injects guidance for a library
// the project does not use.

test("frameworks.disable is parsed; well-formed entries survive a malformed neighbour", () => {
  const r = parseFrameworkOverrides({ frameworks: { disable: ["ktor", "room"] } });
  assert.deepEqual(r.disable, ["ktor", "room"]);
  assert.deepEqual(r.warnings, []);
});

test("frameworks.enable is rejected with a warning naming what to do instead", () => {
  const r = parseFrameworkOverrides({ frameworks: { enable: ["ktor"], disable: ["room"] } });
  assert.deepEqual(r.disable, ["room"], "the supported half still applies");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^WARN: frameworks\.enable is not supported/);
  assert.match(r.warnings[0], /dependency/, "the warning has to say why, or it reads as a bug");
});

test("a malformed entry INSIDE disable is named, not dropped in silence", () => {
  // `frameworks: {enable: …, disable: …}` was documented as a mapping for seven releases, so
  // `- room: true` is the mistake a user actually makes. Dropping it quietly leaves Room's
  // guidance in every prompt with nothing said — the failure mode this whole change exists
  // to remove, reproduced one level down.
  const r = parseFrameworkOverrides({ frameworks: { disable: ["ktor", { room: true }, 7] } });
  assert.deepEqual(r.disable, ["ktor"], "the well-formed entries still apply");
  assert.equal(r.warnings.length, 2, "one line per entry, so the user can see WHICH one");
  assert.ok(r.warnings.every((w) => /^WARN: frameworks\.disable\[\d\] is not a stack id/.test(w)), JSON.stringify(r.warnings));
});

test("a malformed frameworks block warns and suppresses nothing", () => {
  for (const bad of [{ frameworks: ["ktor"] }, { frameworks: "ktor" }, { frameworks: { disable: "ktor" } }]) {
    const r = parseFrameworkOverrides(bad);
    assert.deepEqual(r.disable, [], `${JSON.stringify(bad)} must not suppress anything`);
    assert.equal(r.warnings.length, 1, `${JSON.stringify(bad)} must say so`);
  }
});

test("no frameworks key at all is silent", () => {
  assert.deepEqual(parseFrameworkOverrides({ skip_phases: ["security"] }), { disable: [], warnings: [] });
  assert.deepEqual(parseFrameworkOverrides(null), { disable: [], warnings: [] });
});

test("an unknown top-level key in sdlc.local.yaml is reported, never silently ignored", () => {
  const { profile } = merged();
  const r = applyLocalOverrides(profile, { skip_phase: ["security"] });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /unknown key 'skip_phase'/);
  assert.match(r.warnings[0], /skip_phases/, "the supported names are listed, so a typo is self-correcting");
});

test("every key the resolver actually reads is in the whitelist", () => {
  // `active_workflow` and `frameworks` are consumed by plan.mjs, not by applyLocalOverrides:
  // a whitelist that only knew this function's own keys would warn about both on every run.
  // `default_variant` is read by a foundation's check script, not by the core (#238, ADR-0039).
  for (const k of ["post_pipeline_checks", "heal_checks", "phase_command_overrides", "extra_phase_prompts",
                   "skip_phases", "convention_skills_extra", "extensions", "cost_caps",
                   "active_workflow", "active_policy", "frameworks", "default_variant",
                   "docs_repo", "worktrees_dir", "base_branch", "runs_archive", "runs_archive_max_file_mb", "landing"]) {
    assert.ok(KNOWN_LOCAL_KEYS.has(k), `${k} is read somewhere — warning about it would be a false alarm`);
  }
  const { profile } = merged();
  const full = Object.fromEntries([...KNOWN_LOCAL_KEYS].map((k) => [k, null]));
  const r = applyLocalOverrides(profile, full);
  assert.deepEqual(r.warnings.filter((w) => /unknown key/.test(w)), [], "no supported key may warn");
});

test("the stack banner names a suppressed framework, and stays silent when none was", () => {
  const base = { foundation: "android", priority: 100, source: "android-foundation/manifest.yaml", aspects: ["mobile"], additive: ["retrofit"], forced: false };
  assert.doesNotMatch(renderStackPrint(base), /suppressed/, "a banner row for an empty list is noise");
  assert.match(renderStackPrint({ ...base, suppressed: ["ktor"] }), /suppressed: ktor \(frameworks\.disable\)/);
});

// ---- ADR-0021: agents live in the core; foundations carry expertise -------------------------

const coreVanilla = {
  stack: "vanilla",
  agents_per_phase: {
    business_analysis: "business-analyst", development: "developer", review: "reviewer", security: "security-analyst",
    remediation: "developer", test: "tester", qa: "qa-engineer", debugging: "debugger", documentation: "document-writer",
  },
};

test("a foundation that binds no agents still fans development out over its aspect, bound to the core agent", () => {
  // Post-ADR-0021 an Android run must keep its dry-run/telemetry row shape
  // (`development — android → developer`), so the vanilla FLAT binding expands per active aspect.
  const expertiseOnly = { stack: "android", aspects: ["android"], workflow: "android-feature" };
  const { profile } = mergeProfiles({ primary: expertiseOnly, active: { android: expertiseOnly }, additive: [], vanilla: coreVanilla });
  assert.deepEqual(profile.agents_per_phase.development, { android: "developer" });
  assert.equal(profile.agents_per_phase.review, "reviewer", "a flat core phase stays flat");
  assert.equal(profile.agents_per_phase.test, "tester");
});

test("renderSkillsBlock resolves an equal-policy collision deterministically, by the alphabetically-first `when`", () => {
  // File order must not change the prompt: the stable prefix is cache-keyed on its bytes, and two
  // mandatory rows for one skill are exactly what an `agents: [x]` row plus an `agents: "all"` row
  // produce. Documented in the prose this block replaced; now pinned in code.
  const rows = [
    { skill: "s:x", policy: "mandatory", when: "zulu" },
    { skill: "s:x", policy: "mandatory", when: "alpha" },
  ];
  const forward = renderSkillsBlock("developer", { roleSkills: rows, extensionRows: [] });
  const reversed = renderSkillsBlock("developer", { roleSkills: [...rows].reverse(), extensionRows: [] });
  assert.equal(forward, reversed, "reordering sdlc.local.yaml must not invalidate the cached prefix");
  assert.match(forward, /— alpha\./);
});

test("a foundation binding agents_per_phase is IGNORED and warned about (ADR-0021 PR-3)", () => {
  // PR-1 honored the override with a warning so the two rosters could coexist for one release.
  // The roster is now the core's alone: the binding is dropped and the phase falls back to what the
  // core manifest says. Honoring it silently is how the split would never finish; honoring it
  // loudly still leaves a project dispatching a roster that no longer ships.
  const { profile, warnings } = merged();
  assert.equal(profile.agents_per_phase.business_analysis, "business-analyst",
    "the core binding wins — the foundation's `android-ba` names an agent that no longer exists");
  assert.deepEqual(profile.agents_per_phase.development, { android: "developer" },
    "the aspect fan-out uses the core role too");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^WARN: foundation 'android' declares agents_per_phase — ignored \(ADR-0021\)/);
  assert.match(warnings[0], /role_expertise/, "the warning names the replacement, not just the removal");

  const clean = mergeProfiles({ primary: { stack: "x", aspects: ["android"] }, active: {}, additive: [], vanilla: coreVanilla });
  assert.deepEqual(clean.warnings, [], "no binding, no warning — the core manifest itself never warns");
});

test("extra_phases[].agent binds a core role for a phase the core map does not know", () => {
  const audit = { stack: "x", aspects: ["android"], extra_phases: [{ name: "audit", after: "qa", agent: "reviewer" }] };
  const { profile } = mergeProfiles({ primary: audit, active: { android: audit }, additive: [], vanilla: coreVanilla });
  assert.equal(profile.agents_per_phase.audit, "reviewer");
});

function expertiseWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-expertise-"));
  const found = join(dir, "android-foundation");
  const fw = join(dir, "room-plugin");
  mkdirSync(join(found, "rules", "snippets"), { recursive: true });
  mkdirSync(join(fw, "rules"), { recursive: true });
  writeFileSync(join(found, "rules", "snippets", "non-negotiable.md"), "# forbidden\n");
  writeFileSync(join(found, "rules", "logging.md"), "# logging\n");
  writeFileSync(join(fw, "rules", "room.md"), "# room\n");
  return { dir, found, fw };
}

test("mergeRoleExpertise: primary first, then additive alphabetically; rules absolute; missing rule dropped with a warning", () => {
  const w = expertiseWorld();
  try {
    const sources = [
      { stack: "android", dir: w.found, role_expertise: {
        developer: {
          invariants: "ANDROID DEV",
          rules: [{ path: "rules/snippets/non-negotiable.md", note: "forbidden patterns" }, "rules/logging.md", "rules/does-not-exist.md"],
          skills: [{ skill: "superpowers:test-driven-development", when: "before the first edit" }],
        },
      } },
      { stack: "room", dir: w.fw, role_expertise: { developer: { invariants: "ROOM DEV", rules: ["rules/room.md"] } } },
      { stack: "dagger", dir: w.fw, role_expertise: { developer: { invariants: "DAGGER DEV" } } },
    ];
    const { role_expertise: rx, warnings } = mergeRoleExpertise(sources);
    assert.equal(rx.developer.invariants, "ANDROID DEV\n\nDAGGER DEV\n\nROOM DEV", "foundation first, then frameworks by stack name");
    assert.deepEqual(rx.developer.rules, [
      { path: join(w.found, "rules/snippets/non-negotiable.md"), note: "forbidden patterns" },
      { path: join(w.found, "rules/logging.md"), note: "" },
      { path: join(w.fw, "rules/room.md"), note: "" },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /role_expertise\.developer\.rules: rules\/does-not-exist\.md not found under android — dropped/);
    assert.deepEqual(rx.developer.skills, [{ skill: "superpowers:test-driven-development", policy: "mandatory", when: "before the first edit" }],
      "policy defaults to mandatory");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("mergeRoleExpertise: the same skill from two sources collapses to one row, strictest policy wins", () => {
  const sources = [
    { stack: "a", dir: "/nowhere", role_expertise: { tester: { skills: [{ skill: "s:x", policy: "recommended", when: "sometimes" }] } } },
    { stack: "b", dir: "/nowhere", role_expertise: { tester: { skills: [{ skill: "s:x", policy: "mandatory", when: "always" }, { skill: "s:y", policy: "recommended" }] } } },
  ];
  const { role_expertise: rx } = mergeRoleExpertise(sources);
  assert.deepEqual(rx.tester.skills, [
    { skill: "s:x", policy: "mandatory", when: "always" },
    { skill: "s:y", policy: "recommended", when: "" },
  ]);
});

test("renderRoleExpertiseBlock: header, invariants, rule list — or null when the role has nothing", () => {
  const block = renderRoleExpertiseBlock("developer", {
    invariants: "Never block main.",
    rules: [{ path: "/abs/rules/non-negotiable.md", note: "forbidden patterns" }, { path: "/abs/rules/logging.md", note: "" }],
    skills: [],
  }, { stack: "android" });
  assert.equal(block, [
    "Stack expertise for developer (android):",
    "Never block main.",
    "Rule files (Read the ones your task touches):",
    "- /abs/rules/non-negotiable.md — forbidden patterns",
    "- /abs/rules/logging.md",
  ].join("\n"));
  assert.equal(renderRoleExpertiseBlock("developer", { skills: [{ skill: "s:x", policy: "mandatory" }] }, { stack: "android" }), null,
    "skills render in their own block — this one is empty without invariants or rules");
  assert.equal(renderRoleExpertiseBlock("developer", undefined, { stack: "vanilla" }), null);
});

test("renderSkillsBlock: role skills and matching extension rows, deduped, mandatory first then alphabetical — or null", () => {
  const block = renderSkillsBlock("developer", {
    roleSkills: [
      { skill: "superpowers:test-driven-development", policy: "mandatory", when: "before the first edit" },
      { skill: "acme:zed", policy: "recommended", when: "" },
    ],
    extensionRows: [
      { skill: "superpowers:test-driven-development", agents: "all", policy: "recommended", when: "project says so" },
      { skill: "acme:alpha", agents: ["developer"], policy: "mandatory", when: "" },
      { skill: "acme:other", agents: ["reviewer"], policy: "mandatory", when: "" },
    ],
  });
  assert.equal(block, [
    "Skills for this role (from the active stack profile and this project's .sdlc/sdlc.local.yaml):",
    "- MANDATORY — invoke `acme:alpha`. Do not skip; this project requires it.",
    "- MANDATORY — invoke `superpowers:test-driven-development` — before the first edit. Do not skip; this project requires it.",
    "- RECOMMENDED — consider invoking `acme:zed`.",
  ].join("\n"));
  assert.equal(renderSkillsBlock("developer", { roleSkills: [], extensionRows: [{ skill: "s", agents: ["reviewer"], policy: "mandatory", when: "" }] }), null);
});

test("renderSkillsBlock downgrades a role skill whose plugin is not installed, exactly as an extension row is", () => {
  // The asymmetry this closes: `parseExtensionSkills` already downgrades a project's own row when
  // the plugin is absent, because a MANDATORY line for a skill that cannot be invoked is worse than
  // no line — the agent either stalls or learns that MANDATORY is negotiable. A `role_expertise`
  // row is the same instruction from a different author, and it reached the prompt undowngraded:
  // on a machine without `frontend-design`, the Android developer phase was told, as a hard
  // requirement, to invoke a skill that does not exist.
  const roleSkills = [
    { skill: "frontend-design:frontend-design", policy: "mandatory", when: "before a Compose screen" },
    { skill: "superpowers:test-driven-development", policy: "mandatory", when: "before the first edit" },
  ];
  const warnings = [];
  const block = renderSkillsBlock("developer", {
    roleSkills,
    extensionRows: [],
    unavailablePlugins: { "frontend-design_unavailable": true },
    warnings,
  });
  assert.equal(block, [
    "Skills for this role (from the active stack profile and this project's .sdlc/sdlc.local.yaml):",
    "- MANDATORY — invoke `superpowers:test-driven-development` — before the first edit. Do not skip; this project requires it.",
    "- RECOMMENDED — consider invoking `frontend-design:frontend-design` — before a Compose screen (skill not installed — best-effort).",
  ].join("\n"));
  assert.ok(warnings.some((w) => /frontend-design:frontend-design not installed — downgraded/.test(w)), warnings.join("\n"));

  // No flags at all (the caller could not measure) leaves every row as authored — absent
  // evidence must never be read as evidence of absence.
  assert.match(renderSkillsBlock("developer", { roleSkills }), /MANDATORY — invoke `frontend-design:frontend-design`/);

  // The enumerated skill list must NOT be consulted for a role row. It describes the INSTALLED
  // cache, while the row is authored by the manifest being resolved: on a marketplace checkout
  // whose cache lags the tree, judging by enumeration downgrades every one of the foundation's
  // own skills — which is the inverse of the intent.
  assert.match(
    renderSkillsBlock("tester", {
      roleSkills: [{ skill: "android-foundation:android-testing", policy: "mandatory", when: "first" }],
      unavailablePlugins: { superpowers_unavailable: true },
    }),
    /MANDATORY — invoke `android-foundation:android-testing`/,
    "a plugin's own skill ships with it and is never in question",
  );
});

test("renderSkillsBlock planning variant states the same rows as future obligations, never as live ones", () => {
  // Measured on run 4 (child-profile-screen). The development phase runs two passes, and Pass 1 —
  // `development_plan` — writes one markdown file and no code. It received the developer's three
  // MANDATORY rows anyway, whose `when` clauses read "before your first Write/Edit of production
  // Kotlin in THIS dispatch", "before writing or changing any Compose UI" and "before every
  // hand-off back to review". None can fire in a pass that implements nothing, so the agent
  // correctly invoked none of them — and `3b-1a-mandatory-skill` scored it 0/3, three of the seven
  // apparent misses in a run whose real rate on applicable mandates was 16/16.
  //
  // The fix is upstream of the auditor: a dispatch that cannot implement is not told to. The
  // planning block therefore carries no `MANDATORY — invoke` token at all, so the contract's
  // pattern matches nothing and the mandates are owed by the pass that can actually meet them.
  const roleSkills = [
    { skill: "superpowers:test-driven-development", policy: "mandatory", when: "before the first edit" },
    { skill: "acme:zed", policy: "recommended", when: "" },
  ];
  const block = renderSkillsBlock("developer", { roleSkills, extensionRows: [], variant: "planning" });

  assert.equal(block, [
    "Skills mandated for the implementation pass — name them, and the point each applies, in your plan.",
    "Do NOT invoke them now: this pass writes no production code, so none of their triggers can fire.",
    "- `superpowers:test-driven-development` (mandatory) — before the first edit",
    "- `acme:zed` (recommended)",
  ].join("\n"));

  // The load-bearing property, asserted directly rather than inferred from the string above:
  // `tools/sdlc-lint/lib/compliance.mjs` counts obligations by this exact pattern.
  assert.ok(!/MANDATORY — invoke `/.test(block),
    "the planning block must not carry the token 3b-1a-mandatory-skill counts as an owed mandate");

  // Same rows, same order, same dedupe — only the framing differs. A planning block that dropped
  // or reordered rows would make the plan disagree with the pass it plans for.
  const dispatch = renderSkillsBlock("developer", { roleSkills, extensionRows: [] });
  const ids = (s) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  assert.deepEqual(ids(block), ids(dispatch));

  // Nothing to say stays nothing to say, in both variants.
  assert.equal(renderSkillsBlock("developer", { roleSkills: [], extensionRows: [], variant: "planning" }), null);
});

test("a bare skill name is judged installed when the enumeration lists it namespaced, and dedupes against it", () => {
  // Review finding on #156. `enumerateSkills` registers a plugin's skills ONLY as `plugin:skill`,
  // while `downgradeIfMissing` looked the row up by exact string — so a project row spelled
  // `frontend-design`, the very spelling #156 blessed on the measuring side, was reported "not
  // installed" and silently demoted out of the mandate denominator. The repo would then answer one
  // question three ways: `computeDepsStatus` accepted both forms, `skillMatches` accepted both,
  // and this accepted neither.
  const available = new Set(["frontend-design:frontend-design", "superpowers:brainstorming"]);

  const warnings = [];
  const rows = parseExtensionSkills(
    { skills: [{ skill: "frontend-design", agents: ["developer"], policy: "mandatory", when: "before a Compose screen" }] },
    { availableSkills: available }, warnings);
  assert.equal(rows[0].policy, "mandatory", "the harness resolves the bare name; so must we");
  assert.deepEqual(warnings, []);

  // The narrow rule holds here too: two NAMESPACED ids never match by their tails.
  const w2 = [];
  const other = parseExtensionSkills(
    { skills: [{ skill: "acme:brainstorming", agents: ["developer"], policy: "mandatory" }] },
    { availableSkills: available }, w2);
  assert.equal(other[0].policy, "recommended");
  assert.ok(w2.some((x) => /acme:brainstorming not installed/.test(x)), w2.join("; "));

  // And the two spellings collapse to ONE row rather than rendering the same skill twice with
  // different policies and `when` clauses.
  const merged = renderSkillsBlock("developer", {
    roleSkills: [{ skill: "frontend-design:frontend-design", policy: "mandatory", when: "before a Compose screen" }],
    extensionRows: [{ skill: "frontend-design", agents: "all", policy: "recommended", when: "project says so" }],
  });
  const bullets = merged.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 1, merged);
  assert.match(bullets[0], /^- MANDATORY — invoke `frontend-design:frontend-design`/,
    "strictest policy wins, and the spelling that arrived first names the merged row");
});

test("an extension row targeting an agent that does not exist is reported, not silently ignored", () => {
  // ADR-0021 renamed the roster and ships NO aliases: a project still naming `android-developer`
  // targets nothing. Translating it silently was the bug class this replaces — say so instead.
  const warnings = [];
  const known = new Set(["developer", "reviewer"]);
  const rows = parseExtensionSkills({
    skills: [
      { skill: "acme:x", agents: ["android-developer", "developer"], policy: "mandatory" },
      { skill: "acme:y", agents: ["android-tester"], policy: "mandatory" },
    ],
  }, { knownAgents: known }, warnings);

  assert.deepEqual(rows.map((r) => r.skill), ["acme:x"], "a row left with no real target is dropped");
  assert.deepEqual(rows[0].agents, ["developer"], "the unknown name is filtered out, the real one survives");
  assert.match(warnings[0], /^WARN: extensions\.skills\[0\] targets unknown agent 'android-developer'/);
  assert.match(warnings[0], /run \/sdlc:doctor/);
  assert.match(warnings[1], /extensions\.skills\[1\] targets unknown agent 'android-tester'/);
  assert.match(warnings[2], /extensions\.skills\[1\] \(acme:y\) targets no known agent — dropped/);
});

test("agent names are validated only when the roster is known, and `all` is never an agent name", () => {
  const warnings = [];
  const rows = parseExtensionSkills({ skills: [{ skill: "acme:x", agents: ["whatever"] }, { skill: "acme:y", agents: "all" }] }, {}, warnings);
  assert.equal(rows.length, 2, "no roster passed, no validation — the parser must never guess");
  assert.deepEqual(warnings, []);
  const w2 = [];
  parseExtensionSkills({ skills: [{ skill: "acme:y", agents: "all" }] }, { knownAgents: new Set(["developer"]) }, w2);
  assert.deepEqual(w2, [], "`all` is a wildcard, not a name to validate");
});

test("a model override keyed by an agent that does not exist is dropped and reported, without discarding the file", () => {
  const known = new Set(["developer", "business-analyst"]);
  const r = parseModelOverrides({ default: "sonnet", agents: { "android-ba": "opus", developer: "haiku" } }, { knownAgents: known });
  assert.deepEqual(r.overrides, { default: "sonnet", agents: { developer: "haiku" } },
    "an unknown key is a no-op entry, not a corrupt file — unlike a bad tier it must not fail the whole map closed");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^WARN: \.sdlc\/model\.local\.json names unknown agent 'android-ba'/);
  assert.match(r.warnings[0], /run \/sdlc:doctor/);
});
