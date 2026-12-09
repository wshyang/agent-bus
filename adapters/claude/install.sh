#!/usr/bin/env bash
# Install the agent-bus Claude Code plugin via a local directory marketplace.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
command -v claude >/dev/null || { echo "[agent-bus] claude CLI not found" >&2; exit 1; }
PLUGIN_DIR="${RUNTIME_DIR}/adapters/claude"
# Plugin bundle must be self-contained: stage the single-source SKILL.md into it.
mkdir -p "${PLUGIN_DIR}/skills/agent-bus"
cp "${RUNTIME_DIR}/skills/agent-bus/SKILL.md" "${PLUGIN_DIR}/skills/agent-bus/SKILL.md"
chmod 0755 "${PLUGIN_DIR}/bin/bus-monitor.sh" "${PLUGIN_DIR}/bin/bus_monitor.py" "${PLUGIN_DIR}/hooks/session-hook.py"
echo "[agent-bus] Validating & installing Claude Code local plugin..."
claude plugin validate "${PLUGIN_DIR}"
claude plugin marketplace remove agent-bus-local >/dev/null 2>&1 || true
claude plugin marketplace add "${PLUGIN_DIR}"
claude plugin install agent-bus@agent-bus-local
