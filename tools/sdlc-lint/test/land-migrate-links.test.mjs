import { test } from "node:test";
import assert from "node:assert/strict";
import { pathMapper, rewriteLinks } from "../../../plugins/sdlc/tools/land/links.mjs";

const OLD = [
  "sdlc/_moc-sdlc.md",
  "sdlc/plans/_index.md",
  "sdlc/plans/_journal.md",
  "sdlc/plans/_briefs/blank-photo.md",
  "sdlc/plans/g4h-slow-answer/01-debugging.md",
  "sdlc/plans/g4h-slow-answer/06-device-verification.md",
  "sdlc/plans/g4h-slow-answer/device/screen a.webp",
  "sdlc/plans/offline-regression/regression-report.md",
  "sdlc/plans/chat-cards/02-dev.md",
  "screens/ChatScreen.md",
  "modules/model.md",
  "audit/2026-11-16-direct-call/briefs.md",
];
const ENTRIES = [
  { from: "sdlc/plans/g4h-slow-answer", to: "sdlc/runs/2026-10-01-g4h-slow-answer" },
  { from: "sdlc/plans/offline-regression", to: "sdlc/runs/2026-09-02-offline-regression" },
  { from: "sdlc/plans/chat-cards", to: "sdlc/runs/2026-11-05-chat-cards" },
  { from: "sdlc/plans/_index.md", to: "sdlc/_index.md" },
  { from: "sdlc/plans/_briefs", to: "sdlc/_briefs" },
  { from: "sdlc/plans/_journal.md", to: "sdlc/_journal.md" },
];
const ctx = (file) => ({ file, map: pathMapper(ENTRIES), oldFiles: new Set(OLD), source: "sdlc/plans", archive: "sdlc/runs", docsPath: ".obsidian-vault" });
const rw = (file, text) => rewriteLinks(text, ctx(file));

test("pathMapper maps a path at or below an entry, longest entry first, and nothing else", () => {
  const map = pathMapper([...ENTRIES, { from: "sdlc/plans/g4h-slow-answer/device", to: "x/device" }]);
  assert.equal(map("sdlc/plans/g4h-slow-answer"), "sdlc/runs/2026-10-01-g4h-slow-answer");
  assert.equal(map("sdlc/plans/g4h-slow-answer/01-debugging.md"), "sdlc/runs/2026-10-01-g4h-slow-answer/01-debugging.md");
  assert.equal(map("sdlc/plans/g4h-slow-answer/device/a.webp"), "x/device/a.webp");
  assert.equal(map("sdlc/plans/g4h-slow-answer-2/x.md"), null, "a prefix match must end at a path boundary");
  assert.equal(map("modules/model.md"), null);
});

test("vault-root wikilinks keep their alias, heading, block and embed form", () => {
  const r = rw("screens/ChatScreen.md", [
    "See [[sdlc/plans/offline-regression/regression-report]].",
    "Also [[sdlc/plans/offline-regression/regression-report#Root cause|the report]] and [[sdlc/plans/g4h-slow-answer/01-debugging#^b1]].",
    "![[sdlc/plans/g4h-slow-answer/device/screen a.webp]]",
    "| [[sdlc/plans/chat-cards/02-dev\\|dev]] |",
  ].join("\n"));
  assert.equal(r.text, [
    "See [[sdlc/runs/2026-09-02-offline-regression/regression-report]].",
    "Also [[sdlc/runs/2026-09-02-offline-regression/regression-report#Root cause|the report]] and [[sdlc/runs/2026-10-01-g4h-slow-answer/01-debugging#^b1]].",
    "![[sdlc/runs/2026-10-01-g4h-slow-answer/device/screen a.webp]]",
    "| [[sdlc/runs/2026-11-05-chat-cards/02-dev\\|dev]] |",
  ].join("\n"));
  assert.equal(r.rewritten, 5);
  assert.deepEqual(r.unresolved, []);
});

test("basename wikilinks and links outside the source are left alone", () => {
  const text = "[[03-review]] [[modules/model]] [[sdlc/_moc-sdlc]] [x](../modules/model.md)";
  assert.deepEqual(rw("screens/ChatScreen.md", text), { text, rewritten: 0, unresolved: [], layout: false });
});

test("relative markdown links into the source are recomputed from the file, keeping a trailing slash and an anchor", () => {
  const r = rw("sdlc/_moc-sdlc.md", [
    "| [chat-cards](plans/chat-cards/) | x |",
    "- [Plans index](plans/_index.md) and [conventions](plans/_index.md#artifact-conventions)",
    "- [Run journal](plans/_journal.md)",
    "- [`plans/`](plans/)",
  ].join("\n"));
  assert.equal(r.text, [
    "| [chat-cards](runs/2026-11-05-chat-cards/) | x |",
    "- [Plans index](_index.md) and [conventions](_index.md#artifact-conventions)",
    "- [Run journal](_journal.md)",
    "- [`plans/`](plans/)",
  ].join("\n"));
  assert.equal(r.rewritten, 4);
  assert.deepEqual(r.unresolved, [{ target: "plans/" }]);
});

test("a moved file's own relative links follow it: siblings stay, the rest is recomputed from the new place", () => {
  const r = rw("sdlc/plans/_index.md", "[chat-cards](chat-cards/) · [journal](_journal.md) · [moc](../_moc-sdlc.md) · [b](_briefs/blank-photo.md)");
  assert.equal(r.text, "[chat-cards](runs/2026-11-05-chat-cards/) · [journal](_journal.md) · [moc](_moc-sdlc.md) · [b](_briefs/blank-photo.md)");
  const inRun = rw("sdlc/plans/g4h-slow-answer/06-device-verification.md", "[dbg](01-debugging.md) [img](device/screen%20a.webp) [other](../chat-cards/02-dev.md)");
  assert.equal(inRun.text, "[dbg](01-debugging.md) [img](device/screen%20a.webp) [other](../2026-11-05-chat-cards/02-dev.md)");
  assert.equal(inRun.rewritten, 1);
});

test("a vault-root markdown link stays vault-root; urls, anchors and fenced code are never touched", () => {
  const text = [
    "[r](sdlc/plans/offline-regression/regression-report.md) [w](https://x.dev/sdlc/plans/a) [h](#sdlc/plans)",
    "```",
    "[[sdlc/plans/chat-cards/02-dev]] `sdlc/plans/chat-cards/02-dev.md`",
    "```",
  ].join("\n");
  const r = rw("modules/model.md", text);
  assert.equal(r.text, text.replace("sdlc/plans/offline-regression/regression-report.md", "sdlc/runs/2026-09-02-offline-regression/regression-report.md"));
  assert.equal(r.rewritten, 1);
});

test("vault paths in inline code are rewritten; docs/plans paths and the old folder itself are not", () => {
  const r = rw("audit/2026-11-16-direct-call/briefs.md", [
    "Evidence: `sdlc/plans/g4h-slow-answer/06-device-verification.md` and `sdlc/plans/g4h-slow-answer/`.",
    "Code view: `.obsidian-vault/sdlc/plans/g4h-slow-answer/device/screen a.webp` (from the code repo).",
    "Historic: `docs/plans/g4h-slow-answer/01-debugging.md`.",
    "Layout: `sdlc/plans/` and `../.obsidian-vault/sdlc/plans` and `sdlc/plans/*`.",
  ].join("\n"));
  assert.equal(r.text, [
    "Evidence: `sdlc/runs/2026-10-01-g4h-slow-answer/06-device-verification.md` and `sdlc/runs/2026-10-01-g4h-slow-answer/`.",
    "Code view: `.obsidian-vault/sdlc/runs/2026-10-01-g4h-slow-answer/device/screen a.webp` (from the code repo).",
    "Historic: `docs/plans/g4h-slow-answer/01-debugging.md`.",
    "Layout: `sdlc/plans/` and `../.obsidian-vault/sdlc/plans` and `sdlc/plans/*`.",
  ].join("\n"));
  assert.equal(r.rewritten, 3);
  assert.equal(r.unresolved.length, 3);
});

test("a link into the source whose target never existed is left as it is and reported", () => {
  const text = "[[sdlc/plans/gone-run/report]] [x](plans/chat-cards/missing.md) `sdlc/plans/gone-run/a.md`";
  const r = rw("sdlc/_moc-sdlc.md", text);
  assert.equal(r.text, text);
  assert.deepEqual(r.unresolved.map((u) => u.target), ["sdlc/plans/gone-run/report", "plans/chat-cards/missing.md", "sdlc/plans/gone-run/a.md"]);
});

test("layout flags a file that refers to the old folder itself, the sign of a hand-kept description of the legacy layout", () => {
  assert.equal(rw("sdlc/_moc-sdlc.md", "The runs live under [`plans/`](plans/).").layout, true);
  assert.equal(rw("general/overview.md", "Runs were in `sdlc/plans/`.").layout, true);
  assert.equal(rw("modules/ads.md", "[a](../sdlc/plans/chat-cards/) [b](../sdlc/plans/g4h-slow-answer/) `sdlc/plans/chat-cards/02-dev.md`").layout, false);
});
