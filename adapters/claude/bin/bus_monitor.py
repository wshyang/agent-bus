#!/usr/bin/env python3
"""Claude Code plugin monitor for agent-bus (strictly local, zero network I/O).

Responsibilities:
- Identifies this session via CLAUDE_CODE_SESSION_ID -> `claude:<sid>`.
- Heartbeats every 30s while parent Claude process is alive.
- Watches `/tmp/agent-bus-$UID/spools/claude_<safe_sid>.ndjson`.
- Stays 100% silent (zero stdout) when `listen_mode == 'off'` (no context pollution).
- Emits coalesced untrusted digests (1.5s window for normal, immediate for urgent)
  when listening is enabled.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

HEARTBEAT_INTERVAL = 30.0
COALESCE_SECS = 1.5
POLL_SECS = 0.25
_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _bus_bin() -> str:
    candidate = Path.home() / ".local" / "bin" / "agent-bus"
    return str(candidate) if candidate.exists() else "agent-bus"


def _bus_root() -> Path:
    env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path(f"/tmp/agent-bus-{os.getuid()}")


def _spool_path(session_id: str) -> Path:
    safe = _SAFE_RE.sub("_", session_id.strip())
    return _bus_root() / "spools" / f"{safe}.ndjson"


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


def _owner_pointer_path(raw_register: str | None) -> Path | None:
    """`<bus>/owners/claude-<owner_pid>`, shared with the SessionStart hook; None if pid unknown."""
    try:
        pid = int((json.loads(raw_register or "{}") or {}).get("pid") or 0)
    except (ValueError, TypeError, AttributeError):
        return None
    return _bus_root() / "owners" / f"claude-{pid}" if pid > 1 else None


def _write_text_atomic(path: Path | None, text: str) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def _read_owner_pointer(path: Path | None) -> str | None:
    if path is None:
        return None
    try:
        sid = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    # Only accept a well-formed claude session id (file is local, but never trust content blindly).
    return sid if sid.startswith("claude:") and 7 < len(sid) <= 200 and "\n" not in sid else None


def _parent_alive(ppid: int) -> bool:
    if ppid <= 1:
        return False
    try:
        os.kill(ppid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


def _session_state(session_id: str) -> tuple[str, str, str]:
    raw = _run_bus(["--session", session_id, "--json", "whoami"])
    if not raw:
        return "off", "peer", "peer"
    try:
        sess = json.loads(raw).get("session") or {}
        return (
            str(sess.get("listen_mode") or "off"),
            str(sess.get("mode") or "peer"),
            str(sess.get("role") or "peer"),
        )
    except ValueError:
        return "off", "peer", "peer"


def main() -> int:
    # A child of `agent-bus headless claude`: the worker owns bus identity, so never register.
    if os.environ.get("AGENT_BUS_BRIDGE", "").strip().lower() in ("1", "true", "yes"):
        return 0
    sid_raw = (sys.argv[1] if len(sys.argv) > 1 else "").strip()
    if not sid_raw or "${" in sid_raw:
        sid_raw = os.environ.get("CLAUDE_CODE_SESSION_ID", "").strip()
    if not sid_raw or "${" in sid_raw:
        # No session id available: idle cleanly until terminated.
        stop = False

        def _stop(_sig: int, _frame: object) -> None:
            nonlocal stop
            stop = True

        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)
        ppid = os.getppid()
        while not stop and _parent_alive(ppid):
            time.sleep(2.0)
        return 0

    session_id = f"claude:{sid_raw}"
    parent_pid = os.getppid()
    stop = False

    def _on_signal(_sig: int, _frame: object) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    # Register; the CLI resolves the owning Claude process (our direct parent is a wrapper shell).
    reg_args = ["--session", session_id, "--json", "register", "--cwd", os.getcwd()]
    env_model = os.environ.get("AGENT_BUS_MODEL", "").strip()
    if env_model:
        reg_args.extend(["--model", env_model])
    owner_ptr = _owner_pointer_path(_run_bus(reg_args))
    # Claim the pointer so a stale file from a recycled PID cannot redirect us.
    _write_text_atomic(owner_ptr, session_id)

    sp = _spool_path(session_id)
    offset = sp.stat().st_size if sp.exists() else 0
    carry = ""
    seen_ids: set[str] = set()
    last_hb = time.monotonic()
    coalesce_deadline: float | None = None
    pending_urgent = False
    pending_queues: list[dict[str, object]] = []

    def _flush() -> None:
        nonlocal coalesce_deadline, pending_urgent, pending_queues
        coalesce_deadline = None
        urgent = pending_urgent
        pending_urgent = False
        q_wakes = pending_queues
        pending_queues = []

        listen_mode, mode, role = _session_state(session_id)
        if role == "subagent" or listen_mode == "off":
            return

        raw = _run_bus(["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"])
        digest = ""
        if raw:
            try:
                parsed = json.loads(raw)
                if int(parsed.get("count", 0)) > 0:
                    digest = str(parsed.get("digest") or "")
            except ValueError:
                pass

        if not digest and q_wakes and mode == "subagent-host":
            items = [
                f"- [{q.get('priority', 'normal')}] {q.get('to_target')}: {q.get('subject')} (id={q.get('id')})"
                for q in q_wakes
            ]
            digest = (
                f"[agent-bus queue-wake count={len(q_wakes)}]\n"
                "New queued task(s) match your subagent-host role. Run `agent-bus claim` to claim atomically.\n"
                + "\n".join(items)
                + "\n[/agent-bus]"
            )

        if digest:
            # Emit one compact single-line JSON record so line-oriented monitors push atomically.
            print(
                json.dumps(
                    {
                        "source": "agent-bus",
                        "session_id": session_id,
                        "urgent": urgent,
                        "digest": digest,
                    },
                    separators=(",", ":"),
                ),
                flush=True,
            )

    while not stop and _parent_alive(parent_pid):
        # /clear and /resume change the session id in-process; SessionStart hook updates the pointer.
        current = _read_owner_pointer(owner_ptr)
        if current and current != session_id:
            session_id = current
            sp = _spool_path(session_id)
            offset, carry = (sp.stat().st_size if sp.exists() else 0), ""
            last_hb = 0.0
            # Flush now: unread mail that arrived before the switch is pushed via `inbox --unread-only`
            # (replaying the old spool would resurrect stale queue wakes).
            coalesce_deadline = time.monotonic()

        now = time.monotonic()
        if (now - last_hb) >= HEARTBEAT_INTERVAL:
            _run_bus(["--session", session_id, "heartbeat"])
            last_hb = now

        if sp.exists():
            try:
                size = sp.stat().st_size
                if size < offset:
                    offset = 0
                    carry = ""
                if size > offset:
                    with sp.open("rb") as fh:
                        fh.seek(offset)
                        chunk = fh.read().decode("utf-8", errors="replace")
                        offset = fh.tell()
                    lines = (carry + chunk).split("\n")
                    carry = lines.pop()
                    for line in lines:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            rec = json.loads(line)
                        except ValueError:
                            continue
                        if rec.get("priority") == "low":
                            continue
                        mid = str(rec.get("id") or "")
                        if mid:
                            if mid in seen_ids:
                                continue
                            seen_ids.add(mid)
                        if rec.get("target_type") == "queue":
                            pending_queues.append(rec)
                        if rec.get("interrupt") or rec.get("priority") == "urgent":
                            pending_urgent = True
                            _flush()
                        elif coalesce_deadline is None:
                            coalesce_deadline = time.monotonic() + COALESCE_SECS
            except OSError:
                pass

        if coalesce_deadline is not None and time.monotonic() >= coalesce_deadline:
            _flush()

        time.sleep(POLL_SECS)

    _run_bus(["--session", session_id, "deregister"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
