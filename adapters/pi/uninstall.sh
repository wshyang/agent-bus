#!/usr/bin/env bash
# Remove the agent-bus pi package.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
command -v pi >/dev/null || exit 0
pi remove "${RUNTIME_DIR}" >/dev/null 2>&1 || true
