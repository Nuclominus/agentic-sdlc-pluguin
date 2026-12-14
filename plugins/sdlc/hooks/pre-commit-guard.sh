#!/usr/bin/env bash
# PreToolUse(Bash) hook — blocks committing/pushing staged secrets and blocks `--no-verify`.
#
# Modeled on android-foundation/hooks/git-guard.sh's shape (same matcher, same fail-open
# philosophy, same exit-2-blocks contract). This one is stack-neutral: it ships in the core
# sdlc plugin because secret hygiene applies to every stack, not just Android.
#
# Scope: the current content of files staged/changed in this commit/push, not repository
# history and not line-level diff hunks — a file this commit/push doesn't touch at all is out
# of scope by design (a key committed before this hook existed, sitting in an untouched file,
# won't be caught); this is a net over touched files' full content, not a line-diff scanner.
#
# Exit 2 → blocks, stderr surfaces to the agent. Exit 0 → proceed. Fails open: any condition
# it cannot evaluate is not a violation.
set -uo pipefail

payload=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
cmd=$(printf '%s' "$payload" | jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0

# ── 1. --no-verify (and its `git commit` short alias -n) is always denied on commit/push,
# independent of file contents ─────────────────────────────────────────────────────────────
# Strip quoted substrings before flag-scanning, so --no-verify/-n mentioned inside a commit
# message (`-m "..."`) isn't mistaken for the flag. A heredoc body is stripped only when the
# command's first line is nothing but `git ... commit ... -F - <<'DELIM'` with a quoted delimiter
# (no expansion, no line joining in the body). Any `<<` the parser cannot read exactly as the
# shell does, a line ending in a backslash, or a CR/VT/FF anywhere disables stripping for the
# whole command, and a heredoc that never terminates stays in the scan (fails closed).
strip_heredocs() {
  awk -v q="'" '
    function runs_code(t) { return t ~ /\$\(|`/ }
    function is_shell(l) { return l ~ /(^|[^A-Za-z0-9_.\/-])(bash|sh|zsh|dash|ksh|eval|source|exec)([^A-Za-z0-9_]|$)/ }
    function scan(l, row,   n, r, k, rest, after) {
      n = 0; r = l
      while ((k = index(r, "<<")) > 0) {
        rest = substr(r, k + 2)
        if (substr(rest, 1, 1) == "<") { sub(/^<+/, "", rest); r = rest; continue }
        if (!match(rest, word)) return -1
        after = substr(rest, RLENGTH + 1, 1)
        if (after != "" && after != " " && after != "\t") return -1
        n++; op[row, n] = substr(rest, 1, RLENGTH)
        r = substr(rest, RLENGTH + 1)
      }
      return n
    }
    function commit_line(l, o,   s, k) {
      if (l ~ /\\[[:space:]]*$/ || runs_code(l) || is_shell(l)) return 0
      k = index(l, "<<" o); s = substr(l, 1, k - 1) " " substr(l, k + 2 + length(o))
      gsub(q "[^" q "]*" q, "", s); gsub(/"[^"]*"/, "", s)
      if (s ~ /[;&|(){}<>\\"]/ || index(s, q)) return 0
      return s ~ /^[[:space:]]*git([[:space:]]+-[^[:space:]]+)*[[:space:]]+commit([[:space:]]|$)/ \
        && s ~ /[[:space:]](-F|--file)([[:space:]]+|=)-([[:space:]]|$)/
    }
    BEGIN { id = "[A-Za-z_][A-Za-z0-9_]*"; word = "^-?[ \t]*(" q id q "|\"" id "\"|" id ")"; ctrl = "[" sprintf("%c%c%c", 11, 12, 13) "]" }
    { L[NR] = $0; if ($0 ~ /\\$/ || $0 ~ ctrl) unsafe = 1 }
    END {
      for (i = 1; i <= NR; i++) { cnt[i] = scan(L[i], i); if (cnt[i] < 0) unsafe = 1 }
      i = 1
      while (i <= NR) {
        print L[i]; row = i; n = cnt[i]; i++
        if (n <= 0) continue
        elig = !unsafe && row == 1 && n == 1 && op[row, 1] ~ "[\"" q "]" && commit_line(L[row], op[row, 1])
        for (j = 1; j <= n; j++) {
          o = op[row, j]; tb = (o ~ /^-/)
          d = o; sub(/^-?[ \t]*/, "", d); gsub("[\"" q "]", "", d)
          buf = ""; found = 0
          while (i <= NR) {
            t = L[i]; if (tb) sub(/^\t+/, "", t)
            if (t == d) { found = 1; break }
            buf = buf L[i] "\n"; i++
          }
          if (!found) { printf "%s", buf; break }
          if (!elig) printf "%s", buf
          print L[i]; i++
        }
      }
    }'
}
scan_cmd=$(printf '%s\n' "$cmd" | strip_heredocs | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")

noverify_hit=0
if printf '%s' "$cmd" | grep -qE '(^|[;&|[:space:]])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+(commit|push)\b' \
   && printf '%s' "$scan_cmd" | grep -qE '(^|[[:space:]])--no-verify\b'; then
  noverify_hit=1
fi

# `-n` is git commit's own documented short alias for --no-verify, and git accepts it bundled
# with other short flags (e.g. `-nm "msg"` == `-n -m "msg"`). git push has NO such alias — its
# `-n` means --dry-run, an unrelated flag — so this only ever applies to `git commit`.
# Scan each chained-command segment (split on ; && || |) separately, not the whole command
# line, so a `-n`/`-name`/etc. belonging to a DIFFERENT command chained alongside a git commit
# (e.g. `git commit -m x && find . -name foo`) is never mistaken for git commit's own flag.
if [ "$noverify_hit" -eq 0 ]; then
  while IFS= read -r segment; do
    [ -n "$segment" ] || continue
    printf '%s' "$segment" | grep -qE '(^|[[:space:]])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+commit\b' || continue
    printf '%s' "$segment" | grep -qE '(^|[[:space:]])-[a-zA-Z]*n[a-zA-Z]*\b' && { noverify_hit=1; break; }
  done <<EOF
$(printf '%s' "$scan_cmd" | sed -E 's/\|\||&&|[;|]/\n/g')
EOF
fi

if [ "$noverify_hit" -eq 1 ]; then
  {
    echo "HOOK BLOCKED — --no-verify is not allowed."
    echo "Pre-commit/pre-push hooks exist to catch problems before they leave your machine;"
    echo "skipping them is a decision for a human to make explicitly outside an agent session."
    echo "Re-run without --no-verify (or -n on git commit). If a hook then fails, fix what it"
    echo "reports; if you cannot, leave the commit or push undone and report the failure as a blocker"
    echo "(the BLOCKERS line of your hand-off, in a pipeline run)."
  } >&2
  exit 2
fi

# Only continue past this point for commit/push/pr-create (the same three publishing
# commands git-guard.sh gates).
printf '%s' "$cmd" | grep -qE '(^|[;&|[:space:]])(git([[:space:]]+-[^[:space:]]+)*[[:space:]]+(commit|push)|gh[[:space:]]+pr[[:space:]]+create)\b' || exit 0

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -n "$root" ] || exit 0
cd "$root" 2>/dev/null || exit 0

files=""
if printf '%s' "$cmd" | grep -qE '[[:space:]]commit\b'; then
  files=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null)
else
  upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)
  if [ -n "$upstream" ]; then
    files=$(git diff --name-only --diff-filter=ACM "${upstream}...HEAD" 2>/dev/null)
  else
    base=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)
    [ -n "$base" ] && files=$(git diff --name-only --diff-filter=ACM "${base}...HEAD" 2>/dev/null)
  fi
fi
[ -n "$files" ] || exit 0

# ── 2. Secret patterns — high-confidence only, to keep false positives near zero ──────────
report=$(mktemp) || exit 0
trap 'rm -f "$report"' EXIT
bad=0

check_file() {  # $1 = path
  [ -f "$1" ] || return 0
  local content
  content=$(cat "$1" 2>/dev/null) || return 0

  printf '%s' "$content" | grep -qE 'AKIA[0-9A-Z]{16}' && \
    { printf '  %s  ✗ AWS access key ID pattern\n' "$1" >>"$report"; bad=1; }

  printf '%s' "$content" | grep -qE -- '-----BEGIN ((RSA|EC|OPENSSH|DSA) )?PRIVATE KEY-----' && \
    { printf '  %s  ✗ private key block\n' "$1" >>"$report"; bad=1; }

  printf '%s' "$content" | grep -qEi '(api[_-]?key|secret|token|password)["'"'"']?\s*[:=]\s*["'"'"'][A-Za-z0-9+/_=-]{20,}["'"'"']' && \
    { printf '  %s  ✗ assigned key/secret/token/password literal (20+ chars)\n' "$1" >>"$report"; bad=1; }
}

while IFS= read -r f; do
  [ -n "$f" ] || continue
  check_file "$f"
done <<< "$files"

[ "$bad" -eq 0 ] && exit 0

{
  echo "HOOK BLOCKED — likely secret(s) in the change about to be committed/pushed"
  echo
  cat "$report"
  echo
  echo "This scans the current content of files staged/changed in this commit/push, not just"
  echo "the lines being added, and not repository history."
  echo "If this is a false positive (a test fixture, a rotated/dummy key), remove the pattern"
  echo "match or move the value to an untracked file; do not silence this with --no-verify."
} >&2
exit 2
