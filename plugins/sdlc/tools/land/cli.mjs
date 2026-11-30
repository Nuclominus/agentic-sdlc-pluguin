#!/usr/bin/env node
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
export const VERBS = {
  setup: "setup.mjs",
  mark: "mark.mjs",
  land: "land.mjs",
  status: "status.mjs",
  abandon: "retire.mjs",
  cleanup: "retire.mjs",
  doctor: "doctor.mjs",
};

const args = process.argv.slice(2);
const json = args.includes("--json");
const verb = args[0];

function fail(msg) {
  if (json) console.log(JSON.stringify({ error: msg }));
  else console.error(msg);
  return 1;
}

let code;
if (!verb || verb.startsWith("--") || !Object.hasOwn(VERBS, verb)) {
  console.error(`usage: cli.mjs <${Object.keys(VERBS).join("|")}> [args…] [--json]`);
  code = 2;
} else {
  try {
    const mod = await import(pathToFileURL(join(here, VERBS[verb])).href);
    const rest = args.slice(1).filter((a) => a !== "--json");
    const out = await mod.run(verb === "abandon" || verb === "cleanup" ? [verb, ...rest] : rest, { cwd: process.cwd(), json });
    if (json) console.log(JSON.stringify(out.result));
    else if (out.text) console.log(out.text);
    else if (out.result?.error) console.error(out.result.error);
    code = out.code;
  } catch (e) {
    code = fail(e?.message ?? String(e));
  }
}
process.exit(code);
