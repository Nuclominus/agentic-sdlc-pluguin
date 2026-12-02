#!/usr/bin/env bash
set -e
# An eval run has no plugin registry, so no foundation recipe qualifies for goal; a project recipe does.
mkdir -p .sdlc/sdlc-workflows
cp "$(dirname "$0")/fixture/reviewed.yaml" .sdlc/sdlc-workflows/reviewed.yaml
printf 'active_workflow: reviewed\n' > .sdlc/sdlc.local.yaml
