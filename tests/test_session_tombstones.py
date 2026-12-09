"""Tests for session tombstones: harness session-store lookup and retirement on `peers`."""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    fanout_tasks,
    list_peers,
    register_session,
    send_message,
)
from agent_bus.tombstone import SessionStores, StoreIndex  # noqa: E402

PROJ = "proj-tomb"


def _make_stores(base: Path) -> SessionStores:
    claude = base / "claude"
    (claude / "projects" / "-Users-x-repo").mkdir(parents=True)
    (claude / "projects" / "-Users-x-repo" / "c-live.jsonl").write_text("{}\n")
    pi = base / "pi"
    (pi / "sessions" / "--Users-x-repo--").mkdir(parents=True)
    (pi / "sessions" / "--Users-x-repo--" / "2026-12-01T00-00-00-000Z_p-live.jsonl").write_text("{}\n")
    agy_cli = base / "agy-cli" / "conversations"
    agy_ide = base / "agy-ide" / "conversations"
    agy_cli.mkdir(parents=True)
    agy_ide.mkdir(parents=True)
    (agy_cli / "a-cli.db").write_text("")
    (agy_ide / "a-ide.db").write_text("")
    oc_db = base / "opencode" / "opencode.db"
    oc_db.parent.mkdir(parents=True)
    oc = sqlite3.connect(str(oc_db))
    oc.execute("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)")
    oc.execute("INSERT INTO session_v2 VALUES ('ses_live')")
    oc.commit()
    oc.close()
    return SessionStores(claude_dir=claude, pi_dir=pi, agy_dirs=(agy_cli, agy_ide), opencode_db=oc_db)


class StoreIndexTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.stores = _make_stores(self.base)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_present_and_missing_per_harness(self) -> None:
        idx = StoreIndex(self.stores)
        cases = {
            ("claude", "c-live"): "present",
            ("claude", "c-gone"): "missing",
            ("claude-headless", "c-live"): "present",
            ("pi", "p-live"): "present",
            ("pi", "p-gone"): "missing",
            ("agy", "a-cli"): "present",
            ("agy", "a-ide"): "present",
            ("agy", "a-gone"): "missing",
            ("opencode", "ses_live"): "present",
            ("opencode", "ses_gone"): "missing",
            ("human", "me"): "unknown",
            ("mystery", "x"): "unknown",
        }
        for (harness, native), want in cases.items():
            with self.subTest(harness=harness, native=native):
                self.assertEqual(idx.state(harness, native), want)

    def test_missing_store_roots_are_unknown(self) -> None:
        empty = self.base / "nowhere"
        stores = SessionStores(claude_dir=empty, pi_dir=empty, agy_dirs=(empty,), opencode_db=empty / "x.db")
        idx = StoreIndex(stores)
        for harness in ("claude", "pi", "agy", "opencode"):
            self.assertEqual(idx.state(harness, "anything"), "unknown", harness)

    def test_corrupt_or_unknown_opencode_db_is_unknown(self) -> None:
        bad = self.base / "bad.db"
        bad.write_bytes(b"not a database at all" * 10)
        self.assertEqual(StoreIndex(SessionStores(opencode_db=bad)).state("opencode", "x"), "unknown")
        other = self.base / "other.db"
        oc = sqlite3.connect(str(other))
        oc.execute("CREATE TABLE something_else (id TEXT)")
        oc.commit()
        oc.close()
        self.assertEqual(StoreIndex(SessionStores(opencode_db=other)).state("opencode", "x"), "unknown")


class TombstoneOnPeersTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "bus"
        self.conn = open_db(self.root)
        self.stores = _make_stores(self.base)
        self.now = int(time.time())
        self._reg("pi:orch")

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _reg(self, sid: str, alias: str | None = None) -> None:
        register_session(self.conn, session_id=sid, project=PROJ, cwd=str(self.base), alias=alias,
                         pid=os.getpid(), now=self.now, root=self.root)

    def _set(self, sid: str, status: str) -> None:
        self.conn.execute("UPDATE sessions SET status = ?, stopped_at = ? WHERE session_id = ?", (status, self.now, sid))

    def _row(self, sid: str) -> sqlite3.Row:
        return self.conn.execute("SELECT * FROM sessions WHERE session_id = ?", (sid,)).fetchone()

    def _peers(self, include_offline: bool = False) -> list[str]:
        rows = list_peers(self.conn, project=PROJ, include_offline=include_offline, stores=self.stores, now=self.now)
        return [r["session_id"] for r in rows]

    def test_offline_missing_is_tombstoned_and_hidden(self) -> None:
        self._reg("claude:c-gone", alias="gone")
        self._set("claude:c-gone", "offline")
        self.assertNotIn("claude:c-gone", self._peers())
        self.assertIn("claude:c-gone", self._peers(include_offline=True))
        row = self._row("claude:c-gone")
        self.assertIsNotNone(row["tombstoned_at"])
        self.assertIsNone(row["alias"])
        audit = self.conn.execute(
            "SELECT COUNT(*) FROM audit_events WHERE event_type = 'session.tombstoned' AND actor_session = ?",
            ("claude:c-gone",),
        ).fetchone()[0]
        self.assertEqual(audit, 1)

    def test_offline_present_untouched(self) -> None:
        self._reg("claude:c-live")
        self._set("claude:c-live", "offline")
        self._peers()
        self.assertIsNone(self._row("claude:c-live")["tombstoned_at"])

    def test_online_missing_untouched(self) -> None:
        self._reg("pi:p-gone")
        self._peers()
        row = self._row("pi:p-gone")
        self.assertIsNone(row["tombstoned_at"])
        self.assertEqual(row["status"], "online")

    def test_stopped_slot_tombstoned_and_alias_freed(self) -> None:
        self._reg("agy:a-gone", alias="worker1")
        self._set("agy:a-gone", "stopped")
        self._peers()
        self.assertIsNotNone(self._row("agy:a-gone")["tombstoned_at"])
        self._reg("agy:a-cli", alias="worker1")
        self.assertEqual(self._row("agy:a-cli")["alias"], "worker1")

    def test_queued_mail_orphaned_acked_kept(self) -> None:
        self._reg("opencode:ses_gone", alias="oc")
        queued = send_message(self.conn, from_session="pi:orch", to_target="opencode:ses_gone", kind="query",
                              subject="q", body="b", project=PROJ, root=self.root)
        acked = send_message(self.conn, from_session="pi:orch", to_target="opencode:ses_gone", kind="query",
                             subject="q2", body="b", project=PROJ, root=self.root)
        self.conn.execute("UPDATE messages SET state = 'acked' WHERE id = ?", (acked["id"],))
        self._set("opencode:ses_gone", "offline")
        self._peers()
        state = {m: self.conn.execute("SELECT state FROM messages WHERE id = ?", (m,)).fetchone()[0]
                 for m in (queued["id"], acked["id"])}
        self.assertEqual(state, {queued["id"]: "orphaned", acked["id"]: "acked"})

    def test_sends_to_tombstoned_rejected(self) -> None:
        self._reg("pi:p-gone", alias="old")
        self._set("pi:p-gone", "offline")
        self._peers()
        before = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        for call in (
            lambda: send_message(self.conn, from_session="pi:orch", to_target="pi:p-gone", kind="query",
                                 subject="s", body="b", project=PROJ, root=self.root),
            lambda: fanout_tasks(self.conn, from_session="pi:orch", to_target="pi:p-gone", subject="s",
                                 slices=["a"], project=PROJ, root=self.root),
        ):
            with self.assertRaises(FirewallError) as ctx:
                call()
            self.assertEqual(ctx.exception.code, "SESSION_TOMBSTONED")
        with self.assertRaises(FirewallError) as ctx:
            send_message(self.conn, from_session="pi:orch", to_target="@old", kind="query",
                         subject="s", body="b", project=PROJ, root=self.root)
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], before)

    def test_reregister_revives(self) -> None:
        self._reg("claude:c-gone")
        self._set("claude:c-gone", "offline")
        self._peers()
        self._reg("claude:c-gone")
        row = self._row("claude:c-gone")
        self.assertIsNone(row["tombstoned_at"])
        self.assertEqual(row["status"], "online")

    def test_unknown_store_never_tombstones(self) -> None:
        self._reg("claude:c-gone")
        self._set("claude:c-gone", "offline")
        nowhere = self.base / "nowhere"
        list_peers(self.conn, project=PROJ, stores=SessionStores(claude_dir=nowhere), now=self.now)
        self.assertIsNone(self._row("claude:c-gone")["tombstoned_at"])


class MigrationV5Tests(unittest.TestCase):
    def test_v4_db_gains_tombstoned_at(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "bus"
            conn = open_db(root)
            conn.execute("ALTER TABLE sessions DROP COLUMN tombstoned_at")
            conn.execute("PRAGMA user_version = 4")
            conn.close()
            conn = open_db(root)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            conn.close()
        self.assertIn("tombstoned_at", cols)
        self.assertGreaterEqual(SCHEMA_VERSION, 5)


if __name__ == "__main__":
    unittest.main()
