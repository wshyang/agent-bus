"""Headless Claude Code worker: waits for bus orders, runs each through `claude -p`, replies, optionally compacts.

This is the one sanctioned place where agent-bus spawns a Harness CLI: the user launches
`agent-bus headless claude` explicitly, and the worker owns its `claude` child process.
"""

from __future__ import annotations

import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import DEFAULT_CLAIM_TTL, trust
from .db import open_db
from .firewall import format_untrusted_message, inline_limit_for_kind, stage_artifact
from .messaging import (
    ack_messages,
    deregister_session,
    heartbeat_session,
    register_session,
    release_claim,
    reply_message,
    wait_for_messages,
)

HEADLESS_HARNESS = "claude-headless"
DEFAULT_PERMISSION_MODE = "bypassPermissions"
DEFAULT_TIMEOUT_SECS = 1800.0
KEEPALIVE_SECS = 30.0
RUN_KINDS = {"task.assign": "task.result", "query": "reply"}
STDERR_TAIL_BYTES = 2000
BLOCKER_LIMIT_BYTES = 4000
TRUNCATION_NOTE_BYTES = 512
_STOP_STATUSES = ("listen_off", "parent_gone", "already_waiting")


class WorkerStopped(Exception):
    """The waiter reported the worker should stop (listen off, parent gone, duplicate waiter)."""


@dataclass(frozen=True)
class HeadlessConfig:
    session_id: str
    cwd: str
    claude_bin: str = "claude"
    permission_mode: str = DEFAULT_PERMISSION_MODE
    timeout: float = DEFAULT_TIMEOUT_SECS
    keepalive_secs: float = KEEPALIVE_SECS
    extra_args: tuple[str, ...] = field(default_factory=tuple)
    root: Path | None = None
    accept_from: tuple[str, ...] | None = None  # None = run any sender (legacy, warned)

    @property
    def claude_session(self) -> str:
        return self.session_id.split(":", 1)[1]


@dataclass(frozen=True)
class ClaudeRun:
    result: str | None  # None on failure
    error: str
    spawned: bool  # claude started, so a session transcript may now exist


def _truncate_utf8(text: str, limit: int) -> str:
    return text.encode("utf-8")[:limit].decode("utf-8", errors="ignore")


def _build_prompt(msg: dict[str, Any]) -> str:
    # The untrusted frame always starts with "[agent-bus ...", so a body can never become a slash command.
    return format_untrusted_message(msg) + "\n"


def _spawn(cfg: HeadlessConfig, prompt: str, session_flag: str, keepalive: Callable[[], None]) -> ClaudeRun:
    cmd = [
        cfg.claude_bin, "-p", "--output-format", "json",
        "--permission-mode", cfg.permission_mode,
        session_flag, cfg.claude_session,
        *cfg.extra_args,
    ]
    env = {**os.environ, "AGENT_BUS_BRIDGE": "1"}
    try:
        proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, cwd=cfg.cwd, env=env,
        )
    except OSError as exc:
        return ClaudeRun(None, f"could not start {cfg.claude_bin!r}: {exc}", spawned=False)

    deadline = time.monotonic() + cfg.timeout
    pending_input: str | None = prompt
    while True:
        try:
            stdout, stderr = proc.communicate(
                input=pending_input, timeout=max(0.1, min(cfg.keepalive_secs, deadline - time.monotonic()))
            )
            break
        except subprocess.TimeoutExpired:
            pending_input = None  # already written; retrying communicate must not resend
            if time.monotonic() >= deadline:
                proc.kill()
                proc.communicate()
                return ClaudeRun(None, f"claude -p timed out after {cfg.timeout:.0f}s", spawned=True)
            keepalive()

    tail = (stderr or "")[-STDERR_TAIL_BYTES:]
    try:
        out = json.loads(stdout)
    except ValueError:
        out = None
    if not isinstance(out, dict):
        return ClaudeRun(None, f"claude -p exit {proc.returncode}, no JSON output. stderr:\n{tail}", spawned=True)
    result = str(out.get("result") or "")
    if proc.returncode != 0 or out.get("is_error"):
        no_turns = not out.get("num_turns")
        err = result or f"claude -p exit {proc.returncode}. stderr:\n{tail}"
        return ClaudeRun(None, ("NO_TURNS:" if no_turns else "") + err, spawned=True)
    return ClaudeRun(result, "", spawned=True)


def _run_claude(cfg: HeadlessConfig, prompt: str, *, started: bool, keepalive: Callable[[], None]) -> ClaudeRun:
    if not started:
        run = _spawn(cfg, prompt, "--session-id", keepalive)
        return ClaudeRun(run.result, run.error.removeprefix("NO_TURNS:"), run.spawned)
    run = _spawn(cfg, prompt, "--resume", keepalive)
    resume_never_started = run.result is None and run.spawned and (
        run.error.startswith("NO_TURNS:") or "no JSON output" in run.error
    )
    if resume_never_started:
        # Session missing (first run died before creating it, or bad --session-uuid): start it fresh.
        run = _spawn(cfg, prompt, "--session-id", keepalive)
    return ClaudeRun(run.result, run.error.removeprefix("NO_TURNS:"), run.spawned)


def _fit_result(msg_id: str, text: str, limit: int, root: Path | None) -> tuple[str, list[str]]:
    data = text.encode("utf-8")
    if len(data) <= limit:
        return (text or "(empty result)"), []
    path = stage_artifact(f"{msg_id}-result.md", data, root)
    head = _truncate_utf8(text, limit - TRUNCATION_NOTE_BYTES)
    return f"{head}\n\n[truncated; full result ({len(data)} bytes) in artifact {path}]", [str(path)]


def _keepalive_for(conn: sqlite3.Connection, cfg: HeadlessConfig, msg: dict[str, Any]) -> Callable[[], None]:
    def keepalive() -> None:
        heartbeat_session(conn, session_id=cfg.session_id)
        conn.execute(
            "UPDATE messages SET claim_expires_at = ? WHERE id = ? AND claimed_by = ? AND state = 'claimed'",
            (int(time.time()) + DEFAULT_CLAIM_TTL, str(msg["id"]), cfg.session_id),
        )

    return keepalive


def _reply(
    conn: sqlite3.Connection, cfg: HeadlessConfig, msg: dict[str, Any], kind: str, body: str, artifacts: list[str]
) -> None:
    reply_message(
        conn, from_session=cfg.session_id, parent_msg_id=str(msg["id"]), kind=kind, body=body,
        artifacts=artifacts or None, root=cfg.root,
    )


def _rejection(conn: sqlite3.Connection, cfg: HeadlessConfig, msg: dict[str, Any]) -> str | None:
    """Why --accept-from refuses this message, or None to run it.

    Gate (passcodes retired, schema v12): sender in --accept-from, PID-attested
    at send time, and the send-time snapshot tuple (pid, pid_start) still matches
    the sender's current registration — a restarted or re-registered sender
    incarnation never executes.
    """
    if cfg.accept_from is None:
        return None
    sender = str(msg["from_session"])
    if sender not in cfg.accept_from or msg.get("sender_verified") != 1:
        return f"UNTRUSTED_SENDER: {sender} is not a PID-attested sender in --accept-from"
    row = conn.execute(
        "SELECT pid, pid_start FROM sessions WHERE session_id = ?", (sender,)
    ).fetchone()
    if (
        row is None
        or msg.get("sender_pid") is None
        or int(msg["sender_pid"]) != int(row["pid"])
        or str(msg.get("sender_pid_start")) != str(row["pid_start"])
    ):
        return f"UNTRUSTED_SENDER: {sender} snapshot does not match its current pid/start incarnation"
    return None


def handle_message(conn: sqlite3.Connection, cfg: HeadlessConfig, msg: dict[str, Any], *, started: bool) -> bool:
    """Process one inbox message. Returns whether the claude session may now exist."""
    reply_kind = RUN_KINDS.get(str(msg["kind"]))
    if reply_kind is None or msg.get("visibility") == "board":
        # Board posts are public and come from anyone; never execute them, never answer on the board.
        ack_messages(conn, session_id=cfg.session_id, message_ids=[str(msg["id"])])
        return started
    rejection = _rejection(conn, cfg, msg)
    if rejection is not None:
        _reply(conn, cfg, msg, "blocker", rejection, [])
        return started

    keepalive = _keepalive_for(conn, cfg, msg)
    run = _run_claude(cfg, _build_prompt(msg), started=started, keepalive=keepalive)
    started = started or run.spawned
    if run.result is None:
        body = _truncate_utf8(f"Headless claude worker failed:\n{run.error}", BLOCKER_LIMIT_BYTES)
        _reply(conn, cfg, msg, "blocker", body, [])
        return started

    body, artifacts = _fit_result(str(msg["id"]), run.result, inline_limit_for_kind(reply_kind), cfg.root)
    _reply(conn, cfg, msg, reply_kind, body, artifacts)
    self_row = conn.execute(
        "SELECT auto_compact FROM sessions WHERE session_id = ?", (cfg.session_id,)
    ).fetchone()
    self_auto_compact = self_row is not None and "auto_compact" in self_row.keys() and int(self_row["auto_compact"]) == 1
    if msg.get("compact_after") or self_auto_compact:
        compact = _run_claude(cfg, "/compact\n", started=True, keepalive=keepalive)
        if compact.result is None:
            print(f"agent-bus headless: /compact failed: {compact.error}", file=sys.stderr)
    return started


def _requeue(conn: sqlite3.Connection, cfg: HeadlessConfig, msg: dict[str, Any]) -> None:
    msg_id = str(msg["id"])
    if msg.get("claimed_by") == cfg.session_id:
        release_claim(conn, session_id=cfg.session_id, message_id=msg_id)
        return
    conn.execute(
        "UPDATE messages SET state = 'queued', delivered_at = NULL "
        "WHERE id = ? AND state = 'delivered' AND resolved_to = ?",
        (msg_id, cfg.session_id),
    )


def run_once(
    conn: sqlite3.Connection, cfg: HeadlessConfig, *, started: bool, timeout: float = 0.0, queues: bool = False
) -> bool:
    res = wait_for_messages(
        session_id=cfg.session_id, timeout=timeout, heartbeat_interval=int(cfg.keepalive_secs),
        include_queues=queues, auto_claim=queues, root=cfg.root,
    )
    if res["status"] in _STOP_STATUSES:
        raise WorkerStopped(res["status"])
    batch = ([res["claimed_task"]] if res.get("claimed_task") else []) + list(res.get("messages") or [])
    done = 0
    try:
        for msg in batch:
            try:
                started = handle_message(conn, cfg, msg, started=started)
            except Exception as exc:  # one bad message (cancelled, too large, ...) must not kill the worker
                print(f"agent-bus headless: message {msg.get('id')} failed: {exc}", file=sys.stderr)
                started = True  # claude may have run before the failure; --resume falls back if not
            done += 1
    finally:
        for msg in batch[done:]:  # interrupted mid-batch: hand undone work back to the bus
            _requeue(conn, cfg, msg)
    return started


def _raise_exit(signum: int, _frame: object) -> None:
    raise SystemExit(0)


def run_worker(
    *,
    session_uuid: str | None,
    cwd: str,
    project: str | None,
    alias: str | None,
    role: str,
    claude_bin: str,
    permission_mode: str,
    timeout: float,
    queues: bool,
    extra_args: list[str],
    root: Path | None,
    accept_from: list[str] | None = None,
) -> int:
    try:
        native = str(uuid.UUID(session_uuid)) if session_uuid else str(uuid.uuid4())
    except ValueError as exc:
        raise ValueError(f"--session-uuid must be a UUID, got {session_uuid!r}") from exc
    cfg = HeadlessConfig(
        session_id=f"{HEADLESS_HARNESS}:{native}", cwd=cwd, claude_bin=claude_bin,
        permission_mode=permission_mode, timeout=timeout, extra_args=tuple(extra_args), root=root,
        accept_from=tuple(accept_from) if accept_from else None,
    )
    if permission_mode == "bypassPermissions" and cfg.accept_from is None:
        print(
            "agent-bus headless: WARNING permission mode bypassPermissions - any session that can "
            "message this worker can run commands as you. Pass --accept-from <session> and prefer "
            "running inside an agent-bus worktree.",
            file=sys.stderr,
        )
    conn = open_db(root)
    signal.signal(signal.SIGTERM, _raise_exit)
    signal.signal(signal.SIGINT, _raise_exit)
    register_session(
        conn, session_id=cfg.session_id, project=project, cwd=cwd, alias=alias, role=role,
        mode="subagent-host" if queues else "peer", listen_mode="normal", pid=os.getpid(), root=root,
    )
    print(f"agent-bus headless: registered {cfg.session_id}", file=sys.stderr)
    started = session_uuid is not None  # explicit uuid: try --resume first (falls back if missing)
    try:
        while True:
            started = run_once(conn, cfg, started=started, queues=queues)
    except WorkerStopped as stop:
        print(f"agent-bus headless: stopping ({stop})", file=sys.stderr)
        return 0
    finally:
        conn.close()
        # Fresh connection: a signal may have interrupted an open transaction on the old one.
        final = open_db(root)
        try:
            deregister_session(final, session_id=cfg.session_id, root=root)
        finally:
            final.close()
