#!/usr/bin/env python3
"""Antigravity (agy) native lifecycle hook for agent-bus (strictly local, zero network I/O).

Handles SessionStart, PreInvocation, and Stop events using camelCase protojson payloads:
- SessionStart: registers `agy:<conversationId>` with workspace `cwd` and optional AGENT_BUS_* env.
  Subagent conversations (payload subagent/parent/agent fields, Antigravity's on-disk
  `<brain>/<parent>/.system_generated/subagents/<conv_id>.json` record, or
  `AGENT_BUS_SUBAGENT=1` / `AGENT_BUS_PARENT_SESSION`) register as `--role subagent --listen off`
  (plus `--parent` when known) unless explicitly overridden via `AGENT_BUS_ROLE` / `AGENT_BUS_LISTEN`.
- PreInvocation: reads session state FIRST under one shared deadline (never heartbeat-first:
  that flips a reaped `offline+off` row to `busy+off` and strands it deaf). Tri-state rules:
  `missing` -> lazy-register; live + `listen=off` -> still heartbeat (stays alive, stays deaf);
  `offline`/`stopped` + `listen=off` -> no heartbeat, no resurrection; `offline`/`stopped` +
  listening -> re-register (fresh pid), then proceed. Listening sessions drain unread mail as
  one coalesced `injectSteps` systemMessage (`--urgent-only` mid-turn or while a background
  `agent-bus wait` holds the session flock; urgent+normal at turn start otherwise; never `low`).
- Stop: reads state first (never heartbeats a reaped `offline+off` row into `idle+off`),
  never traps subagents — subagent payloads, `role == 'subagent'`, and
  `listen_mode == 'off'` all return `{}` immediately. Otherwise, if `!continuationActive`:
  1. Delivers unread mail arriving during the turn (`--urgent-only` if waiter is active,
     urgent+normal otherwise) via `{"decision": "continue", ...}`.
  2. On clean `NO_TOOL_CALL` completion with no active background waiter, prompts `agy` once
     to arm `agent-bus wait --once --heartbeat --coalesce-ms 1500` so idle push wakes work
     proactively via kernel kqueue with zero polling.

Every invocation appends exactly one outcome line to `<bus_root>/agy-hook.log`
(`$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`; `AGENT_BUS_AGY_HOOK_LOG=off` disables) so hook
failures are diagnosable instead of silent. All subprocess calls in one invocation share a
single ~8s deadline, inside hooks.json's 10s timeout.
"""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path

_ALLOWED_LISTEN = frozenset({"off", "normal", "all"})
_ALLOWED_MODES = frozenset({"peer", "orchestrator", "subagent-host"})
_DEAD_STATUS = frozenset({"offline", "stopped"})
_LOG_MAX_BYTES = 256 * 1024
_SAFE_CONV_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SUBAGENT_PAYLOAD_KEYS = (
    "isSubagent",
    "is_subagent",
    "parentConversationId",
    "parent_conversation_id",
    "parentSessionId",
    "parent_session_id",
    "subagent",
    "subagentDescriptor",
    "agent_id",
    "agentId",
    "agent_type",
    "agentType",
    "subagent_type",
    "subagentType",
)
_PARENT_PAYLOAD_KEYS = (
    "parentConversationId",
    "parent_conversation_id",
    "parentSessionId",
    "parent_session_id",
)


def _deadline() -> float:
    """One shared monotonic deadline for all bus calls in this hook invocation."""
    raw = os.environ.get("AGENT_BUS_AGY_HOOK_DEADLINE", "").strip()
    try:
        budget = float(raw) if raw else 8.0
    except ValueError:
        budget = 8.0
    return time.monotonic() + max(budget, 0.05)


def _bus_root() -> Path:
    env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
    return Path(env_dir).expanduser() if env_dir else Path(f"/tmp/agent-bus-{os.getuid()}")


def _sanitize(value: str, max_len: int) -> str:
    """One-line log field: CR/LF/control chars become spaces, length bounded."""
    cleaned = "".join(" " if (ord(ch) < 32 or ord(ch) == 127) else ch for ch in str(value))
    return cleaned.strip()[:max_len]


def _log_outcome(event: str, outcome: str, rc: int | None, cwd: str, err: str = "") -> None:
    """Append one outcome line to <bus_root>/agy-hook.log. Best-effort, never raises.

    Hardened open: O_NOFOLLOW|O_NONBLOCK + fstat (regular file, our uid, 0o600) so a planted
    symlink/FIFO cannot redirect or stall the hook. Rotates atomically past 256KB.
    Root itself is lstat-checked like paths.ensure_root: real dir, our uid, no group/other
    write bits (root.stat() would follow a planted symlink and ignore 0o777).
    """
    if os.environ.get("AGENT_BUS_AGY_HOOK_LOG", "").strip().lower() == "off":
        return
    try:
        root = _bus_root()
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        rst = os.lstat(root)
        if (
            not stat.S_ISDIR(rst.st_mode)
            or rst.st_uid != os.getuid()
            or (rst.st_mode & 0o022) != 0
        ):
            return
        path = root / "agy-hook.log"
        line = (
            f"{int(time.time())} event={_sanitize(event, 32) or '-'} "
            f"outcome={_sanitize(outcome, 48)} "
            f"rc={rc if rc is not None else '-'} cwd={_sanitize(Path(cwd).name, 64) or '-'}"
            + (f" err={_sanitize(err, 200)}" if err else "")
            + "\n"
        )
        for _attempt in range(2):
            fd = os.open(
                path,
                os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CREAT | os.O_APPEND | os.O_WRONLY,
                0o600,
            )
            try:
                fst = os.fstat(fd)
                if not stat.S_ISREG(fst.st_mode) or fst.st_uid != os.getuid():
                    return
                if fst.st_size > _LOG_MAX_BYTES and _attempt == 0:
                    # Concurrent hooks may race this rotation; os.replace is atomic, so a
                    # loser either rotates the fresh file or fails — on failure we still
                    # write the line below instead of silently dropping logging forever.
                    try:
                        os.replace(path, path.with_name(path.name + ".1"))
                        os.close(fd)
                        fd = -1
                        continue
                    except OSError:
                        pass
                os.fchmod(fd, 0o600)
                os.write(fd, line.encode("utf-8", "replace"))
                return
            finally:
                if fd >= 0:
                    os.close(fd)
    except Exception:
        return


def _bus_bin() -> str:
    for candidate in (
        Path.home() / ".local" / "bin" / "agent-bus",
        Path.home() / ".local" / "lib" / "agent-bus" / "bin" / "agent-bus",
    ):
        # isfile first: os.access(X_OK) is also true for directories.
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return str(candidate)
    return "agent-bus"


def _run_bus(args: list[str], deadline: float) -> tuple[str | None, int | None, str]:
    """Run a bus call within the shared deadline. Returns (stdout, rc, bounded stderr tail)."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None, None, "deadline-exceeded"
    try:
        proc = subprocess.run(
            [_bus_bin(), *args],
            capture_output=True,
            text=True,
            timeout=remaining,
            check=False,
        )
    except subprocess.TimeoutExpired:
        # str(TimeoutExpired) embeds the full argv (--cwd/--alias/--model): never log it.
        return None, None, "timeout"
    except (OSError, subprocess.SubprocessError) as exc:
        detail = type(exc).__name__
        errno = getattr(exc, "errno", None)
        if errno is not None:
            detail = f"{detail}:{errno}"
        return None, None, detail
    tail = proc.stderr.strip().replace("\r", " ").replace("\n", " ")[-200:]
    if proc.returncode != 0:
        return None, proc.returncode, tail
    return proc.stdout.strip() or None, proc.returncode, tail


def _brain_roots(payload: dict, conv_id: str) -> list[Path]:
    roots: list[Path] = []
    seen: set[str] = set()

    def _add(candidate: Path | None) -> None:
        if candidate is None:
            return
        key = str(candidate)
        if key not in seen and candidate.is_dir():
            seen.add(key)
            roots.append(candidate)

    artifact_dir = str(payload.get("artifactDirectoryPath") or "").strip()
    if artifact_dir:
        p = Path(artifact_dir).expanduser()
        _add(p.parent if p.name == conv_id else None)
    transcript = str(payload.get("transcriptPath") or "").strip()
    if transcript:
        for parent in Path(transcript).expanduser().parents:
            if parent.name == conv_id:
                _add(parent.parent)
                break
    env_brain = os.environ.get("AGENT_BUS_AGY_BRAIN_DIR", "").strip()
    if env_brain:
        _add(Path(env_brain).expanduser())
    if not roots:
        for app_dir in ("antigravity-cli", "antigravity", "antigravity-ide"):
            _add(Path.home() / ".gemini" / app_dir / "brain")
    return roots


def _find_agy_parent(payload: dict, conv_id: str) -> str | None:
    env_parent = os.environ.get("AGENT_BUS_PARENT_SESSION", "").strip()
    if env_parent:
        return env_parent
    for key in _PARENT_PAYLOAD_KEYS:
        val = str(payload.get(key) or "").strip()
        if val:
            return val if ":" in val else f"agy:{val}"
    if not conv_id or not _SAFE_CONV_ID_RE.fullmatch(conv_id):
        return None
    marker = f"{conv_id}.json"
    for root in _brain_roots(payload, conv_id):
        try:
            with os.scandir(root) as it:
                for entry in it:
                    if entry.name == conv_id or not entry.is_dir(follow_symlinks=False):
                        continue
                    sub_path = os.path.join(entry.path, ".system_generated", "subagents", marker)
                    if os.path.isfile(sub_path):
                        return f"agy:{entry.name}"
        except OSError:
            continue
    return None


def _is_subagent(payload: dict, conv_id: str = "") -> bool:
    if os.environ.get("AGENT_BUS_SUBAGENT", "").strip().lower() in ("1", "true", "yes", "on"):
        return True
    if os.environ.get("AGENT_BUS_PARENT_SESSION", "").strip():
        return True
    if any(payload.get(key) for key in _SUBAGENT_PAYLOAD_KEYS):
        return True
    return _find_agy_parent(payload, conv_id) is not None


def _register_args(
    session_id: str,
    cwd: str,
    is_subagent: bool = False,
    parent_session_id: str | None = None,
) -> list[str]:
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
    if parent_session_id:
        reg_args.extend(["--parent", parent_session_id])
    env_alias = os.environ.get("AGENT_BUS_ALIAS", "").strip()
    if env_alias:
        reg_args.extend(["--alias", env_alias])
    env_model = os.environ.get("AGENT_BUS_MODEL", "").strip()
    if env_model:
        reg_args.extend(["--model", env_model])
    return reg_args


def _session_state(session_id: str, deadline: float) -> dict:
    """Tri-state whoami: missing | error | row(status, listen_mode, mode, role, waiter_active)."""
    raw, rc, tail = _run_bus(["--session", session_id, "--json", "whoami"], deadline)
    if raw is None:
        return {"state": "error", "rc": rc, "err": tail or "whoami-failed"}
    try:
        parsed = json.loads(raw)
    except ValueError:
        return {"state": "error", "rc": rc, "err": "whoami-unparseable"}
    sess = parsed.get("session")
    if not parsed.get("registered") or not isinstance(sess, dict):
        return {"state": "missing", "rc": rc}
    return {
        "state": "row",
        "status": str(sess.get("status") or ""),
        "listen_mode": str(sess.get("listen_mode") or "off"),
        "mode": str(sess.get("mode") or "peer"),
        "role": str(sess.get("role") or "peer"),
        "waiter_active": bool(parsed.get("waiter_active", False)),
        "rc": rc,
    }


def _wait_command(mode: str, session_id: str) -> str:
    # Pin the waiter to this conversation: process-level env ids can go stale when agy switches conversations.
    cmd = f"agent-bus --session {session_id} wait --once --heartbeat --coalesce-ms 1500"
    return f"{cmd} --queues" if mode == "subagent-host" else cmd


def _auto_wait_enabled() -> bool:
    raw = os.environ.get("AGENT_BUS_AGY_AUTO_WAIT", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def _main() -> int:
    deadline = _deadline()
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
    event = str(payload.get("hookEventName") or "")
    cwd = str(payload.get("cwd") or os.getcwd())

    def finish(outcome: str, rc: int | None, response: dict, err: str = "") -> int:
        _log_outcome(event, outcome, rc, cwd, err)
        print(json.dumps(response))
        return 0

    if os.environ.get("AGENT_BUS_BRIDGE", "").strip().lower() in ("1", "true", "yes"):
        return finish("bail:bridge-off", None, {})

    if not conv_id:
        return finish("bail:no-conversation-id", None, {})

    session_id = f"agy:{conv_id}"
    parent_session_id = _find_agy_parent(payload, conv_id)
    is_subagent = _is_subagent(payload, conv_id) or parent_session_id is not None
    register_args = _register_args(session_id, cwd, is_subagent, parent_session_id)

    if event == "SessionStart":
        _out, rc, tail = _run_bus(register_args, deadline)
        outcome = "registered" if rc == 0 else "error:register"
        return finish(outcome, rc, {}, "" if rc == 0 else tail)

    if event == "PreInvocation":
        state = _session_state(session_id, deadline)
        if state["state"] == "error":
            return finish("error:state", state.get("rc"), {}, state.get("err", ""))
        if state["state"] == "missing":
            # Register lazily if SessionStart did not run (e.g., resumed conversation),
            # then re-read state so env/subagent listen-off is honored below.
            _out, rc, tail = _run_bus(register_args, deadline)
            if rc != 0:
                return finish("error:register", rc, {}, tail)
            state = _session_state(session_id, deadline)
            if state["state"] != "row":
                err = state.get("err", "") if state["state"] == "error" else "still-missing"
                return finish("error:state", state.get("rc"), {}, err)
        status = state["status"]
        listen_mode = state["listen_mode"]
        if status in _DEAD_STATUS:
            if listen_mode == "off":
                # Reaped/deregistered: never heartbeat (no busy+off flip), never resurrect.
                return finish("bail:offline-off", state.get("rc"), {})
            # offline/stopped but listening (impossible for deliberately deregistered rows,
            # which always carry listen=off): re-register to re-attest a fresh pid, then
            # re-read state so an AGENT_BUS_LISTEN=off override is honored below instead
            # of draining the inbox of a now-deaf session.
            _out, rc, tail = _run_bus(register_args, deadline)
            if rc != 0:
                return finish("error:register", rc, {}, tail)
            refreshed = _session_state(session_id, deadline)
            if refreshed["state"] == "error":
                return finish("error:state", refreshed.get("rc"), {}, refreshed.get("err", ""))
            if refreshed["state"] == "row":
                state = refreshed
                status = state["status"]
                listen_mode = state["listen_mode"]
        _out, rc, tail = _run_bus(["--session", session_id, "heartbeat", "--status", "busy"], deadline)
        if rc != 0:
            return finish("error:heartbeat", rc, {}, tail)
        if status not in _DEAD_STATUS and listen_mode == "off":
            # Deliberately deaf but live: heartbeated above so reap_stale leaves it alone.
            return finish("deaf-live", rc, {})
        role = state.get("role", "peer")
        if role == "subagent" or (
            is_subagent and not os.environ.get("AGENT_BUS_LISTEN", "").strip()
        ):
            return finish("bail:subagent", rc, {})
        waiter_active = bool(state.get("waiter_active"))
        try:
            invocation_num = int(payload.get("invocationNum") or 0)
        except (TypeError, ValueError):
            invocation_num = 0
        inbox_args = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"]
        # Mid-turn or while a background waiter is armed, preempt only on urgent mail so
        # normal mail stays coalesced cleanly for turn-end / waiter delivery.
        if waiter_active or invocation_num > 1:
            inbox_args.append("--urgent-only")
        raw_inbox, rc, tail = _run_bus(inbox_args, deadline)
        if raw_inbox:
            try:
                parsed = json.loads(raw_inbox)
                if int(parsed.get("count", 0)) > 0 and parsed.get("digest"):
                    return finish(
                        "inbox",
                        rc,
                        {
                            "injectSteps": [
                                {
                                    "systemMessage": {
                                        "systemMessage": str(parsed["digest"])
                                    }
                                }
                            ]
                        },
                    )
            except ValueError:
                pass
        if rc != 0:
            return finish("error:inbox", rc, {}, tail)
        return finish("ok", rc, {})

    if event == "Stop":
        if payload.get("continuationActive") or is_subagent:
            # Never trap a subagent in the Stop hook; let it terminate.
            return finish("bail:continuation-or-subagent", None, {})
        # State FIRST (same doctrine as PreInvocation): heartbeating idle before the
        # triage would flip a reaped offline+off row to idle+off for no benefit.
        state = _session_state(session_id, deadline)
        if state["state"] != "row":
            err = state.get("err", "") if state["state"] == "error" else "missing"
            return finish("error:state", state.get("rc"), {}, err)
        listen_mode = state["listen_mode"]
        mode = state["mode"]
        role = state["role"]
        waiter_active = bool(state.get("waiter_active"))
        if listen_mode == "off" or role == "subagent":
            return finish("bail:off-or-subagent", state.get("rc"), {})
        _out, rc, tail = _run_bus(["--session", session_id, "heartbeat", "--status", "idle"], deadline)
        if rc != 0:
            return finish("error:heartbeat", rc, {}, tail)

        inbox_args = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"]
        if waiter_active:
            inbox_args.append("--urgent-only")
        raw_inbox, rc, tail = _run_bus(inbox_args, deadline)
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
                    return finish("continue:inbox", rc, {"decision": "continue", "reason": reason})
            except ValueError:
                pass

        term_reason = str(payload.get("terminationReason") or "")
        if not waiter_active and _auto_wait_enabled() and term_reason == "NO_TOOL_CALL":
            cmd = _wait_command(mode, session_id)
            return finish(
                "continue:arm-wait",
                rc,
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
                },
            )

        if rc != 0:
            return finish("error:inbox", rc, {}, tail)
        return finish("ok", rc, {})

    return finish("bail:unknown-event", None, {})


def main() -> int:
    """Never fail the hook: any unexpected error logs error:exception and emits {}."""
    try:
        return _main()
    except Exception as exc:
        _log_outcome("", "error:exception", None, "", type(exc).__name__)
        print("{}")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
