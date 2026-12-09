#!/usr/bin/env python3
"""Antigravity (agy) native lifecycle hook for agent-bus (strictly local, zero network I/O).

Handles SessionStart, PreInvocation, and Stop events using camelCase protojson payloads:
- SessionStart: registers `agy:<conversationId>` with workspace `cwd` and optional AGENT_BUS_* env.
  Subagent conversations (payload `isSubagent`/`parentConversationId`/`subagent`, or
  `AGENT_BUS_SUBAGENT=1`) register as `--role subagent --listen off` unless explicitly
  overridden via `AGENT_BUS_ROLE` / `AGENT_BUS_LISTEN`.
- PreInvocation: refreshes heartbeat; if `listen_mode != 'off'`, drains unread mail as one
  coalesced `injectSteps` systemMessage (`--urgent-only` mid-turn or when a background
  `agent-bus wait` holds the session flock; urgent+normal at turn start otherwise; never `low`).
- Stop: never traps subagents — subagent payloads, `role == 'subagent'`, and
  `listen_mode == 'off'` all return `{}` immediately. Otherwise, if `!continuationActive`:
  1. Delivers unread mail arriving during the turn (`--urgent-only` if waiter is active,
     urgent+normal otherwise) via `{"decision": "continue", ...}`.
  2. On clean `NO_TOOL_CALL` completion with no active background waiter, prompts `agy` once
     to arm `agent-bus wait --once --heartbeat --coalesce-ms 1500` so idle push wakes work
     proactively via kernel kqueue with zero polling.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

_ALLOWED_LISTEN = frozenset({"off", "normal", "all"})
_ALLOWED_MODES = frozenset({"peer", "orchestrator", "subagent-host"})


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


def _is_subagent(payload: dict) -> bool:
    if os.environ.get("AGENT_BUS_SUBAGENT", "").strip().lower() in ("1", "true", "yes"):
        return True
    return bool(
        payload.get("isSubagent")
        or payload.get("parentConversationId")
        or payload.get("subagent")
    )


def _register_args(session_id: str, cwd: str, is_subagent: bool = False) -> list[str]:
    reg_args = ["--session", session_id, "register", "--cwd", cwd]
    env_listen = os.environ.get("AGENT_BUS_LISTEN", "").strip().lower()
    if env_listen in _ALLOWED_LISTEN:
        reg_args.extend(["--listen", env_listen])
    elif is_subagent and not env_listen:
        reg_args.extend(["--listen", "off"])
    env_role = os.environ.get("AGENT_BUS_ROLE", "").strip()
    if env_role:
        reg_args.extend(["--role", env_role])
    elif is_subagent:
        reg_args.extend(["--role", "subagent"])
    env_mode = os.environ.get("AGENT_BUS_MODE", "").strip().lower()
    if env_mode in _ALLOWED_MODES:
        reg_args.extend(["--mode", env_mode])
    env_alias = os.environ.get("AGENT_BUS_ALIAS", "").strip()
    if env_alias:
        reg_args.extend(["--alias", env_alias])
    env_model = os.environ.get("AGENT_BUS_MODEL", "").strip()
    if env_model:
        reg_args.extend(["--model", env_model])
    return reg_args


def _session_state(session_id: str) -> tuple[str, str, str, bool]:
    raw = _run_bus(["--session", session_id, "--json", "whoami"])
    if not raw:
        return "off", "peer", "peer", False
    try:
        parsed = json.loads(raw)
        sess = parsed.get("session") or {}
        return (
            str(sess.get("listen_mode") or "off"),
            str(sess.get("mode") or "peer"),
            str(sess.get("role") or "peer"),
            bool(parsed.get("waiter_active", False)),
        )
    except ValueError:
        return "off", "peer", "peer", False


def _wait_command(mode: str, session_id: str) -> str:
    # Pin the waiter to this conversation: process-level env ids can go stale when agy switches conversations.
    cmd = f"agent-bus --session {session_id} wait --once --heartbeat --coalesce-ms 1500"
    return f"{cmd} --queues" if mode == "subagent-host" else cmd


def _auto_wait_enabled() -> bool:
    raw = os.environ.get("AGENT_BUS_AGY_AUTO_WAIT", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def main() -> int:
    if os.environ.get("AGENT_BUS_BRIDGE", "").strip().lower() in ("1", "true", "yes"):
        print("{}")
        return 0

    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            payload = {}
    except ValueError:
        payload = {}

    conv_id = str(
        payload.get("conversationId")
        or os.environ.get("ANTIGRAVITY_CONVERSATION_ID")
        or ""
    ).strip()
    if not conv_id:
        print("{}")
        return 0

    session_id = f"agy:{conv_id}"
    event = str(payload.get("hookEventName") or "")
    cwd = str(payload.get("cwd") or os.getcwd())
    is_subagent = _is_subagent(payload)

    if event == "SessionStart":
        _run_bus(_register_args(session_id, cwd, is_subagent))
        print("{}")
        return 0

    if event == "PreInvocation":
        # Register lazily if SessionStart did not run (e.g., resumed conversation).
        if _run_bus(["--session", session_id, "heartbeat", "--status", "busy"]) is None:
            _run_bus(_register_args(session_id, cwd, is_subagent))
        listen_mode, _mode, _role, waiter_active = _session_state(session_id)
        if listen_mode == "off":
            print("{}")
            return 0
        try:
            invocation_num = int(payload.get("invocationNum") or 0)
        except (TypeError, ValueError):
            invocation_num = 0
        inbox_args = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"]
        # Mid-turn or while a background waiter is armed, preempt only on urgent mail so
        # normal mail stays coalesced cleanly for turn-end / waiter delivery.
        if waiter_active or invocation_num > 1:
            inbox_args.append("--urgent-only")
        raw_inbox = _run_bus(inbox_args)
        if raw_inbox:
            try:
                parsed = json.loads(raw_inbox)
                if int(parsed.get("count", 0)) > 0 and parsed.get("digest"):
                    print(
                        json.dumps(
                            {
                                "injectSteps": [
                                    {
                                        "systemMessage": {
                                            "systemMessage": str(parsed["digest"])
                                        }
                                    }
                                ]
                            }
                        )
                    )
                    return 0
            except ValueError:
                pass
        print("{}")
        return 0

    if event == "Stop":
        if payload.get("continuationActive") or is_subagent:
            # Never trap a subagent in the Stop hook; let it terminate.
            print("{}")
            return 0
        _run_bus(["--session", session_id, "heartbeat", "--status", "idle"])
        listen_mode, mode, role, waiter_active = _session_state(session_id)
        if listen_mode == "off" or role == "subagent":
            print("{}")
            return 0

        inbox_args = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"]
        if waiter_active:
            inbox_args.append("--urgent-only")
        raw_inbox = _run_bus(inbox_args)
        if raw_inbox:
            try:
                parsed = json.loads(raw_inbox)
                if int(parsed.get("count", 0)) > 0 and parsed.get("digest"):
                    reason = f"Local agent-bus message arrived:\n\n{parsed['digest']}"
                    if not waiter_active and _auto_wait_enabled():
                        cmd = _wait_command(mode, session_id)
                        reason += (
                            f"\n\nBefore ending your turn, arm `{cmd}` in the background via "
                            "run_command (WaitMsBeforeAsync=500, IsDaemon=false, BypassSandbox=false, "
                            "omit NotificationTimeoutSeconds) for proactive zero-polling push."
                        )
                    print(json.dumps({"decision": "continue", "reason": reason}))
                    return 0
            except ValueError:
                pass

        term_reason = str(payload.get("terminationReason") or "")
        if not waiter_active and _auto_wait_enabled() and term_reason == "NO_TOOL_CALL":
            cmd = _wait_command(mode, session_id)
            print(
                json.dumps(
                    {
                        "decision": "continue",
                        "reason": (
                            f"agent-bus live listening is enabled (listen={listen_mode}) with no active "
                            f"background waiter. Start `{cmd}` in the background using run_command "
                            "(WaitMsBeforeAsync=500, IsDaemon=false, BypassSandbox=false, omit "
                            "NotificationTimeoutSeconds) so incoming peer messages wake this session "
                            "proactively via kernel kqueue with zero polling, then end your turn briefly. "
                            "(Run `agent-bus listen off` to disable live listening.)"
                        ),
                    }
                )
            )
            return 0

        print("{}")
        return 0

    print("{}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
