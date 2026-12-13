#!/usr/bin/env bash
# Install / refresh agent-bus runtime into sandbox-readable ~/.local/lib/agent-bus,
# then run each harness adapter's own installer (adapters/<harness>/install.sh).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
export RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
BIN_DIR="${HOME}/.local/bin"
HARNESSES="auto"

# Supported harnesses = adapters that ship an install.sh.
SUPPORTED=()
for script in "${REPO_DIR}"/adapters/*/install.sh; do
  SUPPORTED+=("$(basename "$(dirname "${script}")")")
done

usage() {
  echo "Usage: $0 [--harnesses auto|all|<comma list>]"
  echo "Supported harnesses: ${SUPPORTED[*]}"
  echo "auto (default) = every supported harness whose CLI is on PATH."
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --harnesses) HARNESSES="${2:?missing value for --harnesses}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

REQUESTED_HARNESSES=()
if [[ "${HARNESSES}" != "auto" && "${HARNESSES}" != "all" ]]; then
  IFS=',' read -r -a REQUESTED_HARNESSES <<< "${HARNESSES}"
  for name in "${REQUESTED_HARNESSES[@]}"; do
    supported=false
    for candidate in "${SUPPORTED[@]}"; do
      [[ "${name}" == "${candidate}" ]] && supported=true && break
    done
    [[ "${supported}" == true ]] || { echo "Unsupported harness: ${name} (supported: ${SUPPORTED[*]})" >&2; exit 2; }
  done
fi

want_harness() {
  if [[ "${HARNESSES}" == "all" ]]; then return 0; fi
  if [[ "${HARNESSES}" == "auto" ]]; then command -v "$1" >/dev/null 2>&1; return; fi
  for requested in "${REQUESTED_HARNESSES[@]}"; do
    [[ "${requested}" == "$1" ]] && return 0
  done
  return 1
}

echo "[agent-bus] Syncing runtime to ${RUNTIME_DIR}..."
# Stage then swap, so live monitors never see a half-copied runtime.
STAGE_DIR="${RUNTIME_DIR}.new.$$"
rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}" "${BIN_DIR}"
cp -R "${REPO_DIR}/bin" "${REPO_DIR}/src" "${REPO_DIR}/skills" "${REPO_DIR}/skill-definitions" "${REPO_DIR}/adapters" "${REPO_DIR}/package.json" "${REPO_DIR}/port" "${STAGE_DIR}/"
rm -rf "${STAGE_DIR}/port/node_modules" "${STAGE_DIR}/port/tests"
chmod 0755 "${STAGE_DIR}/bin/agent-bus" "${STAGE_DIR}/bin/skill-manager"
rm -rf "${RUNTIME_DIR}.old"
if [[ -e "${RUNTIME_DIR}" ]]; then mv "${RUNTIME_DIR}" "${RUNTIME_DIR}.old"; fi
mv "${STAGE_DIR}" "${RUNTIME_DIR}"
rm -rf "${RUNTIME_DIR}.old"

ln -sfn "${RUNTIME_DIR}/bin/agent-bus" "${BIN_DIR}/agent-bus"
ln -sfn "${RUNTIME_DIR}/bin/skill-manager" "${BIN_DIR}/skill-manager"
echo "[agent-bus] Installed CLI: ${BIN_DIR}/agent-bus -> ${RUNTIME_DIR}/bin/agent-bus"
echo "[agent-bus] Installed skill manager: ${BIN_DIR}/skill-manager -> ${RUNTIME_DIR}/bin/skill-manager"

INSTALLED=()
FAILED=()
for name in "${SUPPORTED[@]}"; do
  want_harness "${name}" || continue
  if bash "${REPO_DIR}/adapters/${name}/install.sh"; then
    INSTALLED+=("${name}")
  else
    FAILED+=("${name}")
  fi
done

echo "[agent-bus] Smoke check (also migrates the bus DB schema if older):"
"${BIN_DIR}/agent-bus" --version
"${BIN_DIR}/agent-bus" status
"${BIN_DIR}/skill-manager" --validate-catalog >/dev/null

echo "[agent-bus] Harnesses installed: ${INSTALLED[*]:-none}"
if [[ ${#FAILED[@]} -gt 0 ]]; then
  echo "[agent-bus] Harnesses FAILED: ${FAILED[*]}" >&2
  exit 1
fi
