#!/usr/bin/env bash
# Cross-agent reviewer. Calls models through the local CLIProxyAPI directly
# (scripts/reviewer.mjs); the model receives only the requested files or line
# ranges, as text, with no tools or MCP servers. See the header of
# scripts/reviewer.mjs for commands, dynamic model families, floors, and overrides.
# Use --reviewer gemini for Google Gemini Carbon (falling back to Neon) through the Antigravity CLI.
set -euo pipefail
exec node "$(dirname "$0")/reviewer.mjs" "$@"
