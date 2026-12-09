#!/usr/bin/env bash
# Install the agent-bus Antigravity plugin by copying the bundle into agy's plugin dir.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
AGY_PLUGIN_DIR="${AGY_PLUGIN_DIR:-${HOME}/.gemini/config/plugins/agent-bus}"
echo "[agent-bus] Installing Antigravity plugin to ${AGY_PLUGIN_DIR}..."
rm -rf "${AGY_PLUGIN_DIR}"
mkdir -p "$(dirname "${AGY_PLUGIN_DIR}")"
cp -R "${RUNTIME_DIR}/adapters/agy" "${AGY_PLUGIN_DIR}"
rm -f "${AGY_PLUGIN_DIR}/install.sh" "${AGY_PLUGIN_DIR}/uninstall.sh"
mkdir -p "${AGY_PLUGIN_DIR}/skills/agent-bus"
cp "${RUNTIME_DIR}/skills/agent-bus/SKILL.md" "${AGY_PLUGIN_DIR}/skills/agent-bus/SKILL.md"
chmod 0755 "${AGY_PLUGIN_DIR}/hooks/bus-hook.py"
