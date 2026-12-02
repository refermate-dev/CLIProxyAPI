#!/usr/bin/env bash
# Cross-agent reviewer. Calls models through the local CLIProxyAPI directly
# (scripts/reviewer.mjs, /v1/responses); the model receives only the requested
# files or line ranges, with built-in provider web search enabled by default
# (--no-web / REVIEWER_WEB_SEARCH=0 disables it) and no MCP servers or checkout
# access. See the header of scripts/reviewer.mjs for commands, dynamic model
# families, floors, and overrides.
# Use --reviewer gemini for Google Gemini Carbon (falling back to Neon) through the Antigravity CLI.
set -euo pipefail
exec node "$(dirname "$0")/reviewer.mjs" "$@"
