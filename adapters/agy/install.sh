#!/usr/bin/env bash
# Install the agent-bus Antigravity plugin by copying the bundle into agy's plugin dir,
# and idempotently add the per-UID bus root to agy's sandbox permissions.allow.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
[[ -x "${RUNTIME_DIR}/bin/agent-bus" ]] || { echo "[agent-bus] runtime missing at ${RUNTIME_DIR}; run the top-level install.sh first" >&2; exit 1; }
AGY_PLUGIN_DIR="${AGY_PLUGIN_DIR:-${HOME}/.gemini/config/plugins/agent-bus}"
AGY_SETTINGS="${AGY_SETTINGS:-${HOME}/.gemini/antigravity-cli/settings.json}"
TOUCH_SETTINGS="${AGENT_BUS_AGY_TOUCH_SETTINGS:-1}"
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

case "$(printf '%s' "${TOUCH_SETTINGS}" | tr '[:upper:]' '[:lower:]')" in
  0|false|no|off)
    echo "[agent-bus] Skipping Antigravity settings update (AGENT_BUS_AGY_TOUCH_SETTINGS=${TOUCH_SETTINGS})."
    exit 0
    ;;
esac

if ! command -v python3 >/dev/null 2>&1; then
  echo "[agent-bus] warning: python3 not found; skipping Antigravity sandbox settings merge" >&2
  exit 0
fi

python3 -c '
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
from pathlib import Path

settings_path = Path(sys.argv[1]).expanduser()
env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
raw_root = os.path.abspath(os.path.expanduser(env_dir)) if env_dir else f"/tmp/agent-bus-{os.getuid()}"
real_root = os.path.realpath(raw_root)
bus_paths = [raw_root] if real_root == raw_root else [real_root, raw_root]
rules = [f"write_file({p})" for p in bus_paths]


def warn_manual(reason: str) -> None:
    snippet = json.dumps({"permissions": {"allow": rules}}, indent=2)
    print(
        f"[agent-bus] warning: could not update {settings_path} ({reason}); "
        f"add these rules manually:\n{snippet}",
        file=sys.stderr,
    )


def _check_deny_conflicts(deny: object) -> None:
    if not isinstance(deny, list):
        return
    pattern = re.compile(r"^(?:read_file|write_file)\((.+)\)$")
    for entry in deny:
        if not isinstance(entry, str):
            continue
        match = pattern.match(entry.strip())
        if not match:
            continue
        target = match.group(1).strip().rstrip("*").rstrip("/") or "/"
        for candidate in bus_paths:
            if target == "/" or candidate == target or candidate.startswith(target + "/"):
                print(
                    f"[agent-bus] warning: {settings_path} permissions.deny rule {entry!r} "
                    f"overrides sandbox allowlist for {candidate}",
                    file=sys.stderr,
                )
                break


# Refuse symlinked settings file or parent directory to prevent outside-tree writes.
if settings_path.parent.is_symlink():
    raise SystemExit(f"[agent-bus] refusing symlinked settings directory: {settings_path.parent}")
if settings_path.parent.exists() and not settings_path.parent.is_dir():
    raise SystemExit(f"[agent-bus] settings parent is not a directory: {settings_path.parent}")
if settings_path.is_symlink():
    raise SystemExit(f"[agent-bus] refusing symlinked settings file: {settings_path}")
if settings_path.exists() and not settings_path.is_file():
    raise SystemExit(f"[agent-bus] settings path is not a regular file: {settings_path}")

try:
    if settings_path.exists():
        mode = stat.S_IMODE(settings_path.lstat().st_mode)
        raw_text = settings_path.read_text(encoding="utf-8")
        data = json.loads(raw_text) if raw_text.strip() else {}
    else:
        mode = 0o600
        data = {}
except PermissionError as exc:
    warn_manual(f"permission denied: {exc}")
    sys.exit(0)
except (json.JSONDecodeError, UnicodeDecodeError) as exc:
    warn_manual(f"invalid or non-strict JSON: {exc}")
    sys.exit(0)

if not isinstance(data, dict):
    warn_manual("top-level JSON value is not an object")
    sys.exit(0)

perms = data.get("permissions")
if perms is None:
    perms = {}
    data["permissions"] = perms
elif not isinstance(perms, dict):
    warn_manual("\"permissions\" is not a JSON object")
    sys.exit(0)

_check_deny_conflicts(perms.get("deny"))

allow = perms.get("allow")
if allow is None:
    allow = []
    perms["allow"] = allow
elif not isinstance(allow, list):
    warn_manual("\"permissions.allow\" is not a JSON array")
    sys.exit(0)

missing = [rule for rule in rules if rule not in allow]
if not missing:
    print(f"[agent-bus] Antigravity sandbox allowlist already up to date in {settings_path}.")
    sys.exit(0)

allow.extend(missing)
payload = json.dumps(data, indent=2) + "\n"

try:
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    if settings_path.exists():
        stamp = f"{time.time_ns()}.{os.getpid()}"
        backup = settings_path.with_name(f"{settings_path.name}.bak.agent-bus-{stamp}")
        shutil.copy2(settings_path, backup)
        os.chmod(backup, mode)
    fd, tmp_name = tempfile.mkstemp(prefix=settings_path.name + ".", dir=str(settings_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, settings_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
except PermissionError as exc:
    warn_manual(f"permission denied: {exc}")
    sys.exit(0)

joined = ", ".join(missing)
print(
    f"[agent-bus] Added {joined} to {settings_path}; "
    "run \"agy server restart\" to apply the updated sandbox allowlist."
)
' "${AGY_SETTINGS}"
