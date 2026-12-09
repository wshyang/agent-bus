#!/usr/bin/env bash
# Remove the agent-bus OpenCode plugin and skill links.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
OC_DIR="${OPENCODE_CONFIG_DIR:-${HOME}/.config/opencode}"
rm -f "${OC_DIR}/plugins/agent-bus.js"
rm -rf "${OC_DIR}/plugins/agent-bus" "${OC_DIR}/skills/agent-bus"
