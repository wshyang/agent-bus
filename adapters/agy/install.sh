#!/usr/bin/env bash
# Install the agent-bus Antigravity plugin by copying the bundle into agy's plugin dir.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
AGY_PLUGIN_DIR="${AGY_PLUGIN_DIR:-${HOME}/.gemini/config/plugins/agent-bus}"
# Validate BEFORE rm -rf below, so a rejected path never wipes an existing install.
# The dir is emitted unquoted into hooks.json (agy exec mode unverified), so it must be
# absolute and free of whitespace/shell metacharacters.
case "${AGY_PLUGIN_DIR}" in
  /*) ;;
  *) echo "[agent-bus] AGY_PLUGIN_DIR must be an absolute path: ${AGY_PLUGIN_DIR}" >&2; exit 1 ;;
esac
case "${AGY_PLUGIN_DIR}" in
  *[[:space:]]*) echo "[agent-bus] AGY_PLUGIN_DIR contains whitespace; refusing install (hook command path cannot be emitted safely)" >&2; exit 1 ;;
  *"'"*|*'"'*|*'$'*|*'`'*|*'\'*|*';'*|*'|'*|*'&'*|*'<'*|*'>'*|*'('*|*')'*|*'{'*|*'}'*|*'*'*|*'?'*)
    echo "[agent-bus] AGY_PLUGIN_DIR contains shell metacharacters; refusing install" >&2; exit 1 ;;
esac
echo "[agent-bus] Installing Antigravity plugin to ${AGY_PLUGIN_DIR}..."
rm -rf "${AGY_PLUGIN_DIR}"
mkdir -p "$(dirname "${AGY_PLUGIN_DIR}")"
cp -R "${RUNTIME_DIR}/adapters/agy" "${AGY_PLUGIN_DIR}"
rm -f "${AGY_PLUGIN_DIR}/install.sh" "${AGY_PLUGIN_DIR}/uninstall.sh"
mkdir -p "${AGY_PLUGIN_DIR}/skills/agent-bus"
cp "${RUNTIME_DIR}/skills/agent-bus/SKILL.md" "${AGY_PLUGIN_DIR}/skills/agent-bus/SKILL.md"
chmod 0755 "${AGY_PLUGIN_DIR}/hooks/bus-hook.py"

# Point the installed hooks at this plugin dir with an absolute path so resolution never
# depends on the hook process cwd. The repo hooks.json keeps the relative command (direct
# checkouts keep working).
AGY_PLUGIN_DIR="${AGY_PLUGIN_DIR}" python3 -c '
import json
import os
import sys

path = sys.argv[1]
target = "python3 " + os.environ["AGY_PLUGIN_DIR"] + "/hooks/bus-hook.py"
with open(path) as fh:
    data = json.load(fh)
for events in data.values():
    for hook_list in events.values():
        for hook in hook_list:
            command = hook.get("command")
            if command == "python3 ./hooks/bus-hook.py":
                hook["command"] = target
            elif command != target:
                print("[agent-bus] unexpected hook command in " + path + ": " + repr(command), file=sys.stderr)
                sys.exit(1)
tmp = path + ".tmp"
with open(tmp, "w") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
os.replace(tmp, path)
print("[agent-bus] hooks.json command -> " + target)
' "${AGY_PLUGIN_DIR}/hooks.json"
