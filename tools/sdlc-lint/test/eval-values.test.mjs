// Eval `values` graders pin registry prices; only a paid eval run would otherwise notice them drift.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SDLC = join(ROOT, "plugins", "sdlc");
const EVALS = join(SDLC, "evals");
const CLI = join(SDLC, "tools", "resolve", "cli.mjs");

const ARGS = {
  "01-slash-default": '"Show the time of the most recent logged action on each action tile" --dry-run',
  "02-nl-preview": "Preview what the SDLC pipeline would do for 'After an action is logged, show a confirmation snackbar with an Undo action that removes the just-logged entry.' --dry-run",
  "03-hotfix-recipe": '"Fix crash when the actions list is empty" --workflow=hotfix --dry-run',
  "04-nl-budget-docs-only": "Would the docs-only SDLC workflow for 'Document the growth log screen' fit under its cost cap? --dry-run",
  "06-forced-cyrillic": '"Додати темну тему в налаштуваннях" --stack=vanilla --dry-run',
  "09-nl-unknown-recipe-warn": "Run the mobile-release workflow for 'Show a weekly summary on the growth screen'. --dry-run",
  "12-goal-dry-run-reviewed-recipe": '"Show the time of the most recent logged action on each action tile" --policy=goal --dry-run',
};

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  return m ? { meta: YAML.parse(m[1]) ?? {}, body: m[2].trim() } : { meta: {}, body: text.trim() };
}

/** Every `values` regex grader in the suite, from graders/values.md or an inline case.yaml grader. */
function pinnedGraders() {
  const out = [];
  for (const name of readdirSync(EVALS).sort()) {
    const dir = join(EVALS, name);
    const file = join(dir, "graders", "values.md");
    if (existsSync(file)) {
      const { meta, body } = frontmatter(readFileSync(file, "utf8"));
      if (meta.type === "regex") out.push({ name, dir, pattern: body, flags: meta.flags ?? "" });
    }
    const caseFile = join(dir, "case.yaml");
    if (existsSync(caseFile)) {
      for (const g of YAML.parse(readFileSync(caseFile, "utf8"))?.graders ?? []) {
        if (g?.type === "regex" && g.name === "values") out.push({ name, dir, pattern: g.pattern, flags: g.flags ?? "" });
      }
    }
  }
  return out;
}

function caseMeta(dir) {
  const caseFile = join(dir, "case.yaml");
  return existsSync(caseFile) ? YAML.parse(readFileSync(caseFile, "utf8")) ?? {} : {};
}

/** The resolver's interactive dry-run print, in a fresh workspace with only sdlc path-loaded. */
function dryRun(name, dir) {
  const box = mkdtempSync(join(tmpdir(), "sdlc-eval-values-"));
  try {
    const ws = join(box, "ws");
    mkdirSync(ws);
    mkdirSync(join(box, "cfg"));
    mkdirSync(join(box, "home"));
    const scaffold = caseMeta(dir).context?.scaffold_script;
    if (scaffold) execFileSync("bash", [join(dir, scaffold)], { cwd: ws, stdio: "ignore" });
    const env = { ...process.env, HOME: join(box, "home"), CLAUDE_CONFIG_DIR: join(box, "cfg"), CLAUDE_PLUGIN_ROOT: SDLC };
    delete env.SDLC_NONINTERACTIVE;
    return execFileSync("node", [CLI, "plan", "--dry-run", ARGS[name]], {
      cwd: ws, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

test("every case with a pinned values grader has its resolver arguments here", () => {
  const pinned = [...new Set(pinnedGraders().map((g) => g.name))];
  assert.ok(pinned.length > 0, "found no values graders: the suite layout changed");
  assert.deepEqual(pinned, Object.keys(ARGS).sort());
});

for (const g of pinnedGraders()) {
  test(`${g.name}: the values grader matches what the resolver prints today`, () => {
    if (!(g.name in ARGS)) return;
    const out = dryRun(g.name, g.dir);
    assert.match(out, /DRY RUN/, "the resolver did not print a dry-run preview");
    assert.match(out, new RegExp(g.pattern, g.flags),
      `pinned figures drifted from the resolver: update ${g.name}'s values grader to the preview below\n${out}`);
  });
}
