#!/usr/bin/env node
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
export const VERBS = {
  setup: "setup.mjs",
  mark: "mark.mjs",
  land: "land.mjs",
  status: "status.mjs",
  abandon: "retire.mjs",
  cleanup: "retire.mjs",
  doctor: "doctor.mjs",
  archive: "archive.mjs",
  "migrate-runs": "migrate-runs.mjs",
};

export function render(out, json) {
  const o = out ?? {};
  const code = Number.isInteger(o.code) ? o.code : 1;
  if (json) return { code, stdout: JSON.stringify(o.result ?? {}), stderr: "" };
  if (o.text) return { code, stdout: o.text, stderr: "" };
  return { code, stdout: "", stderr: o.result?.error ?? "" };
}

async function main() {
  const all = process.argv.slice(2);
  const json = all.includes("--json");
  const args = all.filter((a) => a !== "--json");
  const vi = args.findIndex((a) => !a.startsWith("--"));
  const verb = vi < 0 ? undefined : args[vi];
  const fail = (msg) => {
    if (json) console.log(JSON.stringify({ error: msg }));
    else console.error(msg);
    return 1;
  };

  if (!verb || !Object.hasOwn(VERBS, verb)) {
    const usage = `usage: cli.mjs <${Object.keys(VERBS).join("|")}> [args…] [--json]  (flags that take a value must come after the verb)`;
    console.error(usage);
    if (json) console.log(JSON.stringify({ error: "usage", usage }));
    return 2;
  }
  try {
    const mod = await import(pathToFileURL(join(here, VERBS[verb])).href);
    const rest = args.filter((_, i) => i !== vi);
    const r = render(await mod.run(rest, { cwd: process.cwd(), json, verb }), json);
    if (r.stdout) console.log(r.stdout);
    if (r.stderr) console.error(r.stderr);
    return r.code;
  } catch (e) {
    return fail(e?.message ?? String(e));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
