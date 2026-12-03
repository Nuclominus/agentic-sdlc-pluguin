import { posix } from "node:path";

const under = (p, base) => p === base || p.startsWith(`${base}/`);

export function pathMapper(entries) {
  const sorted = [...entries].sort((a, b) => b.from.length - a.from.length);
  return (p) => {
    const e = sorted.find((x) => under(p, x.from));
    return e ? e.to + p.slice(e.from.length) : null;
  };
}

const dirsOf = new WeakMap();
function existsIn(files, p) {
  if (files.has(p)) return true;
  let dirs = dirsOf.get(files);
  if (!dirs) {
    dirs = new Set();
    for (const f of files) for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i));
    dirsOf.set(files, dirs);
  }
  return dirs.has(p);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOKEN = new RegExp([
  /(!?)\[\[([^\]\n]+?)\]\]/.source,
  /(!?)\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/.source,
  /`([^`\n]+)`/.source,
  /\b(src|href)(\s*=\s*)("[^"\n]*"|'[^'\n]*')/.source,
].join("|"), "g");
const REF_DEF = /^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^>\n]*>|\S+)(.*)$/gm;
const BACKTICK_FENCE = /^ {0,3}(`{3,})[^`]*$/;
const TILDE_FENCE = /^ {0,3}(~{3,})/;
const QUOTE = /^(\s{0,3}>\s?)+/;
const INDENTED = /^( {4}|\t)/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const fenceOf = (line) => {
  const bare = line.replace(QUOTE, "");
  return BACKTICK_FENCE.exec(bare)?.[1] ?? TILDE_FENCE.exec(bare)?.[1] ?? null;
};

// Old paths resolve against the file's old place, new ones are written from its new place.
export function rewriteLinks(text, { file, map, oldFiles, source, docsPath }) {
  const newFile = map(file) ?? file;
  const moved = newFile !== file;
  const oldDir = posix.dirname(file);
  const newDir = posix.dirname(newFile);
  const unresolved = [];
  let layout = false;
  let rewritten = 0;
  const target = (p) => {
    if (p === source) layout = true;
    return map(p);
  };
  const relTo = (p) => posix.relative(newDir, p) || ".";
  const exists = (p) => existsIn(oldFiles, p);
  let inSource = null;
  const sourceFiles = () => (inSource ??= [...oldFiles].filter((f) => f.startsWith(`${source}/`)));

  // Obsidian resolves a wikilink path that is not from the vault root by its trailing segments.
  const bySuffix = (path) => {
    const hits = sourceFiles().filter((f) => f.endsWith(`/${path}`) || f.endsWith(`/${path}.md`));
    const outside = [...oldFiles].some((f) => !f.startsWith(`${source}/`) && (f === path || f === `${path}.md` || f.endsWith(`/${path}`) || f.endsWith(`/${path}.md`)));
    if (outside) return { hit: null, ours: false };
    if (hits.length !== 1) return { hit: null, ours: hits.length > 1 };
    return { hit: hits[0].endsWith(`/${path}`) ? hits[0] : hits[0].slice(0, -3), ours: true };
  };

  const wiki = (whole, bang, inner) => {
    const bar = inner.indexOf("|");
    const ref = bar < 0 ? inner : inner.slice(0, bar);
    const cut = ref.search(/[#^]/);
    let path = cut < 0 ? ref : ref.slice(0, cut);
    const escaped = path.endsWith("\\");
    if (escaped) path = path.slice(0, -1);
    const tail = inner.slice(path.length + (escaped ? 1 : 0));
    const close = (out) => {
      if (out === path) return whole;
      rewritten += 1;
      return `${bang}[[${out}${escaped ? "\\" : ""}${tail}]]`;
    };
    const relative = path.startsWith("./") || path.startsWith("../");
    const old = relative ? posix.normalize(posix.join(oldDir, path)) : path.replace(/^\//, "");
    const there = exists(old) || exists(`${old}.md`);
    if (!relative && !path.startsWith("/") && !there && path.includes("/") && !under(old, source)) {
      const { hit, ours } = bySuffix(path);
      if (!ours) return whole;
      const to = hit && target(hit);
      if (!to) {
        unresolved.push({ target: path });
        return whole;
      }
      return close(to.split("/").slice(-path.split("/").length).join("/"));
    }
    if (!under(old, source) && !(relative && moved)) return whole;
    const to = under(old, source) ? (there ? target(old) : null) : old;
    if (!to) {
      unresolved.push({ target: path });
      return whole;
    }
    return close(relative ? `./${relTo(to)}`.replace(/^\.\/\.\.\//, "../") : `${path.startsWith("/") ? "/" : ""}${to}`);
  };

  // A url as written (no angle brackets): returns its replacement, or null to leave it.
  const rewriteUrl = (url, angled) => {
    if (!url || url.startsWith("#") || SCHEME.test(url)) return null;
    const cut = url.search(/[#?]/);
    const pathPart = cut < 0 ? url : url.slice(0, cut);
    const suffix = cut < 0 ? "" : url.slice(cut);
    const slash = pathPart.endsWith("/");
    const path = decode(pathPart).replace(/\/+$/, "");
    const rooted = path.startsWith("/");
    const fromFile = posix.normalize(posix.join(oldDir, path));
    const fromRoot = path.replace(/^\//, "");
    const asRoot = rooted || (!exists(fromFile) && !path.startsWith(".") &&
      (exists(fromRoot) || (under(fromRoot, source) && !under(fromFile, source))));
    const old = asRoot ? fromRoot : fromFile;
    if (!under(old, source) && !(moved && !asRoot)) return null;
    const to = under(old, source) ? (exists(old) ? target(old) : null) : old;
    if (!to) {
      unresolved.push({ target: pathPart });
      return null;
    }
    let out = asRoot ? `${rooted ? "/" : ""}${to}` : relTo(to);
    if (slash) out += "/";
    if (pathPart.includes("%") || (!angled && /\s/.test(out))) {
      out = encodeURI(out);
      if (/%2[89]/i.test(pathPart)) out = out.replace(/\(/g, "%28").replace(/\)/g, "%29");
    }
    if (out === pathPart) return null;
    rewritten += 1;
    return `${out}${suffix}`;
  };

  const md = (whole, bang, label, raw) => {
    const lead = raw.match(/^\s*/)[0];
    const body = raw.slice(lead.length);
    const angled = body.startsWith("<");
    const end = angled ? body.indexOf(">") : body.search(/\s/);
    const url = angled ? body.slice(1, end < 0 ? undefined : end) : end < 0 ? body : body.slice(0, end);
    const rest = angled ? (end < 0 ? "" : body.slice(end + 1)) : end < 0 ? "" : body.slice(end);
    const next = rewriteUrl(url, angled);
    return next === null ? whole : `${bang}[${label}](${lead}${angled ? `<${next}>` : next}${rest})`;
  };

  const refDef = (whole, head, raw, rest) => {
    const angled = raw.startsWith("<");
    const next = rewriteUrl(angled ? raw.slice(1, -1) : raw, angled);
    return next === null ? whole : `${head}${angled ? `<${next}>` : next}${rest}`;
  };

  const attr = (whole, name, eq, quoted) => {
    const next = rewriteUrl(quoted.slice(1, -1), true);
    return next === null ? whole : `${name}${eq}${quoted[0]}${next}${quoted[0]}`;
  };

  const SPAN = new RegExp(`(^|[\\s(\\[]|${esc(docsPath)}/)${esc(source)}(?=$|[/\\s\`'"),;:#\\]])(/[^/\\s\`'"),;:*?#\\]]*)?`, "g");
  const spanPath = (entry, rest) => {
    const tight = /^[^\s`'"),;:*?#\]]*/.exec(rest)[0];
    const loose = /^[^`'"),;:*?#\]]*/.exec(rest)[0].trimEnd();
    const tries = [loose];
    for (let i = loose.length - 1; i > tight.length; i -= 1) if (loose[i] === " ") tries.push(loose.slice(0, i));
    tries.push(tight);
    for (const t of tries) {
      const p = `${entry}${t}`.replace(/[.]+$/, "").replace(/\/+$/, "");
      if (exists(p) || exists(`${p}.md`)) return true;
    }
    return false;
  };
  const code = (whole, inner) => {
    const next = inner.replace(SPAN, (m, pre, seg, at, all) => {
      const entry = seg ? `${source}${seg}` : source;
      if (!seg || seg === "/") layout = true;
      const known = seg && seg.length > 1 && spanPath(entry, all.slice(at + m.length));
      const to = known ? target(entry) : null;
      if (!to) {
        unresolved.push({ target: /^[^\s`]*/.exec(all.slice(at + pre.length))[0] });
        return m;
      }
      rewritten += 1;
      return `${pre}${to}`;
    });
    return next === inner ? whole : `\`${next}\``;
  };

  const lines = text.split("\n");
  let fence = null;
  let indented = false;
  let blankBefore = true;
  let lastText = null;
  let chunk = [];
  const out = [];
  const flush = () => {
    if (!chunk.length) return;
    out.push(chunk.join("\n").replace(REF_DEF, refDef).replace(TOKEN, (whole, wb, wi, mb, ml, mu, ci, hn, he, hv) => {
      if (wi !== undefined) return wiki(whole, wb, wi);
      if (mu !== undefined) return md(whole, mb, ml, mu);
      if (ci !== undefined) return code(whole, ci);
      return attr(whole, hn, he, hv);
    }));
    chunk = [];
  };
  const verbatim = (line) => {
    flush();
    out.push(line);
  };
  for (const line of lines) {
    const blank = !line.trim();
    if (fence) {
      verbatim(line);
      const f = fenceOf(line);
      if (f && f[0] === fence[0] && f.length >= fence.length && line.replace(QUOTE, "").trim() === f) fence = null;
      continue;
    }
    const f = fenceOf(line);
    if (f) {
      verbatim(line);
      fence = f;
      indented = false;
      lastText = line;
      blankBefore = false;
      continue;
    }
    // CommonMark: an indented block is code only after a blank line that ends a plain paragraph, never inside a list.
    if (!blank && INDENTED.test(line) && (indented || (blankBefore && (lastText === null || (!/^\s/.test(lastText) && !LIST_ITEM.test(lastText)))))) {
      indented = true;
      verbatim(line);
      continue;
    }
    if (blank && indented) {
      verbatim(line);
      blankBefore = true;
      continue;
    }
    indented = false;
    chunk.push(line);
    if (blank) blankBefore = true;
    else {
      blankBefore = false;
      lastText = line;
    }
  }
  flush();
  return { text: out.join("\n"), rewritten, unresolved, layout };
}
