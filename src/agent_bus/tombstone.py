"""Tombstone bus Sessions whose harness session no longer exists on disk.

Read-only on harness stores: we list directory names and open the opencode DB with `mode=ro`.
Lookup is tri-state; only a readable store that lacks the id ("missing") retires a Session.
"""

from __future__ import annotations

import os
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from .db import immediate_tx, record_audit

FileState = Literal["present", "missing", "unknown"]
_UNKNOWN: None = None  # index value meaning "store not readable"


@dataclass(frozen=True)
class SessionStores:
    """Where each harness keeps its sessions. A None store means "cannot tell" (unknown)."""

    claude_dir: Path | None = None  # <dir>/projects/*/<id>.jsonl
    pi_dir: Path | None = None  # <dir>/sessions/*/*_<id>.jsonl
    agy_dirs: tuple[Path, ...] = ()  # <dir>/<id>.db
    opencode_db: Path | None = None  # table session_v2 / session, column id

    @classmethod
    def from_env(cls) -> SessionStores:
        home = Path.home()
        data_home = Path(os.environ.get("XDG_DATA_HOME") or home / ".local" / "share")
        return cls(
            claude_dir=Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude"),
            pi_dir=Path(os.environ.get("PI_CODING_AGENT_DIR") or home / ".pi" / "agent"),
            agy_dirs=(
                home / ".gemini" / "antigravity-cli" / "conversations",
                home / ".gemini" / "antigravity" / "conversations",
            ),
            opencode_db=data_home / "opencode" / "opencode.db",
        )


def _subdir_files(parent: Path, suffix: str) -> list[str] | None:
    """File names ending in `suffix` one level below `parent`, or None if `parent` is unreadable."""
    try:
        subdirs = [e.path for e in os.scandir(parent) if e.is_dir()]
    except OSError:
        return None
    names: list[str] = []
    for sub in subdirs:
        try:
            names.extend(e.name for e in os.scandir(sub) if e.name.endswith(suffix))
        except OSError:
            return None
    return names


def _claude_ids(stores: SessionStores) -> set[str] | None:
    if stores.claude_dir is None:
        return _UNKNOWN
    names = _subdir_files(stores.claude_dir / "projects", ".jsonl")
    return None if names is None else {n.removesuffix(".jsonl") for n in names}


def _pi_ids(stores: SessionStores) -> set[str] | None:
    if stores.pi_dir is None:
        return _UNKNOWN
    names = _subdir_files(stores.pi_dir / "sessions", ".jsonl")
    # pi names files <timestamp>_<id>.jsonl
    return None if names is None else {n.removesuffix(".jsonl").rsplit("_", 1)[-1] for n in names}


def _agy_ids(stores: SessionStores) -> set[str] | None:
    found: set[str] = set()
    readable = False
    for d in stores.agy_dirs:
        try:
            found.update(e.name.removesuffix(".db") for e in os.scandir(d) if e.name.endswith(".db"))
            readable = True
        except OSError:
            continue  # the IDE or CLI may simply not be installed
    return found if readable else _UNKNOWN


def _opencode_ids(stores: SessionStores) -> set[str] | None:
    if stores.opencode_db is None or not stores.opencode_db.is_file():
        return _UNKNOWN
    try:
        conn = sqlite3.connect(f"{stores.opencode_db.resolve().as_uri()}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return _UNKNOWN
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        known = [t for t in ("session_v2", "session") if t in tables]
        if not known:
            return _UNKNOWN  # layout changed: never read that as "every session deleted"
        return {str(r[0]) for t in known for r in conn.execute(f"SELECT id FROM {t}")}
    except sqlite3.Error:
        return _UNKNOWN
    finally:
        conn.close()


_LOADERS = {
    "claude": _claude_ids,
    "claude-headless": _claude_ids,
    "pi": _pi_ids,
    "agy": _agy_ids,
    "opencode": _opencode_ids,
}


class StoreIndex:
    """Per-call cache: each harness store is scanned at most once."""

    def __init__(self, stores: SessionStores) -> None:
        self._stores = stores
        self._ids: dict[str, set[str] | None] = {}

    def state(self, harness: str, native_id: str) -> FileState:
        loader = _LOADERS.get(harness)
        if loader is None:
            return "unknown"
        if harness not in self._ids:
            self._ids[harness] = loader(self._stores)
        ids = self._ids[harness]
        if ids is None:
            return "unknown"
        return "present" if native_id in ids else "missing"


def tombstone_dead_sessions(conn: sqlite3.Connection, *, stores: SessionStores, now: int) -> list[str]:
    """Tombstone offline/stopped Sessions whose harness session is gone. Returns tombstoned ids."""
    rows = conn.execute(
        "SELECT session_id, harness, native_session_id FROM sessions "
        "WHERE status IN ('offline','stopped') AND tombstoned_at IS NULL"
    ).fetchall()
    index = StoreIndex(stores)  # scanned outside the write transaction
    missing = [r for r in rows if index.state(str(r["harness"]), str(r["native_session_id"])) == "missing"]
    if not missing:
        return []

    done: list[str] = []
    with immediate_tx(conn):
        for r in missing:
            sid = str(r["session_id"])
            row = conn.execute("SELECT project, alias FROM sessions WHERE session_id = ?", (sid,)).fetchone()
            cur = conn.execute(
                "UPDATE sessions SET status = 'offline', tombstoned_at = ?, alias = NULL, listen_mode = 'off' "
                "WHERE session_id = ? AND status IN ('offline','stopped') AND tombstoned_at IS NULL",
                (now, sid),
            )
            if cur.rowcount != 1:
                continue  # re-registered meanwhile
            orphaned = conn.execute(
                "UPDATE messages SET state = 'orphaned' WHERE resolved_to = ? AND state IN ('queued','delivered')",
                (sid,),
            ).rowcount
            record_audit(
                conn,
                str(row["project"]),
                "session.tombstoned",
                sid,
                f"Session {sid} tombstoned: harness session file is gone",
                {"reason": "session_file_missing", "harness": str(r["harness"]),
                 "alias": row["alias"], "orphaned_messages": orphaned},
                now,
            )
            done.append(sid)
    return done
