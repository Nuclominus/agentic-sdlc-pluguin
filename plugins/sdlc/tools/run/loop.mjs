// Policy loops (ADR-0045) are judged here from count lines, never from an agent's verdict prose.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { execFileSync } from "node:child_process";
import { BUILTIN_DEFAULTS } from "../resolve/policy.mjs";

export const KINDS = ["review", "test", "security", "qa"];
export const ANSWERS = {
  cap: ["continue", "abort"],
  qa: ["fix", "update-ac", "accept", "abort"],
};
export const LOOPS_FILE = "_loops.json";
const TREE_ID = /^[0-9a-f]{40,64}$/;
const SNAPSHOT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const QA_ESCALATION_ANSWERS = ["update-ac", "accept", "continue", "abort"];

const LINES = {
  FINDINGS: ["critical", "important", "suggestion"],
  ISSUES_FOUND: ["critical", "high", "medium", "low"],
  TESTS: ["failing", "skipped"],
  AC: ["uncovered", "waived"],
};
const KIND_LINES = { review: ["FINDINGS"], security: ["ISSUES_FOUND"], test: ["TESTS", "AC"], qa: ["TESTS", "AC"] };

// The reviewer has no `medium`, so a review threshold of `medium` behaves as `high` (ADR-0045 §4).
const REVIEW_AT = {
  critical: ["critical"],
  high: ["critical", "important"],
  medium: ["critical", "important"],
  low: ["critical", "important", "suggestion"],
};
const SECURITY_AT = {
  critical: ["critical"],
  high: ["critical", "high"],
  medium: ["critical", "high", "medium"],
  low: ["critical", "high", "medium", "low"],
};
const QA_DEFAULT_REQUIRE = { failing: 0, uncovered: 0 };

// A line start wins over an inline match, so `--summary "TESTS: … AC: …"` on one line still reads.
export function parseCountLine(text, key) {
  const src = String(text ?? "");
  const m = new RegExp(`^[\\s>*\`-]*${key}:[ \\t]*([^\\n]*?)(?=\\s+[A-Z][A-Z_]*:|$)`, "m").exec(src)
    ?? new RegExp(`(?:^|[^A-Za-z_])${key}:[ \\t]*([^\\n]*?)(?=\\s+[A-Z][A-Z_]*:|$)`, "m").exec(src);
  if (!m) return null;
  const out = {};
  for (const [, k, v] of m[1].matchAll(/([a-z_]+)\s*=\s*(\d+)/g)) out[k] = Number(v);
  return (LINES[key] ?? []).every((k) => Number.isInteger(out[k])) ? out : null;
}

// An aspect-aware phase passes one line per aspect, and is judged once on their sum.
export function sumCountLines(text, key) {
  const src = String(text ?? "");
  let total = null;
  let matched = 0;
  let parsed = 0;
  for (const m of src.matchAll(new RegExp(`(?:^|[^A-Za-z_])${key}:[ \\t]*([^\\n]*?)(?=\\s+[A-Z][A-Z_]*:|$)`, "gm"))) {
    // A mention with no `name=N` pair (`AC: see table`) is prose, not a count line.
    if (!/[a-z_]+\s*=\s*\d+/.test(m[1])) continue;
    matched += 1;
    const one = parseCountLine(`${key}: ${m[1]}`, key);
    if (!one) continue;
    parsed += 1;
    total ??= {};
    for (const [k, v] of Object.entries(one)) total[k] = (total[k] ?? 0) + v;
  }
  return { total, matched, parsed };
}

// A garbled or missing aspect line makes the whole round unread: summing the rest would read clean.
export function parseCounts(kind, text, aspects = 1) {
  const counts = {};
  const missing = [];
  for (const key of KIND_LINES[kind]) {
    const { total, matched, parsed } = sumCountLines(text, key);
    if (total && matched === parsed && parsed === aspects) counts[key] = total;
    else missing.push(key);
  }
  return { counts, missing };
}

const sum = (obj, keys) => keys.reduce((n, k) => n + (obj[k] ?? 0), 0);

function requirementExcess(counts, require, allowWaived) {
  const actual = {
    failing: counts.TESTS.failing,
    skipped: counts.TESTS.skipped,
    uncovered: counts.AC.uncovered + (allowWaived ? 0 : counts.AC.waived),
  };
  let excess = 0;
  for (const [metric, tolerance] of Object.entries(require)) excess += Math.max(0, actual[metric] - tolerance);
  return excess;
}

// null, not 0, for a missing line: an unread round must never read as a clean one.
export function blockingCount(kind, counts, values) {
  if (KIND_LINES[kind].some((k) => !counts[k])) return null;
  switch (kind) {
    case "review": return sum(counts.FINDINGS, REVIEW_AT[values.review.min_severity]);
    case "security": return sum(counts.ISSUES_FOUND, SECURITY_AT[values.security.min_severity]);
    case "test": return requirementExcess(counts, values.test.require ?? {}, values.test.allow_waived);
    case "qa": return requirementExcess(counts, values.test.require ?? QA_DEFAULT_REQUIRE, values.test.allow_waived);
    default: throw new Error(`unknown loop kind '${kind}'`);
  }
}

export function maxRoundsFor(kind, values, override = null) {
  if (override != null) return override;
  if (kind === "review") return values.review.max_rounds;
  if (kind === "security") return values.security.max_rounds;
  return values.test.max_rounds;
}

export function isStall(previous, current) {
  return Number.isInteger(previous) && Number.isInteger(current) && current >= previous;
}

// Nobody can answer `ask` headless, so it aborts with the round recorded.
export function capAction(onCap, headless) {
  return onCap === "ask" && headless ? "abort" : onCap;
}

export function decide({ kind, round, blocking, previous = null, values, headless = false, blocked = false, maxRounds: override = null, retriedUnread = false }) {
  const maxRounds = maxRoundsFor(kind, values, override);
  const escalate = (decision, reason) => ({ decision, action: capAction(values.global.on_cap, headless), max_rounds: maxRounds, reason });

  if (kind === "test" && !values.test.require) {
    return { decision: "advance", action: null, max_rounds: maxRounds, reason: "policy sets no test.require — counts recorded only" };
  }
  if (kind === "security" && values.security.mode !== "loop") {
    return { decision: "advance", action: null, max_rounds: maxRounds, reason: "security.mode is gate — the remediation gate decides (ADR-0018)" };
  }
  // A clean count from a reviewer that skipped a MANDATORY skill is not a clean review: redo the round.
  if (kind === "review" && blocked && blocking === 0) {
    if (round >= maxRounds) return escalate("cap", `round ${round}/${maxRounds} skipped a MANDATORY skill — the review is unverified, not clean`);
    return { decision: "repeat", action: null, max_rounds: maxRounds, reason: "a MANDATORY skill was not invoked — the review round is redone" };
  }
  if (blocking === 0) return { decision: "advance", action: null, max_rounds: maxRounds, reason: "no blocking count left" };
  if (kind === "qa" && values.qa.on_findings === "record") {
    return { decision: "advance", action: null, max_rounds: maxRounds, reason: "qa.on_findings is record — findings recorded, run continues" };
  }
  if (blocking == null) {
    const why = `no parsable ${KIND_LINES[kind].join("/")} line`;
    // One redo recovers a format slip; a second unread round is not a slip.
    if (!retriedUnread && round < maxRounds) return { decision: "repeat", action: null, max_rounds: maxRounds, reason: `${why} — the round is redone once` };
    return escalate("unread", `${why} — the round cannot be judged`);
  }
  if (values.global.stall_detection && isStall(previous, blocking)) {
    return escalate("stall", `blocking count ${previous} → ${blocking} did not strictly decrease`);
  }
  if (round >= maxRounds) return escalate("cap", `round ${round}/${maxRounds} still has ${blocking} blocking`);
  if (kind === "qa" && values.qa.on_findings === "ask") {
    return { decision: "ask", action: capAction("ask", headless), max_rounds: maxRounds, reason: `${blocking} blocking — ask the user` };
  }
  return { decision: "return", action: null, max_rounds: maxRounds, reason: `${blocking} blocking — round ${round}/${maxRounds}` };
}

// A fresh run rewrites _run.json and a resume never does, so its identity scopes the rounds to one run.
function runIdentity(checkpointDir) {
  let text;
  try { text = readFileSync(join(checkpointDir, "_run.json"), "utf8"); } catch { return null; }
  try {
    const id = JSON.parse(text)?.run_id;
    if (typeof id === "string" && id) return id;
  } catch { /* unparsable manifest: fall through to its bytes */ }
  return `sha1:${createHash("sha1").update(text).digest("hex")}`;
}

export function readLoops(checkpointDir) {
  const run = runIdentity(checkpointDir);
  try {
    const doc = JSON.parse(readFileSync(join(checkpointDir, LOOPS_FILE), "utf8"));
    if ((doc.run ?? null) !== run) return { run, policy: null, rounds: [] };
    return { run, policy: doc.policy ?? null, rounds: Array.isArray(doc.rounds) ? doc.rounds : [] };
  } catch { return { run, policy: null, rounds: [] }; }
}

function writeLoops(checkpointDir, doc) {
  mkdirSync(checkpointDir, { recursive: true });
  const file = join(checkpointDir, LOOPS_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(doc, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

const sizeOrSkip = (path) => { try { return lstatSync(path).size; } catch { return Infinity; } };

export function readRunPolicyValues(checkpointDir) {
  let run = null;
  try { run = JSON.parse(readFileSync(join(checkpointDir, "_run.json"), "utf8")); } catch { /* no manifest */ }
  const saved = run?.policy_values;
  const values = {};
  for (const [section, defaults] of Object.entries(BUILTIN_DEFAULTS)) values[section] = { ...defaults, ...(saved?.[section] ?? {}) };
  return { name: typeof run?.policy === "string" ? run.policy : null, values, fromRun: Boolean(saved) };
}

// A private copy of the index, so snapshotting never touches the user's staging area.
export function snapshotTree(cwd) {
  const tmp = mkdtempSync(join(tmpdir(), "sdlc-snap-"));
  try {
    const git = (args, env = {}, input = undefined) => execFileSync("git", args,
      { cwd, env: { ...process.env, ...env }, encoding: "utf8", input, stdio: [input == null ? "ignore" : "pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    const real = git(["rev-parse", "--git-path", "index"]).trim();
    const index = join(tmp, "index");
    const realAbs = isAbsolute(real) ? real : join(cwd, real);
    if (existsSync(realAbs)) {
      copyFileSync(realAbs, index);
      // Keep the index's own mtime: git's racy-entry check needs it to rehash files written in the same second.
      const { atime, mtime } = statSync(realAbs);
      utimesSync(index, atime, mtime);
    }
    const env = { GIT_INDEX_FILE: index };
    const scope = ["--", ".", ":(exclude)docs/plans"];
    git(["add", "-u", ...scope], env);
    git(["rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", "docs/plans"], env);
    // An untracked file this large is a build or data artifact, and hashing it would bloat the object store.
    const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", ...scope]).split("\0")
      .filter((f) => f && sizeOrSkip(join(cwd, f)) <= SNAPSHOT_MAX_FILE_BYTES);
    // File names are data here: literal pathspecs stop `*`, `[` or a leading `:` acting as globs or magic.
    if (untracked.length) git(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { ...env, GIT_LITERAL_PATHSPECS: "1" }, untracked.join("\0"));
    return git(["write-tree"], env).trim() || null;
  } catch { return null; }
  finally { rmSync(tmp, { recursive: true, force: true }); }
}

// The round number comes from disk, so a resumed run continues the count instead of restarting it.
export function recordRound({ checkpointDir, phase, kind = phase, pass = null, summary, aspects = 1, headless = false, blocked = false, maxRounds = null, cwd = process.cwd(), now = Date.now(), snapshot = snapshotTree }) {
  if (!Number.isInteger(aspects) || aspects < 1) throw new Error(`aspects must be a positive integer (got ${aspects})`);
  if (!KINDS.includes(kind)) throw new Error(`unknown loop kind '${kind}' (expected ${KINDS.join(" | ")})`);
  if (maxRounds != null && (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10)) throw new Error(`max_rounds must be an integer 1–10 (got ${maxRounds})`);
  const policy = readRunPolicyValues(checkpointDir);
  const loops = readLoops(checkpointDir);
  const mine = loops.rounds.filter((r) => r.phase === phase && (r.pass ?? null) === pass);
  const round = mine.length + 1;
  // Re-entry passes share the review budget: a pass gets what earlier rounds left, and at least one review.
  const base = maxRoundsFor(kind, policy.values, maxRounds);
  const effectiveMax = pass ? Math.max(1, base - loops.rounds.filter((r) => r.phase === phase && (r.pass ?? null) !== pass).length) : maxRounds;
  const judged = mine.filter((r) => r.decision !== "repeat");
  const previous = judged.length ? judged[judged.length - 1].blocking : null;
  const last = mine[mine.length - 1];
  const retriedUnread = last?.decision === "repeat" && last.blocking == null;
  const { counts, missing } = parseCounts(kind, summary, aspects);
  const blocking = blockingCount(kind, counts, policy.values);
  const verdict = decide({ kind, round, blocking, previous, values: policy.values, headless, blocked, maxRounds: effectiveMax, retriedUnread });
  const entry = {
    phase, ...(pass ? { pass } : {}), kind, round, max_rounds: verdict.max_rounds, counts, blocking, ...(blocked ? { blocked } : {}),
    decision: verdict.decision, action: verdict.action, reason: verdict.reason,
    at: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  // Every return snapshots: a review re-entry after a test, qa or security round diffs from it.
  if (verdict.decision === "return" || verdict.decision === "ask") entry.snapshot = snapshot(cwd);
  writeLoops(checkpointDir, { run: loops.run, policy: policy.name ?? loops.policy, rounds: [...loops.rounds, entry] });
  const warnings = [];
  if (!policy.fromRun) warnings.push("WARN: .checkpoint/_run.json carries no policy_values — judged against the built-in defaults");
  if (missing.length) warnings.push(`WARN: ${phase} round ${round} — no parsable ${missing.join(", ")} line`);
  return { ...entry, policy: policy.name, warnings };
}

export function recordAnswer({ checkpointDir, phase, pass = null, answer, note = null }) {
  const loops = readLoops(checkpointDir);
  const idx = loops.rounds.findLastIndex((r) => r.phase === phase && (r.pass ?? null) === pass);
  if (idx < 0) throw new Error(`no recorded round for phase '${phase}'`);
  const last = loops.rounds[idx];
  if (!["cap", "stall", "unread", "ask"].includes(last.decision)) throw new Error(`round ${last.round} of '${phase}' decided '${last.decision}' — nothing to answer`);
  const qaAsks = last.kind === "qa" && readRunPolicyValues(checkpointDir).values.qa.on_findings === "ask";
  const allowed = last.decision === "ask" ? ANSWERS.qa : qaAsks ? QA_ESCALATION_ANSWERS : ANSWERS.cap;
  if (!allowed.includes(answer)) throw new Error(`answer '${answer}' is not one of ${allowed.join(" | ")}`);
  const rounds = loops.rounds.slice();
  rounds[idx] = { ...last, answer, ...(note ? { note } : {}) };
  writeLoops(checkpointDir, { ...loops, rounds });
  return rounds[idx];
}

export function prepareDelta({ checkpointDir, phase, report, pass = null, from = null, cwd = process.cwd(), snapshot = snapshotTree }) {
  const loops = readLoops(checkpointDir);
  let last;
  let next;
  if (from) {
    last = loops.rounds.findLast((r) => r.phase === from && !r.pass);
    if (!last) throw new Error(`no recorded round for phase '${from}'`);
    const fixed = last.decision === "return" || (last.decision === "ask" && last.answer === "fix");
    if (!fixed) throw new Error(`round ${last.round} of '${from}' decided '${last.decision}'${last.answer ? ` (answered ${last.answer})` : ""} — it did not loop back, so there is no fix to review`);
    pass = `after-${from}-${last.round}`;
    next = 1;
  } else {
    last = loops.rounds.findLast((r) => r.phase === phase && (r.pass ?? null) === pass);
    if (!last) throw new Error(`no recorded round for phase '${phase}'`);
    next = last.round + 1;
  }
  let previousFindings = null;
  if (report && existsSync(report)) {
    previousFindings = join(checkpointDir, `${phase}${pass ? `-${pass}` : ""}-round-${next - 1}.md`);
    copyFileSync(report, previousFindings);
  }
  let fixDiff = null;
  // _loops.json is an editable file, so only a tree id may reach git as a revision.
  const before = TREE_ID.test(last.snapshot ?? "") ? last.snapshot : null;
  const after = before ? snapshot(cwd) : null;
  if (before && TREE_ID.test(after ?? "")) {
    try {
      const diff = execFileSync("git", ["diff", "--end-of-options", before, after, "--", ".", ":(exclude)docs/plans"],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
      fixDiff = join(checkpointDir, `${phase}${pass ? `-${pass}` : ""}-round-${next}.diff`);
      writeFileSync(fixDiff, diff);
    } catch { fixDiff = null; }
  }
  return { phase, ...(pass ? { pass } : {}), round: next, previous_findings: previousFindings, fix_diff: fixDiff };
}
