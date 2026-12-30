#!/usr/bin/env bash
# Remove the agent-bus Antigravity plugin and remove only agent-bus sandbox rules
# from agy's settings.json.
set -euo pipefail
RUNTIME_DIR="${RUNTIME_DIR:-${HOME}/.local/lib/agent-bus}"
AGY_SETTINGS="${AGY_SETTINGS:-${HOME}/.gemini/antigravity-cli/settings.json}"
TOUCH_SETTINGS="${AGENT_BUS_AGY_TOUCH_SETTINGS:-1}"

rm -rf "${AGY_PLUGIN_DIR:-${HOME}/.gemini/config/plugins/agent-bus}"

case "$(printf '%s' "${TOUCH_SETTINGS}" | tr '[:upper:]' '[:lower:]')" in
  0|false|no|off)
    exit 0
    ;;
esac

if [[ ! -e "${AGY_SETTINGS}" && ! -L "${AGY_SETTINGS}" ]]; then
  exit 0
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "[agent-bus] warning: python3 not found; skipping Antigravity settings cleanup" >&2
  exit 0
fi

python3 -c '
import json
import os
import stat
import sys
import tempfile
from pathlib import Path

settings_path = Path(sys.argv[1]).expanduser()
if settings_path.parent.is_symlink():
    raise SystemExit(f"[agent-bus] refusing symlinked settings directory: {settings_path.parent}")
if settings_path.is_symlink():
    raise SystemExit(f"[agent-bus] refusing symlinked settings file: {settings_path}")
if not settings_path.exists():
    sys.exit(0)
if not settings_path.is_file():
    raise SystemExit(f"[agent-bus] settings path is not a regular file: {settings_path}")

env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
raw_root = os.path.abspath(os.path.expanduser(env_dir)) if env_dir else f"/tmp/agent-bus-{os.getuid()}"
real_root = os.path.realpath(raw_root)
managed = {f"write_file({raw_root})", f"write_file({real_root})"}

try:
    mode = stat.S_IMODE(settings_path.lstat().st_mode)
    raw_text = settings_path.read_text(encoding="utf-8")
    data = json.loads(raw_text) if raw_text.strip() else {}
except (PermissionError, json.JSONDecodeError, UnicodeDecodeError) as exc:
    print(f"[agent-bus] warning: could not clean {settings_path} ({exc})", file=sys.stderr)
    sys.exit(0)

if not isinstance(data, dict):
    sys.exit(0)
perms = data.get("permissions")
if not isinstance(perms, dict):
    sys.exit(0)
allow = perms.get("allow")
if not isinstance(allow, list):
    sys.exit(0)

filtered = [entry for entry in allow if entry not in managed]
if len(filtered) == len(allow):
    sys.exit(0)

perms["allow"] = filtered
payload = json.dumps(data, indent=2) + "\n"

try:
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
    print(f"[agent-bus] warning: could not clean {settings_path} ({exc})", file=sys.stderr)
    sys.exit(0)

print(f"[agent-bus] Removed agent-bus sandbox allowlist rules from {settings_path}.")
' "${AGY_SETTINGS}"
