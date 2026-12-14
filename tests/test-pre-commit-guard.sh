#!/usr/bin/env bash
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOOK="$REPO_ROOT/plugins/sdlc/hooks/pre-commit-guard.sh"
fails=0

run_hook() {  # JSON-escapes $1 so a command containing a quoted commit message stays valid JSON.
  local escaped
  escaped=$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | awk 'NR > 1 { printf "\\n" } { gsub("\r", "\\r"); printf "%s", $0 }')
  printf '{"tool_name":"Bash","tool_input":{"command":"%s"}}' "$escaped" | bash "$HOOK"
  echo "EXIT:$?"
}

check_blocked() {  # $1 label, $2 command
  out=$(run_hook "$2")
  code=$(printf '%s' "$out" | grep -o 'EXIT:[0-9]*' | cut -d: -f2)
  [ "$code" = "2" ] && echo "PASS: $1 (blocked)" || { echo "FAIL: $1 — expected exit 2, got $code"; fails=$((fails+1)); }
}
check_allowed() {  # $1 label, $2 command
  out=$(run_hook "$2")
  code=$(printf '%s' "$out" | grep -o 'EXIT:[0-9]*' | cut -d: -f2)
  [ "$code" = "0" ] && echo "PASS: $1 (allowed)" || { echo "FAIL: $1 — expected exit 0, got $code"; fails=$((fails+1)); }
}

check_blocked "no-verify on commit" 'git commit --no-verify -m x'
check_blocked "no-verify on push"   'git push --no-verify'
check_allowed "unrelated bash command" 'ls -la'
check_allowed "commit with no staged files" 'git commit -m x'
check_allowed "no-verify text inside a quoted commit message" 'git commit -m "please dont use --no-verify here"'
check_blocked "-n as its own flag on commit"     'git commit -n -m x'
check_blocked "-n bundled with -m on commit"     'git commit -nm x'
check_allowed "-n substring inside a quoted commit message" 'git commit -m "see section -n for details"'
check_allowed "-n on push is --dry-run, not --no-verify" 'git push -n'

NL=$'\n'
check_allowed "no-verify inside a quoted-delimiter heredoc message" "git commit -F - <<'EOF'${NL}fix: x${NL}${NL}never pass --no-verify or -n${NL}EOF"
check_blocked "unquoted-delimiter heredoc is scanned (the shell expands it)" "git commit -F - <<EOF${NL}never pass --no-verify${NL}EOF"
check_blocked "no-verify on the heredoc's own command line" "git commit --no-verify -F - <<'EOF'${NL}msg${NL}EOF"
check_blocked "no-verify after the heredoc ends" "cat > m <<'EOF'${NL}text${NL}EOF${NL}git commit --no-verify -F m"
check_blocked "heredoc fed to a shell still runs its body" "bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc piped into a shell still runs its body" "cat <<'EOF' | sh${NL}git commit -n -m x${NL}EOF"
check_blocked "heredoc inside a command substitution" "git commit -F - <<'M'\$(bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF${NL})${NL}M"
check_blocked "unquoted heredoc body runs a substitution" "git commit -F - <<EOF${NL}\$(git commit --no-verify -m x)${NL}EOF"
check_blocked "heredoc opener inside quotes is not a heredoc" "git commit -F - -m '<<X'${NL}git commit --no-verify -m y${NL}X"
check_blocked "a shell heredoc ending first exposes the next lines" "bash <<'X'${NL}git commit -F - <<'Y'${NL}X${NL}git commit --no-verify -m z${NL}Y"
check_blocked "an unterminated message heredoc is scanned" "git commit -F - <<'EOF'${NL}--no-verify"
check_blocked "heredoc to cat is not a commit message" "cat > m <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc bound to a shell after a separator" "git commit -F - ; bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc bound to a group with a shell" "{ git commit -F - -x; sh; } <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "delimiter word longer than the identifier" "git commit -F - <<EOF'X'${NL}msg${NL}EOFX${NL}git commit --no-verify -m y${NL}EOF"
check_blocked "backslash-quoted shell heredoc ending first" "bash <<\\X${NL}git commit -F - <<'Y'${NL}X${NL}git commit --no-verify -m z${NL}Y"
check_blocked "line continuation after the opener" "git commit -F - <<'E' \\${NL}--no-verify${NL}E"
CR=$'\r'
check_blocked "line continuation before the opener line" "true \\${NL}git commit -F - <<'E'${NL}--no-verify${NL}E"
check_blocked "opener line inside a multi-line quoted string" "echo '${NL}git commit -F - <<'E'${NL}--no-verify${NL}E"
check_blocked "carriage return after the delimiter" "git commit -F - <<'E'${CR}${NL}--no-verify${NL}E"
check_blocked "backslash-newline inside the body" "git commit -F - <<'E'${NL}x \\${NL}E${NL}git commit --no-verify -m y${NL}E"
check_allowed "commit message heredoc with -q before -F" "git commit -q -F - <<'EOF'${NL}fix: x${NL}${NL}do not use --no-verify${NL}EOF"

[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILURE(S)"; exit 1; }
