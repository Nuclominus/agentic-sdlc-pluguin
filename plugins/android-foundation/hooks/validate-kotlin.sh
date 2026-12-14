#!/usr/bin/env bash
# PostToolUse hook — validates .kt files for forbidden patterns.
# Exit 2 → Claude Code surfaces stderr to the agent. PostToolUse runs after the write: it reports, it cannot block.
# Exit 0 → clean.

file="${1:-}"

[[ "$file" == *.kt ]] || exit 0

# Exempt test sources
[[ "$file" == *Test.kt || "$file" == *Spec.kt ]] && exit 0
[[ "$file" == */src/test/* || "$file" == */src/androidTest/* ]] && exit 0

violations=()

# !! — match any !! then filter out !=, ==, !!, comments
if grep -qE '!!' "$file" 2>/dev/null && grep -E '!!' "$file" | grep -qvE '(!=|==|!!\.)'; then
    violations+=("'!!' (not-null assertion) forbidden — use ?: or requireNotNull()")
fi

if grep -qE '\brunBlocking\s*[({]' "$file" 2>/dev/null; then
    violations+=("'runBlocking' forbidden in production code")
fi

if grep -qE '\bprintln\s*\(' "$file" 2>/dev/null; then
    violations+=("'println' forbidden — use the project's logger (Kermit's Logger if present)")
fi

if grep -qE '^\s*Log\.[deiwv]\s*\(' "$file" 2>/dev/null; then
    violations+=("'android.util.Log.*' forbidden — use the project's logger (Kermit's Logger if present)")
fi

if grep -qE '\.printStackTrace\s*\(' "$file" 2>/dev/null; then
    violations+=("'printStackTrace' forbidden — log the throwable with the project's logger (Kermit: Logger.e(throwable) { … })")
fi

# Inline testTag string literal — must use a TestTag constant.
# Matches Modifier.testTag("…") and semantics { testTag = "…" }; allows testTag(TestTag.X.Y).
if grep -qE 'testTag\s*[(=]\s*"' "$file" 2>/dev/null; then
    violations+=("inline testTag literal forbidden — use TestTag.<Screen>Tags.<ELEMENT> constant")
fi

if [[ ${#violations[@]} -gt 0 ]]; then
    echo "HOOK: the edit to $file was applied, but it breaks these rules — fix them before you hand back:" >&2
    printf '  ✗ %s\n' "${violations[@]}" >&2
    exit 2
fi

exit 0
