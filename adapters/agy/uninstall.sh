#!/usr/bin/env bash
# Remove the agent-bus Antigravity plugin.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
rm -rf "${AGY_PLUGIN_DIR:-${HOME}/.gemini/config/plugins/agent-bus}"
