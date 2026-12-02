#!/usr/bin/env bash
set -e
# A run loads only this plugin, and the resolver finds a foundation's recipes through the plugin
# registry, so an Android fixture would resolve core `default`. A project recipe that runs review
# and test is what `goal` needs.
mkdir -p .sdlc/sdlc-workflows
cp "$(dirname "$0")/fixture/reviewed.yaml" .sdlc/sdlc-workflows/reviewed.yaml
printf 'active_workflow: reviewed\n' > .sdlc/sdlc.local.yaml
