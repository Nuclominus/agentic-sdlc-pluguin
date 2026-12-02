// The plugin ships no ajv, so schemas/policy.schema.json is re-implemented here; a differential test keeps them equal.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseYaml } from "./yaml.mjs";
import { PROJECT_DIR } from "./roots.mjs";

export const DEFAULT_POLICY = "standard";
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const SEVERITIES = ["critical", "high", "medium", "low"];
const isPlainObject = (x) => x != null && typeof x === "object" && !Array.isArray(x);
const isInt = (x) => Number.isInteger(x);

export const BUILTIN_DEFAULTS = Object.freeze({
  review: { max_rounds: 3, min_severity: "high" },
  test: { max_rounds: 3, require: null, allow_waived: true },
  security: { mode: "gate", max_rounds: 3, min_severity: "high" },
  qa: { on_findings: "record" },
  global: { on_cap: "ask", stall_detection: false, cost_cap_multiplier: 1 },
});

const SECTION_PHASE = { review: "review", test: "test", security: "security", qa: "qa" };

function yamlFiles(dir) {
  try { return readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(dir, f)); }
  catch { return []; }
}
function readPolicy(file, origin, key = null) {
  const name = basename(file).replace(/\.ya?ml$/, "");
  try { return { file, origin, key, name, doc: parseYaml(readFileSync(file, "utf8")) }; }
  catch (e) { return { file, origin, key, name, doc: null, error: e.message }; }
}

export function discoverPolicies({ projectRoot, installs = new Map(), enabled = {} } = {}) {
  const out = [];
  if (projectRoot) {
    for (const f of yamlFiles(join(projectRoot, PROJECT_DIR, "sdlc-policies"))) out.push(readPolicy(f, "project"));
  }
  for (const [key, info] of installs) {
    if (enabled[key] === false) continue;
    for (const f of yamlFiles(join(info.installPath, "policies"))) {
      if (f.includes("/test-fixtures/")) continue;
      out.push(readPolicy(f, "plugin", key));
    }
  }
  return out;
}

export function validatePolicy(doc) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!isPlainObject(doc)) return ["policy must be a mapping"];

  const TOP = ["name", "description", "requires_phases", "review", "test", "security", "qa", "global"];
  for (const key of Object.keys(doc)) if (!TOP.includes(key)) bad(`unknown property '${key}'`);
  if (typeof doc.name !== "string") bad("missing or non-string 'name'");
  else if (!NAME_RE.test(doc.name) || doc.name.length < 2 || doc.name.length > 40) bad(`'name' must be kebab-case, 2–40 chars (got '${doc.name}')`);
  if (doc.description !== undefined && typeof doc.description !== "string") bad("'description' must be a string");

  if (doc.requires_phases !== undefined) {
    if (!Array.isArray(doc.requires_phases)) bad("'requires_phases' must be an array");
    else {
      doc.requires_phases.forEach((p, i) => { if (typeof p !== "string" || !p.length) bad(`requires_phases[${i}] must be a non-empty string`); });
      if (new Set(doc.requires_phases).size !== doc.requires_phases.length) bad("requires_phases must not repeat a phase");
    }
  }

  const section = (key, allowed, check) => {
    if (doc[key] === undefined) return;
    if (!isPlainObject(doc[key])) { bad(`'${key}' must be a mapping`); return; }
    for (const k of Object.keys(doc[key])) if (!allowed.includes(k)) bad(`unknown property '${key}.${k}'`);
    check(doc[key], (m) => bad(`${key}.${m}`));
  };
  const rounds = (v, at, b) => { if (v !== undefined && (!isInt(v) || v < 1 || v > 10)) b(`${at} must be an integer 1–10`); };
  const severity = (v, at, b) => { if (v !== undefined && !SEVERITIES.includes(v)) b(`${at} must be one of ${SEVERITIES.join("|")}`); };
  const oneOf = (v, at, opts, b) => { if (v !== undefined && !opts.includes(v)) b(`${at} must be one of ${opts.join("|")}`); };
  const bool = (v, at, b) => { if (v !== undefined && typeof v !== "boolean") b(`${at} must be a boolean`); };

  section("review", ["max_rounds", "min_severity"], (s, b) => {
    rounds(s.max_rounds, "max_rounds", b);
    severity(s.min_severity, "min_severity", b);
  });
  section("test", ["max_rounds", "require", "allow_waived"], (s, b) => {
    rounds(s.max_rounds, "max_rounds", b);
    bool(s.allow_waived, "allow_waived", b);
    if (s.require === undefined) return;
    if (!isPlainObject(s.require)) { b("require must be a mapping"); return; }
    for (const [k, v] of Object.entries(s.require)) {
      if (!["failing", "uncovered", "skipped"].includes(k)) b(`require: unknown property '${k}'`);
      else if (!isInt(v) || v < 0) b(`require.${k} must be a non-negative integer`);
    }
  });
  section("security", ["mode", "max_rounds", "min_severity"], (s, b) => {
    oneOf(s.mode, "mode", ["gate", "loop"], b);
    rounds(s.max_rounds, "max_rounds", b);
    if (s.mode === "loop" && isInt(s.max_rounds) && s.max_rounds === 1) b("max_rounds must be at least 2 when mode is loop — one round can never re-check a remediation");
    severity(s.min_severity, "min_severity", b);
  });
  section("qa", ["on_findings"], (s, b) => oneOf(s.on_findings, "on_findings", ["record", "ask", "loop"], b));
  section("global", ["on_cap", "stall_detection", "cost_cap_multiplier"], (s, b) => {
    oneOf(s.on_cap, "on_cap", ["ask", "continue", "abort"], b);
    bool(s.stall_detection, "stall_detection", b);
    const m = s.cost_cap_multiplier;
    if (m !== undefined && (typeof m !== "number" || !(m > 0) || m > 10)) b("cost_cap_multiplier must be a number > 0 and ≤ 10");
  });
  return errors;
}

const unquote = (v) => (/^(["'])(.*)\1$/.exec(v) ?? [null, null, v])[2];

// A bare `--policy` halts: a strict run silently resolved as `standard` is the failure this flag must not have.
export function resolvePolicyName({ args = "", activePolicy = null, savedPolicy = null } = {}) {
  const text = String(args);
  const explicit = /(?:^|\s)--policy=(\S*)/.exec(text);
  if (explicit) {
    const name = unquote(explicit[1]);
    if (!name) return { halt: "❌ --policy=: empty policy name. Pass --policy=NAME." };
    if (savedPolicy && name !== savedPolicy) {
      return { halt: `❌ --policy=${name}: this run started with policy '${savedPolicy}'. Resume without --policy, or start a new run to change it.` };
    }
    return { name, tier: "--policy" };
  }
  if (/(?:^|\s)--policy(?=\s|$)/.test(text)) return { halt: "❌ --policy needs a value written as --policy=NAME." };
  if (savedPolicy) return { name: savedPolicy, tier: "resume" };
  if (typeof activePolicy === "string" && activePolicy) return { name: activePolicy, tier: "active_policy" };
  return { name: DEFAULT_POLICY, tier: "default" };
}

// A run started before `_run.json` carried `policy` has none to restore.
export function readRunPolicy(checkpointDir) {
  const file = join(checkpointDir, "_run.json");
  if (!existsSync(file)) return null;
  try {
    const name = JSON.parse(readFileSync(file, "utf8"))?.policy;
    return typeof name === "string" && NAME_RE.test(name) ? name : null;
  } catch { return null; }
}

// The file name is the lookup key, so a different `name:` would make messages name a policy no file holds.
export function checkPolicyName(policy) {
  if (!policy?.file || policy.doc?.name === policy.name) return null;
  return `❌ Policy file ${policy.file} declares name '${policy.doc?.name}'; it must match the file name ('${policy.name}').`;
}

// `standard` resolves without a file so a tree with no `policies/` directory does not halt every run.
export function locatePolicy(name, policies, { resumed = false } = {}) {
  const byName = policies.filter((p) => p.name === name);
  const project = byName.find((p) => p.origin === "project");
  if (project) return { policy: project, shadowed: byName.filter((p) => p !== project).map((p) => p.file) };

  const plugins = byName.filter((p) => p.origin === "plugin");
  if (plugins.length === 1) return { policy: plugins[0], shadowed: [] };
  if (plugins.length > 1) {
    return {
      policy: null,
      halt: [`❌ Policy '${name}' is ambiguous — defined in multiple plugins:`,
        ...plugins.map((p) => `   ${p.file}`),
        `   (A project-local <project>/${PROJECT_DIR}/sdlc-policies/${name}.yaml would override both.)`].join("\n"),
    };
  }
  if (name === DEFAULT_POLICY) return { policy: { file: null, origin: "builtin", key: null, name, doc: { name } }, shadowed: [] };
  const available = [...new Set(policies.map((p) => `${p.name}${p.origin === "project" ? " (project)" : ""}`))].sort();
  if (resumed) {
    return {
      policy: null,
      halt: [`❌ This run started with policy '${name}' (.checkpoint/_run.json), and no policy of that name is installed now.`,
        `   Available: ${available.join(", ") || DEFAULT_POLICY}`,
        `   Restore <project>/${PROJECT_DIR}/sdlc-policies/${name}.yaml (or the plugin that shipped it), or start a new run.`].join("\n"),
    };
  }
  return {
    policy: null,
    halt: [`❌ Policy '${name}' not found.`,
      `   Available: ${available.join(", ") || DEFAULT_POLICY}`,
      "   Omit --policy=NAME to use the standard policy."].join("\n"),
  };
}

const flatNames = (phases) => phases.flatMap((p) => (Array.isArray(p.parallel) ? p.parallel : [p.name]));

const phaseNames = (list) => list.flatMap((p) => (typeof p === "string" ? [p] : Array.isArray(p?.parallel) ? p.parallel : [p?.name]));

// Checked after skips: a skip that removed `review` leaves a strict policy nothing to be strict about.
export function checkRequiredPhases({ policyName, required = [], phases, workflowName, recipes = [], skipped = new Map() } = {}) {
  const present = new Set(flatNames(phases));
  const missing = required.filter((p) => !present.has(p));
  if (missing.length === 0) return null;
  const removed = missing.filter((p) => skipped.has(p));
  const absent = missing.filter((p) => !skipped.has(p));
  const lines = [removed.length
    ? `❌ Policy '${policyName}' requires phase(s) ${missing.join(", ")}, which this run of workflow '${workflowName}' does not include.`
    : `❌ Policy '${policyName}' requires phase(s) ${missing.join(", ")}, which workflow '${workflowName}' does not run.`];
  if (removed.length) lines.push(`   Skipped this run: ${removed.map((p) => `${p} (${skipped.get(p)})`).join(", ")}`);
  if (absent.length) {
    const qualifying = recipes
      .filter((r) => r.name !== workflowName && Array.isArray(r.doc?.phases))
      .filter((r) => {
        const names = new Set(phaseNames(r.doc.phases));
        return required.every((n) => names.has(n));
      })
      .map((r) => r.name);
    if (removed.length) lines.push(`   Not in the workflow: ${absent.join(", ")}`);
    lines.push(`   Workflows that run them: ${[...new Set(qualifying)].sort().join(", ") || "(none installed)"}`);
  }
  lines.push(removed.length && absent.length ? "   Remove the skip and pass --workflow=NAME to pick one, or choose another --policy."
    : removed.length ? "   Remove the skip, or choose another --policy."
      : "   Pass --workflow=NAME to pick one, or choose another --policy.");
  return lines.join("\n");
}

export function mergePolicy({ doc = {}, phases = [] } = {}) {
  const values = {};
  const sources = {};
  const review = phases.find((p) => p.name === "review");
  const securityGate = phases.find((p) => Array.isArray(p.gate?.after) && p.gate.after.includes("security"));
  const recipeValue = {
    "review.max_rounds": review?.loop?.max_rounds,
    "security.min_severity": securityGate?.gate?.min_severity,
  };

  for (const [section, defaults] of Object.entries(BUILTIN_DEFAULTS)) {
    values[section] = {};
    for (const [knob, fallback] of Object.entries(defaults)) {
      const key = `${section}.${knob}`;
      const set = doc[section]?.[knob];
      if (set !== undefined) { values[section][knob] = isPlainObject(set) ? { ...set } : set; sources[key] = "policy"; }
      else if (recipeValue[key] !== undefined) { values[section][knob] = recipeValue[key]; sources[key] = "recipe"; }
      else { values[section][knob] = fallback; sources[key] = "default"; }
    }
  }
  return { values, sources };
}

// Overrides land in the recipe fields the orchestrator already reads, so each value has one home.
export function applyPolicyToPhases(phases, { doc = {}, values, skipped = new Map() } = {}) {
  const warnings = [];
  const present = new Set(flatNames(phases));
  for (const [section, phase] of Object.entries(SECTION_PHASE)) {
    if (!isPlainObject(doc[section]) || !Object.keys(doc[section]).length || present.has(phase)) continue;
    warnings.push(skipped.has(phase)
      ? `WARN: policy '${doc.name}' sets ${section}.* but the '${phase}' phase is skipped this run (${skipped.get(phase)}) — ignored`
      : `WARN: policy '${doc.name}' sets ${section}.* but this workflow runs no '${phase}' phase — ignored`);
  }
  let securityGated = false;
  const out = phases.map((p) => {
    if (p.name === "review" && doc.review?.max_rounds !== undefined) {
      if (!p.loop) {
        warnings.push(`WARN: policy '${doc.name}' sets review.max_rounds but the 'review' phase has no loop in this workflow — ignored`);
        return p;
      }
      return { ...p, loop: { ...p.loop, max_rounds: values.review.max_rounds } };
    }
    if (doc.security?.min_severity !== undefined && Array.isArray(p.gate?.after) && p.gate.after.includes("security")) {
      securityGated = true;
      return { ...p, gate: { ...p.gate, min_severity: values.security.min_severity } };
    }
    return p;
  });
  if (doc.security?.min_severity !== undefined && present.has("security") && !securityGated) {
    warnings.push(`WARN: policy '${doc.name}' sets security.min_severity but no phase in this workflow is gated on 'security' — ignored`);
  }
  // Same rule as orchestrator 3-gate: only a gate on security alone can loop it.
  const hasSecurityLoopGate = phases.some((p) => Array.isArray(p.gate?.after) && p.gate.after.length === 1 && p.gate.after[0] === "security");
  if (doc.security?.mode === "loop" && present.has("security") && !hasSecurityLoopGate) {
    warnings.push(`WARN: policy '${doc.name}' sets security.mode: loop but no phase in this workflow is gated on 'security' alone (gate.after: [security]) — nothing to loop through, ignored`);
  }
  return { phases: out, warnings };
}

const describe = (v) => {
  const parts = [`review ≤${v.review.max_rounds}× blocks ≥${v.review.min_severity}`];
  if (v.test.require) {
    const req = Object.entries(v.test.require).map(([k, n]) => `${k}≤${n}`).join(", ");
    parts.push(`test ≤${v.test.max_rounds}× (${req}${v.test.allow_waived ? "" : ", no waivers"})`);
  }
  parts.push(v.security.mode === "loop"
    ? `security loop ≤${v.security.max_rounds}× ≥${v.security.min_severity}`
    : `security gate ≥${v.security.min_severity}`);
  parts.push(`qa ${v.qa.on_findings}`, `on cap ${v.global.on_cap}`);
  if (v.global.stall_detection) parts.push("stall detection");
  if (v.global.cost_cap_multiplier !== 1) parts.push(`cap ×${v.global.cost_cap_multiplier}`);
  return parts.join(" · ");
};

export function renderPolicyPrint(block) {
  if (block.name === DEFAULT_POLICY && !Object.values(block.sources).includes("policy")) return null;
  const where = block.origin === "project" ? " (project)" : "";
  return `   policy: ${block.name}${where} — ${describe(block)}`;
}
