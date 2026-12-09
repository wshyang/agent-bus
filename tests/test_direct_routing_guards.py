"""Tests for direct-routing guards: self-reply, offline fail-fast, notice priority."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError, default_priority_for_kind  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    fetch_inbox,
    post_board_message,
    register_session,
    reply_message,
    send_message,
)

PROJ = "proj-guard"


class DirectRoutingGuardsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = 1_700_000_000

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _reg(self, sid: str, alias: str | None = None, pid: int | None = None) -> None:
        register_session(
            self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
            alias=alias, pid=os.getpid() if pid is None else pid,
            now=self.now, root=self.root,
        )

    def _set_status(self, sid: str, status: str) -> None:
        self.conn.execute(
            "UPDATE sessions SET status = ? WHERE session_id = ?", (status, sid)
        )

    def test_notice_default_priority_is_target_aware(self) -> None:
        self.assertEqual(default_priority_for_kind("notice", "direct"), "normal")
        self.assertEqual(default_priority_for_kind("notice", "alias"), "normal")
        self.assertEqual(default_priority_for_kind("notice", "board"), "low")
        self.assertEqual(default_priority_for_kind("notice", "project"), "low")
        self.assertEqual(default_priority_for_kind("notice"), "low")

    def test_direct_notice_send_defaults_normal(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1")
        sent = send_message(
            self.conn, from_session="agy:orch", to_target="pi:dep1", kind="notice",
            subject="Postgres restored", body="localhost:5433 is back",
            project=PROJ, now=self.now, root=self.root,
        )
        self.assertEqual(sent["priority"], "normal")

    def test_project_notice_stays_low(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1")
        sent = send_message(
            self.conn, from_session="agy:orch", to_target=f"project:{PROJ}", kind="notice",
            subject="FYI", body="heads up", project=PROJ, now=self.now, root=self.root,
        )
        ids = sent.get("message_ids") or []
        self.assertTrue(ids)
        rows = self.conn.execute(
            "SELECT priority FROM messages WHERE id IN ({})".format(
                ",".join("?" for _ in ids)
            ),
            ids,
        ).fetchall()
        self.assertTrue(all(r[0] == "low" for r in rows))

    def test_followup_reply_to_own_assign_routes_to_counterparty(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1")
        task = send_message(
            self.conn, from_session="agy:orch", to_target="pi:dep1", kind="task.assign",
            subject="Do it", body="work", project=PROJ, now=self.now, root=self.root,
        )
        follow = reply_message(
            self.conn, from_session="agy:orch", parent_msg_id=task["id"],
            kind="query", body="status?", now=self.now, root=self.root,
        )
        self.assertEqual(follow["resolved_to"], "pi:dep1")
        self.assertEqual(follow["thread_id"], task["thread_id"])

    def test_self_reply_fails_unless_allow_self(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1")
        task = send_message(
            self.conn, from_session="agy:orch", to_target="pi:dep1", kind="task.assign",
            subject="Do it", body="work", project=PROJ, now=self.now, root=self.root,
        )
        with self.assertRaises(FirewallError) as ctx:
            reply_message(
                self.conn, from_session="agy:orch", parent_msg_id=task["id"],
                kind="reply", body="note", to_target="agy:orch",
                now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "SELF_REPLY")

        self.conn.execute(
            "UPDATE messages SET resolved_to = 'agy:orch', to_target = 'agy:orch' WHERE id = ?",
            (task["id"],),
        )
        with self.assertRaises(FirewallError) as ctx2:
            reply_message(
                self.conn, from_session="agy:orch", parent_msg_id=task["id"],
                kind="reply", body="note", now=self.now, root=self.root,
            )
        self.assertEqual(ctx2.exception.code, "SELF_REPLY")

        ok = reply_message(
            self.conn, from_session="agy:orch", parent_msg_id=task["id"],
            kind="reply", body="note to self", allow_self=True,
            now=self.now, root=self.root,
        )
        self.assertEqual(ok["resolved_to"], "agy:orch")

    def test_send_to_offline_fails_fast_unless_allow_offline(self) -> None:
        self._reg("agy:orch")
        self._reg("claude:rev1")
        self._set_status("claude:rev1", "offline")
        before = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        with self.assertRaises(FirewallError) as ctx:
            send_message(
                self.conn, from_session="agy:orch", to_target="claude:rev1", kind="query",
                subject="Round 2", body="please review",
                project=PROJ, now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "RECIPIENT_OFFLINE")
        self.assertIn("claude:rev1", str(ctx.exception))
        after = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        self.assertEqual(before, after)

        queued = send_message(
            self.conn, from_session="agy:orch", to_target="claude:rev1", kind="query",
            subject="Round 2", body="please review", allow_offline=True,
            project=PROJ, now=self.now, root=self.root,
        )
        self.assertEqual(queued["resolved_to"], "claude:rev1")

    def test_send_to_stopped_alias_fails_fast_unless_allow_offline(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1", alias="dep1")
        self._set_status("pi:dep1", "stopped")
        before = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        with self.assertRaises(FirewallError) as ctx:
            send_message(
                self.conn, from_session="agy:orch", to_target="@dep1", kind="query",
                subject="s", body="b", project=PROJ, now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "RECIPIENT_OFFLINE")
        after = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        self.assertEqual(before, after)

        queued = send_message(
            self.conn, from_session="agy:orch", to_target="@dep1", kind="query",
            subject="s", body="b", allow_offline=True,
            project=PROJ, now=self.now, root=self.root,
        )
        self.assertEqual(queued["resolved_to"], "pi:dep1")

    def test_reply_to_own_unclaimed_queue_message_is_self_reply(self) -> None:
        self._reg("agy:orch")
        queued = send_message(
            self.conn, from_session="agy:orch", to_target="queue:any/worker",
            kind="task.assign", subject="work", body="b",
            project=PROJ, now=self.now, root=self.root,
        )
        row = self.conn.execute(
            "SELECT resolved_to FROM messages WHERE id = ?", (queued["id"],)
        ).fetchone()
        self.assertIsNone(row[0])
        before = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        with self.assertRaises(FirewallError) as ctx:
            reply_message(
                self.conn, from_session="agy:orch", parent_msg_id=queued["id"],
                kind="query", body="anyone?", now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "SELF_REPLY")
        after = self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        self.assertEqual(before, after)

    def test_reply_to_offline_sender_fails_fast(self) -> None:
        self._reg("agy:orch")
        self._reg("claude:rev1")
        ping = send_message(
            self.conn, from_session="claude:rev1", to_target="agy:orch", kind="query",
            subject="review?", body="look", project=PROJ, now=self.now, root=self.root,
        )
        self._set_status("claude:rev1", "offline")
        with self.assertRaises(FirewallError) as ctx:
            reply_message(
                self.conn, from_session="agy:orch", parent_msg_id=ping["id"],
                kind="reply", body="Round 2", now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "RECIPIENT_OFFLINE")

    def test_dead_pid_recipient_fails_fast(self) -> None:
        self._reg("agy:orch")
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            self._reg("pi:dep1", pid=child.pid)
            child.terminate()
            child.wait(timeout=5)
            with self.assertRaises(FirewallError) as ctx:
                send_message(
                    self.conn, from_session="agy:orch", to_target="pi:dep1", kind="query",
                    subject="s", body="b", project=PROJ, now=self.now, root=self.root,
                )
            self.assertEqual(ctx.exception.code, "RECIPIENT_OFFLINE")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)

    def test_task_result_reroutes_to_live_leader(self) -> None:
        self._reg("pi:master-1", pid=os.getpid())
        self._reg("pi:standby-2", pid=os.getpid())
        self._reg("claude:worker-1", pid=os.getpid())
        claim_leader(self.conn, session_id="pi:standby-2", project=PROJ, ttl=120, now=self.now, root=self.root)
        task = send_message(
            self.conn, from_session="pi:master-1", to_target="claude:worker-1", kind="task.assign",
            subject="Fix", body="work", project=PROJ, now=self.now, root=self.root,
        )
        self._set_status("pi:master-1", "offline")
        rep = reply_message(
            self.conn, from_session="claude:worker-1", parent_msg_id=task["id"],
            kind="task.result", body="STATUS: done", now=self.now, root=self.root,
        )
        self.assertEqual(rep["resolved_to"], "pi:standby-2")
        self.assertIn("auto-routed", rep["body"])
        inbox, _ = fetch_inbox(self.conn, session_id="pi:standby-2")
        self.assertTrue(any(m["id"] == rep["id"] for m in inbox))

    def test_board_reply_unaffected_by_guards(self) -> None:
        self._reg("agy:orch")
        self._reg("pi:dep1")
        post = post_board_message(
            self.conn, from_session="pi:dep1", subject="FYI", body="standup notes",
            project=PROJ, kind="notice", now=self.now, root=self.root,
        )
        rep = reply_message(
            self.conn, from_session="agy:orch", parent_msg_id=post["id"],
            kind="reply", body="ack", now=self.now, root=self.root,
        )
        self.assertEqual(rep["to_target"], f"board:{PROJ}")


if __name__ == "__main__":
    unittest.main()
