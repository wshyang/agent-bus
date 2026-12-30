#!/usr/bin/env python3
"""Claude Code SessionStart / Stop hook for agent-bus (strictly local, zero network I/O)."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

_SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9._:\/-]{1,128}$")
_ALLOWED_LISTEN = frozenset({"off", "normal", "all"})
_ALLOWED_MODES = frozenset({"peer", "orchestrator", "subagent-host"})
_SUBAGENT_PAYLOAD_KEYS = (
    "is_subagent",
    "isSubagent",
    "subagent",
    "parent_session_id",
    "parentSessionId",
    "parentConversationId",
    "agent_id",
    "agentId",
    "agent_type",
    "agentType",
    "subagent_type",
    "subagentType",
)
_PARENT_PAYLOAD_KEYS = ("parent_session_id", "parentSessionId", "parentConversationId")


def _parent_session_id(payload: dict) -> str | None:
    env_parent = os.environ.get("AGENT_BUS_PARENT_SESSION", "").strip()
    if env_parent:
        return env_parent
    for key in _PARENT_PAYLOAD_KEYS:
        val = str(payload.get(key) or "").strip()
        if val:
            return val if ":" in val else f"claude:{val}"
    return None


def _is_subagent(payload: dict) -> bool:
    if os.environ.get("AGENT_BUS_SUBAGENT", "").strip().lower() in ("1", "true", "yes", "on"):
        return True
    if os.environ.get("AGENT_BUS_PARENT_SESSION", "").strip():
        return True
    return any(payload.get(key) for key in _SUBAGENT_PAYLOAD_KEYS)


def _register_args(
    session_id: str,
    cwd: str,
    payload: dict,
    is_subagent: bool,
    parent_session_id: str | None,
) -> list[str]:
    args = ["--session", session_id, "--json", "register", "--cwd", cwd]
    env_listen = os.environ.get("AGENT_BUS_LISTEN", "").strip().lower()
    if env_listen in _ALLOWED_LISTEN:
        args.extend(["--listen", env_listen])
    elif is_subagent:
        args.extend(["--listen", "off"])
    env_role = os.environ.get("AGENT_BUS_ROLE", "").strip()
    if env_role:
        args.extend(["--role", env_role])
    elif is_subagent:
        args.extend(["--role", "subagent"])
    env_mode = os.environ.get("AGENT_BUS_MODE", "").strip().lower()
    if env_mode in _ALLOWED_MODES:
        args.extend(["--mode", env_mode])
    if parent_session_id:
        args.extend(["--parent", parent_session_id])
    env_alias = os.environ.get("AGENT_BUS_ALIAS", "").strip()
    if env_alias:
        args.extend(["--alias", env_alias])
    hook_model = payload.get("model")
    env_model = (os.environ.get("AGENT_BUS_MODEL") or "").strip()
    chosen_model = ""
    if isinstance(hook_model, str) and _SAFE_MODEL_RE.match(hook_model.strip()):
        chosen_model = hook_model.strip()
    elif _SAFE_MODEL_RE.match(env_model):
        chosen_model = env_model
    if chosen_model:
        args.extend(["--model", chosen_model])
    return args


def _bus_bin() -> str:
    candidate = Path.home() / ".local" / "bin" / "agent-bus"
    return str(candidate) if candidate.exists() else "agent-bus"


def _run_bus(args: list[str]) -> str | None:
    try:
        proc = subprocess.run(
            [_bus_bin(), *args],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def _bus_root() -> Path:
    env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
    return Path(env_dir).expanduser() if env_dir else Path(f"/tmp/agent-bus-{os.getuid()}")


def _write_owner_pointer(raw_register: str | None, session_id: str) -> None:
    """Record the current session id for this Claude process so its long-lived monitor can follow
    /clear and /resume, which change the session id without restarting the monitor."""
    try:
        pid = int((json.loads(raw_register or "{}") or {}).get("pid") or 0)
    except (ValueError, TypeError, AttributeError):
        return
    if pid <= 1:
        return
    path = _bus_root() / "owners" / f"claude-{pid}"
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(session_id, encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def main() -> int:
    # A child of `agent-bus headless claude`: the worker owns bus identity, so stay silent.
    if os.environ.get("AGENT_BUS_BRIDGE", "").strip().lower() in ("1", "true", "yes"):
        print("{}")
        return 0
    event = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            payload = {}
    except ValueError:
        payload = {}

    raw_sid = str(
        payload.get("session_id")
        or os.environ.get("CLAUDE_CODE_SESSION_ID")
        or ""
    ).strip()
    if not raw_sid:
        print("{}")
        return 0

    session_id = f"claude:{raw_sid}"
    cwd = str(payload.get("cwd") or os.getcwd())
    is_subagent = _is_subagent(payload)
    parent_session_id = _parent_session_id(payload)

    if event == "session_start":
        raw = _run_bus(_register_args(session_id, cwd, payload, is_subagent, parent_session_id))
        # Subagents share the host process; never let them steal the parent's monitor pointer.
        if not is_subagent:
            _write_owner_pointer(raw, session_id)
        print("{}")
        return 0

    if event == "user_prompt":
        # UserPromptSubmit stdout reaches model context: emit only empty JSON.
        _run_bus(["--session", session_id, "heartbeat", "--status", "busy"])
        print("{}")
        return 0

    if event == "stop":
        if payload.get("stop_hook_active") or is_subagent:
            print("{}")
            return 0
        _run_bus(["--session", session_id, "heartbeat", "--status", "idle"])
        raw_who = _run_bus(["--session", session_id, "--json", "whoami"])
        listen_mode = "off"
        role = "peer"
        if raw_who:
            try:
                sess = json.loads(raw_who).get("session") or {}
                listen_mode = str(sess.get("listen_mode") or "off")
                role = str(sess.get("role") or "peer")
            except ValueError:
                pass
        if listen_mode == "off" or role == "subagent":
            print("{}")
            return 0
        raw_inbox = _run_bus(
            ["--session", session_id, "--json", "inbox", "--unread-only", "--urgent-only", "--auto-ack-info"]
        )
        if raw_inbox:
            try:
                parsed = json.loads(raw_inbox)
                if int(parsed.get("count", 0)) > 0 and parsed.get("digest"):
                    print(
                        json.dumps(
                            {
                                "decision": "block",
                                "reason": f"Urgent local agent-bus message arrived:\n\n{parsed['digest']}",
                            }
                        )
                    )
                    return 0
            except ValueError:
                pass
        print("{}")
        return 0

    print("{}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
