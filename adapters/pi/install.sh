#!/usr/bin/env bash
# Install the agent-bus pi package (skill + extension) from the synced runtime.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
command -v pi >/dev/null || { echo "[agent-bus] pi CLI not found" >&2; exit 1; }
echo "[agent-bus] Installing pi package from ${RUNTIME_DIR}..."
pi install "${RUNTIME_DIR}"
