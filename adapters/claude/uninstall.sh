#!/usr/bin/env bash
# Remove the agent-bus Claude Code plugin and its local marketplace.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
command -v claude >/dev/null || exit 0
claude plugin uninstall agent-bus@agent-bus-local >/dev/null 2>&1 || true
claude plugin marketplace remove agent-bus-local >/dev/null 2>&1 || true
