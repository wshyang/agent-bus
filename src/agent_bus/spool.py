"""Per-session append-only NDJSON wake spools, kernel kqueue watcher, and waiter locks."""

from __future__ import annotations

import errno
import json
import os
import select
import sqlite3
import time
from pathlib import Path
from typing import Any

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

from .db import after_commit
from .filters import evaluate_sender_filter
from .firewall import compact_claimable
from .identity import model_matches
from .paths import spool_path, waiter_lock_path


def _write_spool(
    session_id: str,
    record: dict[str, Any],
    root: Path | None = None,
) -> Path:
    path = spool_path(session_id, root)
    payload = (json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n").encode(
        "utf-8"
    )
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, payload)
    finally:
        os.close(fd)
    return path


def append_spool(
    session_id: str,
    record: dict[str, Any],
    root: Path | None = None,
    *,
    conn: sqlite3.Connection | None = None,
) -> Path:
    path = spool_path(session_id, root)
    if conn is not None:
        rec_copy = dict(record)
        after_commit(conn, lambda: _write_spool(session_id, rec_copy, root))
        return path
    return _write_spool(session_id, record, root)


def touch_spool(
    session_id: str,
    root: Path | None = None,
    *,
    conn: sqlite3.Connection | None = None,
) -> None:
    """Bump spool mtime (triggers kqueue NOTE_ATTRIB) without appending bytes."""
    def _do_touch() -> None:
        path = spool_path(session_id, root)
        try:
            if path.exists():
                os.utime(path, None)
        except OSError:
            pass

    if conn is not None:
        after_commit(conn, _do_touch)
    else:
        _do_touch()


def acquire_waiter_lock(session_id: str, root: Path | None = None) -> int | None:
    """Acquire non-blocking exclusive flock for an active `agent-bus wait` process.

    Returns an open file descriptor to hold until exit, or None if another live
    waiter already holds the lock for this session.
    """
    if fcntl is None:  # pragma: no cover
        return -1
    path = waiter_lock_path(session_id, root)
    fd = os.open(str(path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
            return None
        raise
    try:
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
    except OSError:
        pass
    return fd


def release_waiter_lock(fd: int | None) -> None:
    """Release an acquired waiter lock descriptor (never unlinks the lockfile)."""
    if fd is None or fd < 0:
        return
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def is_waiter_active(session_id: str, root: Path | None = None) -> bool:
    """Return True iff another live `agent-bus wait` holds the session's flock."""
    if fcntl is None:  # pragma: no cover
        return False
    path = waiter_lock_path(session_id, root)
    if not path.exists():
        return False
    try:
        fd = os.open(str(path), os.O_RDWR)
    except FileNotFoundError:
        return False
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        return False
    except OSError as exc:
        if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
            return True
        return False
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


class SpoolWatcher:
    """Zero-polling kernel file-event watcher for a session spool (kqueue on macOS/BSD)."""

    def __init__(self, session_id: str, root: Path | None = None) -> None:
        self._path = spool_path(session_id, root)
        self._kq: Any = None
        self._fd: int | None = None
        self.uses_kqueue = False
        if hasattr(select, "kqueue") and hasattr(select, "KQ_FILTER_VNODE"):
            try:
                self._kq = select.kqueue()
                self._open_and_register()
                self.uses_kqueue = True
            except OSError:
                self.close()

    def _open_and_register(self) -> None:
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        self._path.touch(mode=0o600, exist_ok=True)
        fd = os.open(str(self._path), os.O_RDONLY)
        self._fd = fd
        fflags = (
            select.KQ_NOTE_WRITE
            | select.KQ_NOTE_EXTEND
            | select.KQ_NOTE_DELETE
            | select.KQ_NOTE_RENAME
            | select.KQ_NOTE_ATTRIB
        )
        ev = select.kevent(
            fd,
            filter=select.KQ_FILTER_VNODE,
            flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
            fflags=fflags,
        )
        self._kq.control([ev], 0, 0)

    def wait(self, timeout: float) -> tuple[bool, bool]:
        """Block up to `timeout` seconds for spool activity.

        Returns `(event_fired, content_written)`.
        """
        wait_s = max(0.01, float(timeout))
        if not self.uses_kqueue or self._kq is None:
            time.sleep(min(0.2, wait_s))
            return False, False
        try:
            events = self._kq.control([], 4, wait_s)
        except InterruptedError:
            return True, False
        except OSError:
            time.sleep(min(0.2, wait_s))
            return True, False
        if not events:
            return False, False
        reopen = False
        written = False
        for ev in events:
            ff = int(ev.fflags)
            if ff & (select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME):
                reopen = True
            if ff & (select.KQ_NOTE_WRITE | select.KQ_NOTE_EXTEND):
                written = True
        if reopen:
            try:
                self._open_and_register()
            except OSError:
                pass
        return True, written

    def close(self) -> None:
        if self._kq is not None:
            try:
                self._kq.close()
            except OSError:
                pass
            self._kq = None
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        self.uses_kqueue = False


def read_spool_since(
    session_id: str,
    offset: int = 0,
    root: Path | None = None,
) -> tuple[list[dict[str, Any]], int]:
    path = spool_path(session_id, root)
    if not path.exists():
        return [], 0
    size = path.stat().st_size
    if size < offset:
        offset = 0
    if size == offset:
        return [], offset

    with path.open("rb") as fh:
        fh.seek(offset)
        raw = fh.read()
    last_nl = raw.rfind(b"\n")
    if last_nl == -1:
        return [], offset

    consumed = raw[: last_nl + 1]
    new_offset = offset + len(consumed)
    records: list[dict[str, Any]] = []
    for line in consumed.decode("utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                records.append(obj)
        except ValueError:
            continue
    return records, new_offset


def build_wake_record(msg: dict[str, Any], target_type: str) -> dict[str, Any]:
    return {
        "id": msg["id"],
        "thread_id": msg["thread_id"],
        "kind": msg["kind"],
        "priority": msg["priority"],
        "interrupt": msg["priority"] == "urgent",
        "project": msg["project"],
        "from_session": msg["from_session"],
        "to_target": msg["to_target"],
        "subject": msg["subject"],
        "created_at": msg["created_at"],
        "target_type": target_type,
    }


def emit_spool_notifications(
    conn: sqlite3.Connection,
    msg: dict[str, Any],
    target_type: str,
    target_info: dict[str, Any],
    root: Path | None = None,
) -> list[str]:
    """Write wake records to recipient spool(s). Never pushes `low` priority messages."""
    if msg["priority"] == "low":
        return []

    notified: list[str] = []
    rec = build_wake_record(msg, target_type)

    if target_type in ("direct", "alias"):
        recipient = msg.get("resolved_to")
        if recipient and evaluate_sender_filter(
            conn, recipient_session=recipient, sender_session=msg["from_session"],
            sender_verified=msg.get("sender_verified") == 1,
            project=msg.get("project"), now=int(msg.get("created_at") or 0),
        ).action == "allow":
            append_spool(recipient, rec, root, conn=conn)
            notified.append(recipient)
        return notified

    if target_type == "board":
        recipients = list(target_info.get("recipients") or [])
        for sid in recipients:
            if sid != msg["from_session"] and evaluate_sender_filter(
                conn, recipient_session=sid, sender_session=msg["from_session"],
                sender_verified=msg.get("sender_verified") == 1,
                project=msg.get("project"), now=int(msg.get("created_at") or 0),
            ).action == "allow":
                append_spool(sid, rec, root, conn=conn)
                notified.append(sid)
        return notified

    if target_type == "queue":
        q_harness = target_info["harness"]
        q_role = target_info["role"]
        req_model = msg.get("required_model")
        rows = conn.execute(
            "SELECT session_id, harness, role, mode, listen_mode, status, model "
            "FROM sessions WHERE project = ? AND status NOT IN ('offline','stopped','paused_quota') "
            "AND session_id != ?",
            (msg["project"], msg["from_session"]),
        ).fetchall()
        for row in rows:
            if q_harness != "any" and row["harness"] != q_harness:
                continue
            if row["role"] != q_role and row["role"] != "any":
                continue
            if not model_matches(row["model"], req_model):
                continue
            if not compact_claimable(msg.get("compact_after"), str(row["harness"])):
                continue
            if row["mode"] == "subagent-host" or row["listen_mode"] != "off":
                if evaluate_sender_filter(
                    conn, recipient_session=row["session_id"], sender_session=msg["from_session"],
                    sender_verified=msg.get("sender_verified") == 1,
                    project=msg.get("project"), now=int(msg.get("created_at") or 0),
                ).action != "allow":
                    continue
                append_spool(row["session_id"], rec, root, conn=conn)
                notified.append(row["session_id"])
        return notified

    if target_type == "project":
        rows = conn.execute(
            "SELECT session_id FROM sessions "
            "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ?",
            (msg["project"], msg["from_session"]),
        ).fetchall()
        for row in rows:
            if evaluate_sender_filter(
                conn, recipient_session=row["session_id"], sender_session=msg["from_session"],
                sender_verified=msg.get("sender_verified") == 1,
                project=msg.get("project"), now=int(msg.get("created_at") or 0),
            ).action != "allow":
                continue
            append_spool(row["session_id"], rec, root, conn=conn)
            notified.append(row["session_id"])
        return notified

    return notified
