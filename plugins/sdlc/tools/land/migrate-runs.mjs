import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runGit, isDirIgnored, NON_INTERACTIVE, NON_INTERACTIVE_CLONE } from "./git.mjs";
import { acquireLock } from "./lock.mjs";
import { Refusal, LockBusy } from "./errors.mjs";
import { StepFailed, integrationOf, prepareDocsIntegration } from "./landing-steps.mjs";
import { ARCHIVE_WAIT_SEC, RUN_RECORD, ISO_DATE, SLUG_SAFE, commitAndPush, ensureJournal, guardPath, hiddenPath, ignoreRules, load, renderRunMd, safeReset } from "./archive.mjs";
import { existsIn, pathMapper, rewriteLinks } from "./links.mjs";

const JOURNAL = "_journal.md";
const ENTRY = /^## (\d{4}-\d{2}-\d{2}) (?:·|-) (\S+)\s*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SEGMENT = /^(?!-)[A-Za-z0-9._-]+$/;
const LOCK_BRANCH = "migrate-runs";
const SYMLINK_MESSAGE = "chore: replace the committed docs/plans symlink with a git-ignored directory";
export const MIGRATE_CLI = `node "${fileURLToPath(new URL("./cli.mjs", import.meta.url))}" migrate-runs`;

const refuse = (msg) => new Refusal(msg);
const today = () => new Date().toISOString().slice(0, 10);

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const inside = (base, p) => resolve(p).startsWith(resolve(base) + sep);
function contained(base, rel) {
  const p = join(base, rel);
  if (!inside(base, p)) throw refuse(`refusing a path outside ${base}: ${rel}`);
  return p;
}
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

function docsDir(raw, cfg, label) {
  const s = String(raw ?? "").trim().replaceAll("\\", "/");
  const bad = (why) => refuse(`${label} '${raw}' ${why}`);
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.split("/").includes("..")) throw bad("must be a relative directory inside the docs repo, without '..'");
  const n = posix.normalize(s).replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!n || n === "." || !n.split("/").every((seg) => SEGMENT.test(seg) && seg !== "." && seg !== "..")) {
    throw bad("must name a directory inside the docs repo (letters, digits, '.', '_', '-'; no segment starting with '-')");
  }
  const archive = cfg.runsArchive;
  if (n === archive || n.startsWith(`${archive}/`)) throw bad(`is the run archive (${archive}) or inside it`);
  if (n === posix.dirname(archive)) throw bad(`is the run archive's parent, which holds the archive's ${JOURNAL} note`);
  return n;
}

const trackedLink = (ctx) => /^120000 /.test(runGit(["ls-files", "-s", "--", "docs/plans"], { cwd: ctx.mainRoot }).stdout);

function detect(ctx, cfg) {
  const link = join(ctx.mainRoot, "docs", "plans");
  if (!isLink(link)) return null;
  const docsRoot = real(join(ctx.mainRoot, cfg.path));
  let target;
  try {
    target = realpathSync(link);
  } catch {
    target = resolve(dirname(link), readlinkSync(link));
  }
  if (resolve(target) === resolve(docsRoot)) {
    throw refuse(`docs/plans points at the docs repo root (${cfg.path}), not at a directory of runs; pass --from <dir in the docs repo>`);
  }
  if (!inside(docsRoot, target)) {
    throw refuse(`docs/plans resolves to ${target}, outside the docs repo at ${cfg.path}; pass --from <dir in the docs repo>`);
  }
  return docsDir(relative(docsRoot, target).split(sep).join("/"), cfg, "docs/plans target");
}

function treeReader(repo, ref) {
  const list = (dir) => {
    const r = runGit(["ls-tree", "-z", ref, "--", `${dir}/`], { cwd: repo });
    if (r.code !== 0) return [];
    return r.stdout.split("\0").filter(Boolean).map((line) => {
      const [meta, path] = line.split("\t");
      const [mode, type] = meta.split(" ");
      return { mode, type, name: posix.basename(path) };
    });
  };
  const read = (path) => {
    const r = runGit(["show", `${ref}:${path}`], { cwd: repo });
    return r.code === 0 ? r.stdout : null;
  };
  const date = (path) => {
    const r = runGit(["log", "--format=%cs", ref, "--", path], { cwd: repo });
    const oldest = r.code === 0 ? r.stdout.split("\n").filter(Boolean).at(-1) : null;
    return oldest && DAY.test(oldest) ? oldest : null;
  };
  let all = null;
  const tree = () => {
    if (all) return all;
    const r = runGit(["ls-tree", "-r", "-z", ref], { cwd: repo });
    all = r.code !== 0 ? [] : r.stdout.split("\0").filter(Boolean).map((line) => {
      const [meta, path] = line.split("\t");
      return { mode: meta.split(" ")[0], path };
    });
    return all;
  };
  const grep = (needles) => {
    const r = runGit(["grep", "-l", "-z", "-I", "-F", ...needles.flatMap((n) => ["-e", n]), ref, "--", "*.md"], { cwd: repo });
    return r.code !== 0 ? [] : r.stdout.split("\0").filter(Boolean).map((p) => p.slice(ref.length + 1));
  };
  // A note that is not valid UTF-8 comes back as null: rewriting it would corrupt its bytes.
  const readMany = (paths) => {
    const out = new Map();
    if (!paths.length) return out;
    const r = spawnSync("git", ["cat-file", "--batch"], { cwd: repo, input: paths.map((p) => `${ref}:${p}\n`).join(""), maxBuffer: 1 << 30 });
    if (r.error || r.status !== 0) throw refuse(`reading the notes to rewrite their links failed (git cat-file --batch): ${r.error?.message ?? r.stderr?.toString().trim()}`);
    const buf = r.stdout;
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    let at = 0;
    for (const p of paths) {
      const nl = buf.indexOf(10, at);
      if (nl < 0) throw refuse(`git cat-file --batch returned fewer objects than asked for; stopped at ${p}`);
      const head = buf.subarray(at, nl).toString("utf8").split(" ");
      at = nl + 1;
      if (head[1] !== "blob") continue;
      const size = Number(head[2]);
      let text = null;
      try {
        text = utf8.decode(buf.subarray(at, at + size));
      } catch {}
      out.set(p, text);
      at += size + 1;
    }
    return out;
  };
  return { list, read, date, tree, grep, readMany };
}

// Anything outside a parsed entry after the header counts as unparsed, so the journal is kept.
function parseJournal(text) {
  const bySlug = new Map();
  let cur = null;
  let header = true;
  let unparsed = 0;
  let headerText = 0;
  const close = () => {
    if (!cur) return;
    if (!bySlug.has(cur.slug)) bySlug.set(cur.slug, []);
    bySlug.get(cur.slug).push({ date: cur.date, body: cur.lines.join("\n").trim() });
    cur = null;
  };
  for (const line of String(text ?? "").split("\n")) {
    const m = ENTRY.exec(line);
    if (m) {
      close();
      header = false;
      cur = { date: m[1], slug: m[2], lines: [] };
    } else if (line.trim() === "---") {
      close();
      header = false;
    } else if (/^## /.test(line) || (!header && /^# /.test(line))) {
      close();
      header = false;
      unparsed += 1;
    } else if (cur) cur.lines.push(line);
    else if (!header && line.trim()) unparsed += 1;
    else if (header && line.trim() && !/^# /.test(line)) headerText += 1;
  }
  close();
  if (!bySlug.size) unparsed += headerText;
  return { bySlug, unparsed };
}

const foldNote = (note, entries) =>
  [String(note ?? "").trim(), ...entries.map((e) => `## Journal ${e.date}\n\n${e.body}`)].filter(Boolean).join("\n\n");

const isArtifact = (f) => f.type === "blob" && f.mode !== "120000" && RUN_RECORD.test(f.name);

function planMoves(reader, cfg, source) {
  const archive = cfg.runsArchive;
  const entries = reader.list(source);
  const taken = new Set(reader.list(archive).map((e) => e.name));
  const jText = entries.some((e) => e.type === "blob" && e.name === JOURNAL) ? reader.read(`${source}/${JOURNAL}`) : null;
  const { bySlug: journal, unparsed } = parseJournal(jText);
  const moves = [];
  const skipped = [];
  const leftovers = [];
  for (const e of entries) {
    const rel = posix.join(source, e.name);
    if (e.type !== "tree") {
      if (e.name !== JOURNAL) leftovers.push(rel);
      continue;
    }
    if (rel === archive || archive.startsWith(`${rel}/`)) continue;
    if (!SLUG_SAFE.test(e.name)) {
      skipped.push({ path: rel, reason: "directory name is not a run slug" });
      continue;
    }
    const files = reader.list(rel);
    const artifacts = files.filter(isArtifact).map((f) => f.name);
    if (!artifacts.length) {
      skipped.push({ path: rel, reason: "no run records (*.md, *.json)" });
      continue;
    }
    let telemetry = null;
    if (artifacts.includes("_telemetry.json")) {
      try {
        const v = JSON.parse(reader.read(`${rel}/_telemetry.json`));
        if (v && typeof v === "object" && !Array.isArray(v)) telemetry = v;
      } catch {}
    }
    let date = null;
    let dateSource = "telemetry";
    if (typeof telemetry?.started_at === "string" && ISO_DATE.test(telemetry.started_at)) date = telemetry.started_at.slice(0, 10);
    else {
      date = reader.date(rel);
      dateSource = date ? "commit" : "today";
      date ??= today();
    }
    const base = `${date}-${e.name}`;
    let name = base;
    for (let n = 2; taken.has(name); n += 1) name = `${base}.${n}`;
    taken.add(name);
    const found = journal.get(e.name) ?? [];
    const note = artifacts.includes("_note.md") ? reader.read(`${rel}/_note.md`) : null;
    const listed = reader.tree().filter((f) => f.path.startsWith(`${rel}/`) && f.mode !== "120000")
      .map((f) => f.path.slice(rel.length + 1)).filter((f) => !hiddenPath(f));
    moves.push({
      from: rel, to: posix.join(archive, name), slug: e.name, date, date_source: dateSource,
      journal_entries: found.length, entries: files.map((f) => f.name),
      telemetry, note: foldNote(note, found), artifacts: listed,
    });
  }
  const unmatched = [...journal.keys()].filter((s) => !moves.some((m) => m.slug === s));
  const journalAction = jText === null ? null : unmatched.length || unparsed ? "keep" : "remove";
  const rest = [...skipped.map((x) => x.path), ...leftovers, ...(journalAction === "keep" ? [`${source}/${JOURNAL}`] : [])].sort();
  return {
    moves, skipped, leftovers, relocations: relocate(reader, cfg, source, rest),
    journal: jText === null ? null : { path: `${source}/${JOURNAL}`, action: journalAction, unmatched, unparsed },
  };
}

const journalRel = (cfg) => posix.join(posix.dirname(cfg.runsArchive), JOURNAL);

// Everything in the legacy dir that is not a run moves beside the archive, so the dir itself disappears.
function relocate(reader, cfg, source, paths) {
  const parent = posix.dirname(cfg.runsArchive);
  const home = parent === "." ? "" : parent;
  if (home === source || home.startsWith(`${source}/`)) return [];
  const taken = new Set(reader.list(home || ".").map((e) => posix.join(home, e.name)));
  taken.add(cfg.runsArchive);
  taken.add(journalRel(cfg));
  const out = [];
  for (const from of paths) {
    const name = posix.basename(from);
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    let to = posix.join(home, name);
    for (let n = 1; taken.has(to); n += 1) to = posix.join(home, `${stem}-legacy${n > 1 ? `-${n}` : ""}${ext}`);
    taken.add(to);
    out.push({ from, to });
  }
  return out;
}

// A partial wikilink starts at any directory under the source (`[[add-billing/01-analysis]]`, `[[assets/flow.txt]]`), so the source name alone misses it.
function needles(tree, source) {
  const out = new Set([posix.basename(source)]);
  for (const f of tree) {
    if (!f.path.startsWith(`${source}/`)) continue;
    const segs = f.path.slice(source.length + 1).split("/").slice(0, -1);
    for (const d of segs) out.add(`${d}/`);
  }
  return [...out].sort();
}

// A deep stand-in root keeps a target that climbs out of the docs repo exact.
const ROOT = `/${Array(64).fill("r").join("/")}`;

// Only a target under the source moves, so only there can a missing one be told apart from an untracked one.
function retarget(reader, links, map, oldFiles, source, generated) {
  const symlinks = [];
  const unresolved = [];
  for (const [path, text] of reader.readMany([...links].filter((p) => !generated.has(p)).sort())) {
    if (text === null || !text || text.startsWith("/")) continue;
    const old = posix.normalize(posix.join(posix.dirname(path), text)).replace(/\/+$/, "");
    const at = map(path) ?? path;
    if (old === source || (old.startsWith(`${source}/`) && !existsIn(oldFiles, old))) {
      unresolved.push({ path: at, target: text });
      continue;
    }
    const to = map(old) ?? old;
    if (at === path && to === old) continue;
    const next = posix.relative(posix.join(ROOT, posix.dirname(at)), posix.join(ROOT, to)) || ".";
    if (next !== text.replace(/\/+$/, "")) symlinks.push({ path: at, from: text, to: next });
  }
  return { symlinks, unresolved };
}

// Plans every link rewrite from the pre-migration tree, so a dry run and --apply print the same plan.
function planLinks(reader, cfg, source, plan) {
  const entries = [
    ...plan.moves.map((m) => ({ from: m.from, to: m.to })),
    ...plan.relocations,
    ...(plan.journal?.action === "remove" ? [{ from: plan.journal.path, to: journalRel(cfg) }] : []),
  ];
  const map = pathMapper(entries);
  const tree = reader.tree();
  const oldFiles = new Set(tree.map((f) => f.path));
  const links = new Set(tree.filter((f) => f.mode === "120000").map((f) => f.path));
  const candidates = new Set([
    ...tree.filter((f) => f.path.startsWith(`${source}/`) && f.path.endsWith(".md")).map((f) => f.path),
    ...reader.grep(needles(tree, source)),
  ].filter((f) => !links.has(f)));
  // Generated in this commit: the legacy copy's rewritten text must never land on top of them.
  const generated = new Set([
    ...plan.moves.map((m) => `${m.from}/run.md`),
    ...(plan.journal?.action === "remove" ? [plan.journal.path] : []),
  ]);
  const texts = reader.readMany([...candidates].filter((f) => !generated.has(f)).sort());
  const files = [];
  const unresolved = [];
  const hints = [];
  const undecodable = [];
  const runDirs = plan.moves.map((m) => m.to);
  const moved = retarget(reader, links, map, oldFiles, source, generated);
  unresolved.push(...moved.unresolved);
  for (const [file, text] of texts) {
    if (text === null) {
      undecodable.push(map(file) ?? file);
      continue;
    }
    const r = rewriteLinks(text, { file, map, oldFiles, source, docsPath: cfg.path });
    const to = map(file) ?? file;
    const inRun = runDirs.some((d) => to.startsWith(`${d}/`));
    for (const u of r.unresolved) unresolved.push({ path: to, target: u.target });
    if (!inRun && (r.layout || plan.relocations.some((x) => x.to === to))) hints.push(to);
    if (r.rewritten) files.push({ from: file, path: to, rewritten: r.rewritten, text: r.text });
  }
  return { files, unresolved, hints: [...new Set(hints)].sort(), undecodable, symlinks: moved.symlinks };
}

const publicMove = ({ telemetry, note, artifacts, ...m }) => m;
const publicLinks = (l) => ({ files: l.files.map(({ path, rewritten }) => ({ path, rewritten })), unresolved: l.unresolved, hints: l.hints, undecodable: l.undecodable, symlinks: l.symlinks });

function codeRefs(ctx, cfg, source) {
  const r = runGit(["grep", "-c", "-I", "-F", "-e", `${cfg.path}/${source}`, "--", ".", ":(exclude)docs/plans"], { cwd: ctx.mainRoot });
  if (r.code !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((line) => {
    const i = line.lastIndexOf(":");
    return { path: line.slice(0, i), count: Number(line.slice(i + 1)) };
  });
}

function unpublished(docsRoot, source, reader) {
  const dir = join(docsRoot, source);
  if (!inside(docsRoot, dir)) return [];
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && SLUG_SAFE.test(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
  const known = new Set(reader.list(source).map((e) => e.name));
  return names.filter((n) => !known.has(n) && !reader.date(posix.join(source, n))).map((n) => posix.join(source, n)).sort();
}

const currentBranch = (cwd) => {
  const r = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  return r.code === 0 && r.stdout ? r.stdout : null;
};

function codeRepoPlan(ctx, tracked) {
  if (!tracked) return { action: isLink(join(ctx.mainRoot, "docs", "plans")) ? "untracked-symlink" : "none" };
  const branch = currentBranch(ctx.mainRoot);
  if (!branch) return { action: "blocked", branch: null, reason: "the main checkout has a detached HEAD" };
  const staged = runGit(["--no-optional-locks", "diff", "--cached", "--quiet", "--ignore-submodules=none"], { cwd: ctx.mainRoot });
  if (staged.code !== 0) return { action: "blocked", branch, reason: "the main checkout has staged changes" };
  const dirty = runGit(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"], { cwd: ctx.mainRoot });
  if (dirty.code !== 0 || dirty.stdout) return { action: "blocked", branch, reason: "the main checkout has uncommitted changes" };
  return { action: "remove-symlink", branch };
}

function removeSymlink(ctx) {
  const root = ctx.mainRoot;
  const link = join(root, "docs", "plans");
  const gi = join(root, ".gitignore");
  const prior = existsSync(gi) ? readFileSync(gi, "utf8") : null;
  const target = isLink(link) ? readlinkSync(link) : null;
  const undo = () => {
    for (const p of ["docs/plans", ".gitignore"]) runGit(["reset", "-q", "--", p], { cwd: root });
    if (prior === null) rmSync(gi, { force: true });
    else writeFileSync(gi, prior);
    if (target !== null && !existsSync(link) && !isLink(link)) symlinkSync(target, link);
  };
  const step = (args) => {
    const r = runGit(args, { cwd: root, ...NON_INTERACTIVE_CLONE });
    if (r.code !== 0) {
      undo();
      throw refuse(`removing the committed docs/plans symlink failed: ${r.stderr || r.stdout}`);
    }
    return r.stdout;
  };
  const paths = ["docs/plans"];
  step(["rm", "--cached", "-q", "--", "docs/plans"]);
  if (target !== null) unlinkSync(link);
  if (!isDirIgnored(root, "docs/plans")) {
    writeFileSync(gi, `${prior ?? ""}${prior && !prior.endsWith("\n") ? "\n" : ""}/docs/plans/\n`);
    step(["add", "--", ".gitignore"]);
    paths.push(".gitignore");
  }
  step(["commit", "-q", "-m", SYMLINK_MESSAGE, "--", ...paths]);
  return step(["rev-parse", "HEAD"]);
}

function submodulePaths(mainRoot) {
  const r = runGit(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: mainRoot });
  if (r.code !== 0) return [];
  const out = [];
  for (const line of r.stdout.split("\n")) {
    const p = /^submodule\..+\.path\s+(.*)$/.exec(line.trim())?.[1];
    const n = p && posix.normalize(p).replace(/\/+$/, "");
    if (n && !n.startsWith("/") && !n.split("/").includes("..") && n.split("/").every((s) => SEGMENT.test(s))) out.push(n);
  }
  return out;
}

function worktreePlan(ctx, cfg, source, reader) {
  const subs = submodulePaths(ctx.mainRoot);
  const replace = [];
  const skipped = [];
  const wl = runGit(["worktree", "list", "--porcelain"], { cwd: ctx.mainRoot });
  if (wl.code !== 0 || !subs.length) return { replace, skipped };
  const main = real(ctx.mainRoot);
  const integ = real(join(ctx.mainRoot, cfg.worktreesDir, "_integration"));
  for (const block of wl.stdout.split(/\n\n+/)) {
    const line = block.split("\n").find((l) => l.startsWith("worktree "));
    if (!line) continue;
    const wt = line.slice("worktree ".length);
    if (!existsSync(wt) || real(wt) === main || real(wt) === integ) continue;
    const paths = subs.filter((p) => isLink(join(wt, p)));
    if (!paths.length) continue;
    const dirty = runGit(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all", "--", ".", ...paths.map((p) => `:(exclude)${p}`)], { cwd: wt });
    const stranded = paths.includes(cfg.path) ? unpublished(real(join(wt, cfg.path)), source, reader) : [];
    if (dirty.code !== 0 || dirty.stdout) skipped.push({ worktree: wt, paths, reason: "uncommitted changes" });
    else if (stranded.length) skipped.push({ worktree: wt, paths, reason: `in-flight run files not on the docs main branch: ${stranded.join(", ")}` });
    else replace.push({ worktree: wt, paths });
  }
  return { replace, skipped };
}

function replaceLink(wt, p) {
  const link = contained(wt, p);
  if (!isLink(link)) return null;
  const target = readlinkSync(link);
  unlinkSync(link);
  const r = runGit(["submodule", "update", "--init", "--", p], { cwd: wt, ...NON_INTERACTIVE_CLONE });
  if (r.code === 0) return null;
  if (existsSync(link) && !isLink(link)) rmSync(link, { recursive: true, force: true });
  if (!existsSync(link) && !isLink(link)) symlinkSync(target, link);
  return r.stderr || r.stdout || "git submodule update failed";
}

function dryRef(ctx, cfg, warnings) {
  const docs = join(ctx.mainRoot, cfg.path);
  if (!existsSync(join(docs, ".git"))) {
    throw refuse(`the docs submodule at ${cfg.path} is not checked out in the main checkout; run git submodule update --init -- ${cfg.path}, then re-run`);
  }
  const ref = `refs/remotes/${cfg.remote}/${cfg.mainBranch}`;
  const f = runGit(["fetch", "-q", cfg.remote, `+refs/heads/${cfg.mainBranch}:${ref}`], { cwd: docs, ...NON_INTERACTIVE });
  if (f.code !== 0) {
    if (runGit(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: docs }).code !== 0) {
      throw refuse(`fetching ${cfg.remote}/${cfg.mainBranch} in ${cfg.path} failed and there is no earlier copy: ${f.stderr || f.stdout}`);
    }
    warnings.push(`fetching ${cfg.remote}/${cfg.mainBranch} failed; the dry run uses the last fetched copy`);
  }
  return { docs, ref };
}

export function migrateRuns({ cwd, from = null, apply = false, waitSec = ARCHIVE_WAIT_SEC }, seams = {}) {
  const { ctx, cfg } = load(cwd);
  const warnings = [...cfg.warnings];
  const source = from !== null ? docsDir(from, cfg, "--from") : detect(ctx, cfg);
  const result = {
    apply, source, docs_path: cfg.path, archive: cfg.runsArchive, noop: source === null,
    moves: [], skipped: [], leftovers: [], relocations: [], links: { files: [], unresolved: [], hints: [], undecodable: [], symlinks: [] }, code_refs: [], journal: null, unpublished: [],
    commit: null, pushed: false, code_repo: { action: "none" }, code_commit: null,
    worktrees: { replace: [], replaced: [], skipped: [], failed: [] }, errors: [], warnings,
  };
  if (source === null) return result;
  result.code_repo = codeRepoPlan(ctx, trackedLink(ctx));
  const take = (plan, reader, links) => {
    Object.assign(result, {
      moves: plan.moves.map(publicMove), skipped: plan.skipped, leftovers: plan.leftovers, relocations: plan.relocations,
      links: publicLinks(links), code_refs: codeRefs(ctx, cfg, source), journal: plan.journal,
    });
    result.unpublished = unpublished(join(ctx.mainRoot, cfg.path), source, reader);
    Object.assign(result.worktrees, worktreePlan(ctx, cfg, source, reader));
  };
  if (!apply) {
    const { docs, ref } = dryRef(ctx, cfg, warnings);
    const reader = treeReader(docs, ref);
    const plan = planMoves(reader, cfg, source);
    take(plan, reader, planLinks(reader, cfg, source, plan));
    return result;
  }
  if (result.code_repo.action === "blocked") {
    throw refuse(`cannot remove the committed docs/plans symlink: ${result.code_repo.reason}; commit or stash them, then re-run (nothing was changed)`);
  }
  const lock = acquireLock(ctx.commonDir, { branch: LOCK_BRANCH, waitSec });
  if (!lock.ok) throw new LockBusy(lock.holder);
  const I = integrationOf(ctx, cfg, LOCK_BRANCH);
  try {
    prepareDocsIntegration(I, NON_INTERACTIVE_CLONE);
    let reader = null;
    let plan = null;
    let links = null;
    const write = () => {
      reader = treeReader(I.docs, "HEAD");
      plan = planMoves(reader, cfg, source);
      links = planLinks(reader, cfg, source, plan);
      if (!plan.moves.length && !plan.relocations.length && plan.journal?.action !== "remove") return [];
      guardPath(I.docs, cfg.runsArchive);
      const ignored = ignoreRules(I.docs, plan.moves.map((m) => posix.join(m.to, "run.md")));
      if (ignored.size) {
        const [path, rule] = [...ignored][0];
        throw refuse(`the docs repo ignores ${path} (${rule}), so the migrated runs could not be committed with their run.md; remove that rule, then re-run (nothing was changed)`);
      }
      const archiveRoot = join(I.docs, cfg.runsArchive);
      const paths = [];
      for (const m of plan.moves) {
        contained(I.docs, m.from);
        const dest = contained(archiveRoot, posix.basename(m.to));
        if (existsSync(dest) || isLink(dest)) throw new StepFailed("migrate-move", `${m.to} already exists`);
        mkdirSync(dirname(dest), { recursive: true });
        const mv = runGit(["mv", "--", m.from, m.to], { cwd: I.docs });
        if (mv.code !== 0) throw new StepFailed("migrate-move", mv.stderr || mv.stdout || `git mv ${m.from} failed`);
        const runMd = contained(dest, "run.md");
        rmSync(runMd, { force: true });
        writeFileSync(runMd, renderRunMd(m.telemetry, { branch: null }, m.note, { slug: m.slug, date: m.date, status: "migrated", docsPath: cfg.path, artifacts: m.artifacts }));
        paths.push(m.to);
      }
      for (const x of plan.relocations) {
        contained(I.docs, x.from);
        const dest = contained(I.docs, x.to);
        if (existsSync(dest) || isLink(dest)) throw new StepFailed("migrate-move", `${x.to} already exists`);
        guardPath(I.docs, posix.dirname(x.to) === "." ? "" : posix.dirname(x.to));
        const mv = runGit(["mv", "--", x.from, x.to], { cwd: I.docs });
        if (mv.code !== 0) throw new StepFailed("migrate-move", mv.stderr || mv.stdout || `git mv ${x.from} failed`);
        paths.push(x.to);
      }
      if (plan.journal?.action === "remove") {
        rmSync(contained(I.docs, plan.journal.path), { force: true });
        paths.push(plan.journal.path);
      }
      for (const x of links.symlinks) {
        const file = contained(I.docs, x.path);
        if (!isLink(file)) continue;
        unlinkSync(file);
        symlinkSync(x.to, file);
        paths.push(x.path);
      }
      for (const f of links.files) {
        const file = contained(I.docs, f.path);
        if (isLink(file)) continue;
        writeFileSync(file, f.text);
        paths.push(f.path);
      }
      const journal = ensureJournal(I, cfg);
      if (journal) paths.push(journal);
      return paths;
    };
    const message = () => {
      const n = plan.moves.length;
      if (n) return `docs(runs): migrate ${n} legacy run${n === 1 ? "" : "s"} from ${source}`;
      return plan.relocations.length ? `docs(runs): move the rest of ${source} beside the run archive` : `docs(runs): fold ${source}/${JOURNAL} into the run archive`;
    };
    const out = commitAndPush(ctx, cfg, I, lock.raw, write, message, seams);
    result.commit = out.changed ? out.commit : null;
    result.pushed = out.changed;
    take(plan, reader, links);
  } catch (e) {
    safeReset(I, e);
    if (e instanceof Refusal) throw e;
    throw refuse(`docs migration failed, nothing was pushed or removed: ${e?.message ?? e}`);
  } finally {
    lock.release();
  }
  if (result.code_repo.action === "remove-symlink") {
    try {
      result.code_commit = removeSymlink(ctx);
    } catch (e) {
      result.errors.push(e.message);
    }
  }
  for (const w of result.worktrees.replace) {
    const failed = w.paths.map((p) => ({ path: p, error: replaceLink(w.worktree, p) })).filter((x) => x.error);
    if (failed.length) {
      for (const x of failed) {
        result.worktrees.failed.push({ worktree: w.worktree, path: x.path, error: x.error });
        result.errors.push(`replacing symlinked ${x.path} in ${w.worktree} failed (symlink restored): ${x.error}`);
      }
    } else result.worktrees.replaced.push(w);
  }
  return result;
}

const entries = (n) => `${n} journal entr${n === 1 ? "y" : "ies"}`;

export function describe(r) {
  const lines = [];
  const where = `${r.docs_path}/${r.source}`;
  const n = r.moves.length;
  lines.push(r.apply ? `migrated ${n} run${n === 1 ? "" : "s"} from ${where}` : `dry run: ${n} run${n === 1 ? "" : "s"} to migrate from ${where}`);
  for (const m of r.moves) {
    const extra = [`date from ${m.date_source}`];
    if (m.journal_entries) extra.push(`${entries(m.journal_entries)} folded`);
    extra.push(`whole directory: ${m.entries.join(", ")}`);
    lines.push(`move ${m.from} -> ${m.to} (${extra.join("; ")})`);
  }
  for (const s of r.skipped) lines.push(`skip ${s.path}: ${s.reason}`);
  if (r.journal?.action === "remove") lines.push(`remove ${r.journal.path} (every entry folded into a run.md)`);
  if (r.journal?.action === "keep") {
    const why = [];
    if (r.journal.unmatched.length) why.push(`entries without a run dir: ${r.journal.unmatched.join(", ")}`);
    if (r.journal.unparsed) why.push(`${r.journal.unparsed} line(s) outside a parsed '## <date> · <slug>' entry`);
    lines.push(`keep ${r.journal.path} (${why.join("; ")}); fold or delete those by hand`);
  }
  const relocated = new Set(r.relocations.map((x) => x.from));
  for (const x of r.relocations) lines.push(`move ${x.from} -> ${x.to} (not a run: kept beside the archive)`);
  for (const p of r.leftovers) if (!relocated.has(p)) lines.push(`leave ${p} in place`);
  const nLinks = r.links.files.reduce((a, f) => a + f.rewritten, 0);
  if (nLinks) lines.push(`rewrite ${nLinks} link${nLinks === 1 ? "" : "s"} in ${r.links.files.length} file${r.links.files.length === 1 ? "" : "s"} to the new paths`);
  for (const f of r.links.files) lines.push(`  ${f.path}: ${f.rewritten}`);
  for (const u of r.links.unresolved) lines.push(`unresolved: ${u.path} -> ${u.target} (no such file after the migration; left as written)`);
  for (const x of r.links.symlinks) lines.push(`retarget symlink ${x.path}: ${x.from} -> ${x.to}`);
  for (const p of r.links.undecodable) lines.push(`skip ${p}: not valid UTF-8, so its links were not rewritten; check them by hand`);
  for (const h of r.links.hints) lines.push(`hint: ${h} describes the legacy ${r.source} layout; update its prose by hand (ADR-0044 D34: the run list is the Dataview note in the journal)`);
  for (const c of r.code_refs) lines.push(`code repo: ${c.path} names ${r.docs_path}/${r.source} on ${c.count} line${c.count === 1 ? "" : "s"}; not changed`);
  for (const p of r.unpublished) lines.push(`warning: ${r.docs_path}/${p} is in the main checkout but not on the docs main branch; commit and push it there, then re-run, or it is not migrated`);
  if (r.apply) lines.push(r.pushed ? `pushed ${r.commit.slice(0, 12)} to the docs main branch` : "run archive unchanged");
  else if (n || r.relocations.length || r.journal?.action === "remove") lines.push("one commit on the docs main branch moves each run directory (git mv) and adds its run.md, moves the rest beside the archive, rewrites the links, then pushes");
  const c = r.code_repo;
  if (c.action === "remove-symlink") {
    lines.push(r.apply
      ? (r.code_commit ? `committed ${r.code_commit.slice(0, 12)} on ${c.branch}: removed the committed docs/plans symlink (local commit, not pushed: push it or open a PR)` : "the committed docs/plans symlink was not removed (see errors)")
      : `commit on ${c.branch} of the main checkout (local, not pushed): remove the committed docs/plans symlink`);
    lines.push("other branches keep their committed docs/plans symlink until they merge that commit");
  } else if (c.action === "blocked") lines.push(`cannot remove the committed docs/plans symlink: ${c.reason}; --apply refuses until it is clean`);
  else if (c.action === "untracked-symlink") lines.push("docs/plans in the main checkout is an untracked symlink: remove the docs/plans symlink by hand (rm docs/plans); migrate-runs never deletes it");
  const wts = r.worktrees;
  if (r.apply) for (const w of wts.replaced) lines.push(`replaced symlinked ${w.paths.join(", ")} in ${w.worktree} with a submodule checkout`);
  else for (const w of wts.replace) lines.push(`replace symlinked ${w.paths.join(", ")} in ${w.worktree} with a submodule checkout`);
  const manual = (wt, paths) => {
    const cmds = paths.map((p) => `rm "${join(wt, p)}" && git -C "${wt}" submodule update --init -- ${p}`).join("; ");
    return `by hand: ${cmds}; or re-run: migrate-runs --from ${r.source} --apply`;
  };
  for (const w of wts.skipped) lines.push(`skipped ${w.worktree}: ${w.reason} (symlinked ${w.paths.join(", ")} left in place; once resolved, ${manual(w.worktree, w.paths)})`);
  for (const w of wts.failed) lines.push(`failed ${w.worktree}: ${w.path} could not be checked out, symlink restored (${manual(w.worktree, [w.path])})`);
  for (const e of r.errors) lines.push(`error: ${e}`);
  if (!r.apply) lines.push("run migrate-runs --apply to make these changes");
  return lines;
}

// For doctor: a dry run, which may fetch the docs main ref and changes nothing else; null without a docs/plans symlink.
export function legacyRunLayout(cwd) {
  let r;
  try {
    r = migrateRuns({ cwd });
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return { message: `docs/plans is a symlink, the legacy run layout (D36), but the dry run failed: ${e.message}` };
  }
  if (r.noop) return null;
  const n = r.moves.length;
  const summary = describe(r).slice(1, -1).join("; ");
  return {
    message: `docs/plans is a symlink into the docs repo (${r.docs_path}/${r.source}), the legacy run layout (D36); pipeline runs halt until it is migrated. Dry run: ${n} run${n === 1 ? "" : "s"}: ${summary}`,
  };
}

export async function run(args, ctx) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: { apply: { type: "boolean" }, "dry-run": { type: "boolean" }, from: { type: "string" }, wait: { type: "string" } } });
  } catch (e) {
    return { code: 2, result: { error: e.message }, text: e.message };
  }
  const usage = "usage: migrate-runs [--from <dir in the docs repo>] [--dry-run | --apply] [--wait <sec>]  (default: dry run)";
  const { positionals, values } = parsed;
  const waitSec = values.wait === undefined ? ARCHIVE_WAIT_SEC : Number(values.wait);
  if (positionals.length || (values.apply && values["dry-run"]) || !Number.isFinite(waitSec) || waitSec < 0) {
    return { code: 2, result: { error: usage }, text: usage };
  }
  try {
    const r = migrateRuns({ cwd: ctx.cwd, from: values.from ?? null, apply: Boolean(values.apply), waitSec });
    const warn = r.warnings.map((w) => `warning: ${w}`);
    const body = r.noop
      ? ["nothing to migrate: docs/plans is not a symlink into the docs repo and no --from was given"]
      : describe(r);
    return { code: r.errors.length ? 1 : 0, result: r, text: [...warn, ...body].join("\n") };
  } catch (e) {
    if (e instanceof LockBusy) return { code: 3, result: { error: e.message, holder: e.holder }, text: e.message };
    if (!(e instanceof Refusal)) throw e;
    return { code: 1, result: { error: e.message }, text: e.message };
  }
}
