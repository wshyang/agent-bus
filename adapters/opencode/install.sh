#!/usr/bin/env bash
# Link the agent-bus OpenCode plugin and skill into OpenCode's global config.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
OC_DIR="${OPENCODE_CONFIG_DIR:-${HOME}/.config/opencode}"
echo "[agent-bus] Installing OpenCode plugin and skill into ${OC_DIR}..."
mkdir -p "${OC_DIR}/plugins" "${OC_DIR}/skills"
ln -sfn "${RUNTIME_DIR}/adapters/opencode/index.js" "${OC_DIR}/plugins/agent-bus.js"
rm -rf "${OC_DIR}/skills/agent-bus"
ln -sfn "${RUNTIME_DIR}/skills/agent-bus" "${OC_DIR}/skills/agent-bus"
