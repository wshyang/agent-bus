"""Tests for canonical shared project board, code-safe @mentions, pagination, idempotency, and failover."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
BIN_PATH = REPO_ROOT / "bin" / "agent-bus"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError, extract_mentions  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    ack_messages,
    fetch_inbox,
    list_board_posts,
    post_board_message,
    register_session,
    reply_message,
    wait_for_messages,
)
from agent_bus.spool import read_spool_since  # noqa: E402


class SharedBoardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        register_session(
            self.conn,
            session_id="pi:orch",
            project="proj-b",
            cwd=str(self.root),
            alias="orch",
            role="orchestrator",
            mode="orchestrator",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:wa",
            project="proj-b",
            cwd=str(self.root),
            alias="worker-a",
            role="worker",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="agy:wb",
            project="proj-b",
            cwd=str(self.root),
            alias="worker-b",
            role="worker",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="opencode:wc",
            project="proj-b",
            cwd=str(self.root),
            alias="worker-c",
            role="worker",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_code_safe_mention_extraction(self) -> None:
        body = (
            "Please review @worker-a and @agy:wb.\n"
            "Ignore `@decorator` and dev@example.com.\n"
            "```python\n"
            "@pytest.fixture\n"
            "def f(): pass\n"
            "```\n"
        )
        self.assertEqual(extract_mentions(body), ["@worker-a", "agy:wb"])

    def test_selective_mention_wake_late_joiner_visibility_and_public_reply(self) -> None:
        post = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Sprint Brief",
            body="@worker-a and @worker-b own auth & ui slices.",
            project="proj-b",
            root=self.root,
        )
        self.assertEqual(post["visibility"], "board")
        self.assertEqual(set(post["notified"]), {"claude:wa", "agy:wb"})

        # worker-c received zero spool wakes and empty inbox
        self.assertEqual(read_spool_since("opencode:wc", 0, self.root)[0], [])
        wc_msgs, _ = fetch_inbox(self.conn, session_id="opencode:wc")
        self.assertEqual(wc_msgs, [])

        # worker-a wakes via wait_for_messages, sees board visibility, and replies publicly
        wa_wake = wait_for_messages(
            session_id="claude:wa",
            project="proj-b",
            timeout=2.0,
            coalesce_ms=10,
            heartbeat_interval=0,
            root=self.root,
        )
        self.assertEqual(wa_wake["status"], "received")
        self.assertIn("visibility=board", wa_wake["digest"])

        rep = reply_message(
            self.conn,
            from_session="claude:wa",
            parent_msg_id=post["id"],
            body="Auth done! @worker-b ready for UI integration.",
            root=self.root,
        )
        self.assertEqual(rep["visibility"], "board")
        self.assertEqual(rep["thread_id"], post["thread_id"])
        # Public reply auto-mentioned parent author (@orch) + @worker-b
        self.assertEqual(set(rep["notified"]), {"pi:orch", "agy:wb"})

        # Late-joining session sees full public board history
        register_session(
            self.conn,
            session_id="pi:late",
            project="proj-b",
            cwd=str(self.root),
            alias="late",
            pid=os.getpid(),
            root=self.root,
        )
        feed = list_board_posts(self.conn, project="proj-b")
        self.assertEqual(feed["count"], 2)

        # Private reply opts out of board visibility (and auto-acks post["id"] mention for agy:wb)
        priv = reply_message(
            self.conn,
            from_session="agy:wb",
            parent_msg_id=post["id"],
            body="Private note for orch",
            private=True,
            root=self.root,
        )
        self.assertEqual(priv["visibility"], "direct")
        self.assertEqual(list_board_posts(self.conn, project="proj-b")["count"], 2)

        # Unknown mention fails closed by default
        with self.assertRaises(FirewallError) as ctx:
            post_board_message(
                self.conn,
                from_session="pi:orch",
                subject="Typo",
                body="Ping @nonexistent",
                project="proj-b",
                root=self.root,
            )
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")

        # post["id"] was already auto-acked by reply_message; rep["id"] acks cleanly now
        self.assertEqual(
            ack_messages(self.conn, session_id="agy:wb", message_ids=[post["id"], rep["id"]]),
            1,
        )

    def test_idempotency_pagination_and_human_cli_fallback(self) -> None:
        r1 = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Brief",
            body="@worker-a start",
            project="proj-b",
            idempotency_key="brief-v1",
            root=self.root,
        )
        r2 = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Brief",
            body="@worker-a start",
            project="proj-b",
            idempotency_key="brief-v1",
            root=self.root,
        )
        self.assertEqual(r1["id"], r2["id"])
        self.assertTrue(r2.get("idempotent_replay"))

        with self.assertRaises(FirewallError) as ctx:
            post_board_message(
                self.conn,
                from_session="pi:orch",
                subject="Brief",
                body="@worker-a changed",
                project="proj-b",
                idempotency_key="brief-v1",
                root=self.root,
            )
        self.assertEqual(ctx.exception.code, "IDEMPOTENCY_KEY_REUSED")

        # Human CLI post without Harness env vars
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID", "AGENT_BUS_SESSION_ID")
        }
        env["AGENT_BUS_DIR"] = str(self.root)
        proc = subprocess.run(
            [
                sys.executable,
                str(BIN_PATH),
                "post",
                "--project",
                "proj-b",
                "--subject",
                "Human Note",
                "--body",
                "@orch prioritize tests",
            ],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        page1 = list_board_posts(self.conn, project="proj-b", limit=1)
        self.assertEqual(page1["count"], 1)
        self.assertTrue(page1["has_more"])
        page2 = list_board_posts(self.conn, project="proj-b", after_seq=page1["next_after_seq"], limit=5)
        self.assertEqual(page2["count"], 1)
        self.assertTrue(page2["posts"][0]["from_session"].startswith("human:"))

    def test_master_failover_adopts_unacked_board_mentions(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            register_session(
                self.conn,
                session_id="pi:m1",
                project="proj-b",
                cwd=str(self.root),
                alias="m1",
                role="orchestrator",
                mode="orchestrator",
                pid=child.pid,
                root=self.root,
            )
            claim_leader(self.conn, session_id="pi:m1", project="proj-b", root=self.root)
            esc = post_board_message(
                self.conn,
                from_session="claude:wa",
                subject="Schema blocker",
                body="@m1 need owner decision on column type",
                kind="decision.needed",
                project="proj-b",
                root=self.root,
            )
            child.terminate()
            child.wait(timeout=5)

            takeover = claim_leader(self.conn, session_id="pi:orch", project="proj-b", root=self.root)
            self.assertTrue(takeover["takeover"])
            self.assertIn(esc["id"], [m["id"] for m in takeover["adopted_messages"]])
            orch_msgs, _ = fetch_inbox(self.conn, session_id="pi:orch", project="proj-b")
            self.assertTrue(any(m["id"] == esc["id"] and m["visibility"] == "board" for m in orch_msgs))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
