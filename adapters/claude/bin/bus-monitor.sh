#!/usr/bin/env bash
# Claude Code plugin monitor launcher for agent-bus (strictly local, zero network I/O).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec python3 "${SCRIPT_DIR}/bus_monitor.py" "$@"
