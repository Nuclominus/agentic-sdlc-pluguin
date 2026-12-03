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
const TOKEN = /(!?)\[\[([^\]\n]+?)\]\]|(!?)\[([^\]\n]*)\]\(([^)\n]*)\)|`([^`\n]+)`/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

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

  const wiki = (whole, bang, inner) => {
    const bar = inner.indexOf("|");
    const ref = bar < 0 ? inner : inner.slice(0, bar);
    const cut = ref.search(/[#^]/);
    let path = cut < 0 ? ref : ref.slice(0, cut);
    const escaped = path.endsWith("\\");
    if (escaped) path = path.slice(0, -1);
    const relative = path.startsWith("./") || path.startsWith("../");
    const old = relative ? posix.normalize(posix.join(oldDir, path)) : path.replace(/^\//, "");
    if (!under(old, source) && !(relative && moved)) return whole;
    const there = existsIn(oldFiles, old) || existsIn(oldFiles, `${old}.md`);
    const to = under(old, source) ? (there ? target(old) : null) : old;
    if (!to) {
      unresolved.push({ target: path });
      return whole;
    }
    const out = relative ? `./${relTo(to)}`.replace(/^\.\/\.\.\//, "../") : `${path.startsWith("/") ? "/" : ""}${to}`;
    if (out === path) return whole;
    rewritten += 1;
    return `${bang}[[${out}${escaped ? "\\" : ""}${inner.slice(path.length + (escaped ? 1 : 0))}]]`;
  };

  const md = (whole, bang, label, raw) => {
    const lead = raw.match(/^\s*/)[0];
    const body = raw.slice(lead.length);
    const angled = body.startsWith("<");
    const end = angled ? body.indexOf(">") : body.search(/\s/);
    const url = angled ? body.slice(1, end < 0 ? undefined : end) : end < 0 ? body : body.slice(0, end);
    const rest = angled ? (end < 0 ? "" : body.slice(end + 1)) : end < 0 ? "" : body.slice(end);
    if (!url || url.startsWith("#") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) return whole;
    const cut = url.search(/[#?]/);
    const pathPart = cut < 0 ? url : url.slice(0, cut);
    const suffix = cut < 0 ? "" : url.slice(cut);
    const slash = pathPart.endsWith("/");
    const path = decode(pathPart).replace(/\/+$/, "");
    const rooted = path.startsWith("/");
    const fromFile = posix.normalize(posix.join(oldDir, path));
    const fromRoot = path.replace(/^\//, "");
    const asRoot = rooted || (!existsIn(oldFiles, fromFile) && !path.startsWith(".") && existsIn(oldFiles, fromRoot));
    const old = asRoot ? fromRoot : fromFile;
    if (!under(old, source) && !(moved && !asRoot)) return whole;
    const inSource = under(old, source);
    const to = inSource ? (existsIn(oldFiles, old) ? target(old) : null) : old;
    if (!to) {
      unresolved.push({ target: pathPart });
      return whole;
    }
    let out = asRoot ? `${rooted ? "/" : ""}${to}` : relTo(to);
    if (slash) out += "/";
    if (pathPart.includes("%") || (!angled && /\s/.test(out))) out = encodeURI(out);
    if (out === pathPart) return whole;
    rewritten += 1;
    return `${bang}[${label}](${lead}${angled ? `<${out}${suffix}>` : `${out}${suffix}`}${rest})`;
  };

  const SPAN = new RegExp(`(^|[\\s(\\[]|${esc(docsPath)}/)${esc(source)}(?=$|[/\\s\`'"),;:#\\]])(/[^/\\s\`'"),;:*?#\\]]*)?`, "g");
  const code = (whole, inner) => {
    const next = inner.replace(SPAN, (m, pre, seg, at, all) => {
      const entry = seg ? `${source}${seg}` : source;
      if (!seg || seg === "/") layout = true;
      const to = seg && seg.length > 1 && existsIn(oldFiles, entry) ? target(entry) : null;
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
  let chunk = [];
  const out = [];
  const flush = () => {
    if (!chunk.length) return;
    out.push(chunk.join("\n").replace(TOKEN, (whole, wb, wi, mb, ml, mu, ci) => {
      if (wi !== undefined) return wiki(whole, wb, wi);
      if (mu !== undefined) return md(whole, mb, ml, mu);
      return code(whole, ci);
    }));
    chunk = [];
  };
  for (const line of lines) {
    const f = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (f && f[0] === fence[0] && f.length >= fence.length && line.trim() === f) fence = null;
    } else if (f) {
      flush();
      fence = f;
      out.push(line);
    } else chunk.push(line);
  }
  flush();
  return { text: out.join("\n"), rewritten, unresolved, layout };
}
