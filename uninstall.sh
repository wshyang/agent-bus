#!/usr/bin/env bash
# Remove agent-bus from harnesses via each adapters/<harness>/uninstall.sh.
# With no --harnesses (or "all"), also removes the runtime and CLI link.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
export RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
BIN_LINK="${HOME}/.local/bin/agent-bus"
SKILL_MANAGER_LINK="${HOME}/.local/bin/skill-manager"
HARNESSES="all"

SUPPORTED=()
for script in "${REPO_DIR}"/adapters/*/uninstall.sh; do
  SUPPORTED+=("$(basename "$(dirname "${script}")")")
done

usage() {
  echo "Usage: $0 [--harnesses all|<comma list>]"
  echo "Supported harnesses: ${SUPPORTED[*]}"
  echo "A partial list keeps the shared runtime and CLI for the remaining harnesses."
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --harnesses) HARNESSES="${2:?missing value for --harnesses}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

TARGETS=("${SUPPORTED[@]}")
if [[ "${HARNESSES}" != "all" ]]; then
  TARGETS=()
  IFS=',' read -r -a REQUESTED_HARNESSES <<< "${HARNESSES}"
  for name in "${REQUESTED_HARNESSES[@]}"; do
    supported=false
    for candidate in "${SUPPORTED[@]}"; do
      [[ "${name}" == "${candidate}" ]] && supported=true && break
    done
    [[ "${supported}" == true ]] || { echo "Unsupported harness: ${name} (supported: ${SUPPORTED[*]})" >&2; exit 2; }
    TARGETS+=("${name}")
  done
fi

for name in "${TARGETS[@]}"; do
  echo "[agent-bus] Removing ${name} adapter..."
  bash "${REPO_DIR}/adapters/${name}/uninstall.sh"
done

if [[ "${HARNESSES}" == "all" ]]; then
  rm -f "${BIN_LINK}" "${SKILL_MANAGER_LINK}"
  rm -rf "${RUNTIME_DIR}"
  echo "[agent-bus] Uninstalled cleanly (bus state, skill-manager state, and installed skill content are untouched)."
else
  echo "[agent-bus] Removed adapters: ${TARGETS[*]} (runtime and CLI kept)."
fi
