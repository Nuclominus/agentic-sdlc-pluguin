---
loaded_by: [document-writer, any-role-on-commit-request]
load_when: "Only when about to commit, create a branch, or open a PR."
---

# Git & PR Rules

## Scope

In a pipeline phase, `/sdlc:start` is the user's request: the run already has its branch, and
phase agents commit, push and open the PR as their own instructions say. Every rule below governs
everything else — an on-demand role or a user-driven session.

## Using git
- For each new task, create a separate branch named after the task. Example: "PROJ-13-implement-contact-search"

## Commit Rules

- Commit only when the user asks for it.
- Push to a remote only when the user asks for it.
- Never force push or run a destructive git command without explicit approval.
- When changes are ready, tell the user and wait for their instruction; show `git diff` or
  `git status` so they can review before committing.

## Pull Request Descriptions

- Keep the PR description empty.
- Never mention AI tools (Claude, Copilot, Gemini, etc.) in the PR title.

In a pipeline phase the document-writer fills its own template instead; the same limits hold there:
no AI tools in the title or body, no change statistics (file count, lines added/removed), no
test-plan checklists — there is no QA team to execute them.
