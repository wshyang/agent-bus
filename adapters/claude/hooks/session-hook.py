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

    if event == "session_start":
        reg_args = ["--session", session_id, "--json", "register", "--cwd", cwd]
        _hook_model = payload.get("model")
        _env_model = (os.environ.get("AGENT_BUS_MODEL") or "").strip()
        _chosen_model = ""
        if isinstance(_hook_model, str) and _SAFE_MODEL_RE.match(_hook_model.strip()):
            _chosen_model = _hook_model.strip()
        elif _SAFE_MODEL_RE.match(_env_model):
            _chosen_model = _env_model
        if _chosen_model:
            reg_args += ["--model", _chosen_model]
        raw = _run_bus(reg_args)
        _write_owner_pointer(raw, session_id)
        print("{}")
        return 0

    if event == "user_prompt":
        # UserPromptSubmit stdout reaches model context: emit only empty JSON.
        _run_bus(["--session", session_id, "heartbeat", "--status", "busy"])
        print("{}")
        return 0

    if event == "stop":
        if payload.get("stop_hook_active"):
            print("{}")
            return 0
        _run_bus(["--session", session_id, "heartbeat", "--status", "idle"])
        raw_who = _run_bus(["--session", session_id, "--json", "whoami"])
        listen_mode = "off"
        if raw_who:
            try:
                listen_mode = str(
                    (json.loads(raw_who).get("session") or {}).get("listen_mode") or "off"
                )
            except ValueError:
                pass
        if listen_mode == "off":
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
