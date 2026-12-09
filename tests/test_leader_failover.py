"""Tests for per-project master election, PID+TTL failover, epoch fencing, and orphan adoption."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.leader import (  # noqa: E402
    LeaderConflictError,
    StaleEpochError,
    checkpoint_leader,
    claim_leader,
    get_leader_status,
)
from agent_bus.leases import acquire_leases, list_leases  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    fetch_inbox,
    register_session,
    reply_message,
    send_message,
)


class LeaderFailoverTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_dead_pid_instant_failover_orphan_adoption_and_fencing(self) -> None:
        # Spawn a real sleeper child process to stand in for master orchestrator M1.
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            register_session(
                self.conn,
                session_id="pi:master-1",
                project="proj-z",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=child.pid,
                root=self.root,
            )
            register_session(
                self.conn,
                session_id="opencode:standby-2",
                project="proj-z",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=os.getpid(),
                root=self.root,
            )
            register_session(
                self.conn,
                session_id="claude:worker-1",
                project="proj-z",
                cwd=str(self.root),
                role="worker",
                mode="subagent-host",
                pid=os.getpid(),
                root=self.root,
            )

            c1 = claim_leader(self.conn, session_id="pi:master-1", project="proj-z", ttl=120, root=self.root)
            self.assertEqual(c1["epoch"], 1)
            self.assertFalse(c1["takeover"])

            ledger_file = self.root / "ledger.md"
            ledger_file.write_text("# Ledger\nL1 running\n", encoding="utf-8")
            checkpoint_leader(
                self.conn,
                session_id="pi:master-1",
                project="proj-z",
                ledger_path=str(ledger_file),
                summary="L1 dispatched to claude:worker-1",
                epoch=1,
            )

            # Live master blocks standby takeover.
            with self.assertRaises(LeaderConflictError):
                claim_leader(self.conn, session_id="opencode:standby-2", project="proj-z", ttl=120, root=self.root)

            # Worker holds an active lease and sends a decision.needed to master-1.
            acquire_leases(self.conn, session_id="claude:worker-1", project="proj-z", globs=["src/auth/**"])
            task = send_message(
                self.conn,
                from_session="pi:master-1",
                to_target="claude:worker-1",
                kind="task.assign",
                subject="Fix auth",
                body="Implement CAS check",
                project="proj-z",
                leader_epoch=1,
                root=self.root,
            )
            esc = send_message(
                self.conn,
                from_session="claude:worker-1",
                to_target="pi:master-1",
                kind="decision.needed",
                subject="Need owner decision on 409 payload",
                body="Option A vs Option B",
                project="proj-z",
                root=self.root,
            )

            # Kill master-1 process -> instant dead-PID detection even though TTL=120s hasn't expired.
            child.terminate()
            child.wait(timeout=5)

            c2 = claim_leader(self.conn, session_id="opencode:standby-2", project="proj-z", ttl=120, root=self.root)
            self.assertTrue(c2["takeover"])
            self.assertEqual(c2["epoch"], 2)
            self.assertEqual(c2["previous_holder"], "pi:master-1")
            self.assertEqual(c2["previous_reason"], "dead_pid")
            self.assertEqual(c2["checkpoint_path"], str(ledger_file.resolve()))
            self.assertEqual([m["id"] for m in c2["adopted_messages"]], [esc["id"]])
            # Active worker lease survived intact!
            self.assertEqual(len(c2["active_worker_leases"]), 1)
            self.assertEqual(c2["active_worker_leases"][0]["holder_session_id"], "claude:worker-1")
            self.assertEqual(len(list_leases(self.conn, project="proj-z")), 1)
            # Worker received urgent leader.changed broadcast.
            self.assertIn("claude:worker-1", c2["notified_sessions"])
            w_msgs, _ = fetch_inbox(self.conn, session_id="claude:worker-1", urgent_only=True)
            self.assertTrue(any(m["kind"] == "leader.changed" for m in w_msgs))

            # New master has the adopted decision.needed in its own inbox.
            m2_msgs, _ = fetch_inbox(self.conn, session_id="opencode:standby-2")
            self.assertTrue(any(m["id"] == esc["id"] for m in m2_msgs))

            # Fencing: if zombie master-1 wakes up and tries epoch=1 dispatch or lease -> STALE_EPOCH!
            with self.assertRaises(StaleEpochError):
                send_message(
                    self.conn,
                    from_session="pi:master-1",
                    to_target="claude:worker-1",
                    kind="task.assign",
                    subject="Zombie task",
                    body="Should fail",
                    project="proj-z",
                    leader_epoch=1,
                    root=self.root,
                )
            with self.assertRaises(StaleEpochError):
                acquire_leases(
                    self.conn,
                    session_id="pi:master-1",
                    project="proj-z",
                    globs=["src/other/**"],
                    leader_epoch=1,
                )

            # Worker replying to dead master's original task auto-routes to live master (standby-2).
            rep = reply_message(
                self.conn,
                from_session="claude:worker-1",
                parent_msg_id=task["id"],
                kind="task.result",
                body="STATUS: done",
                root=self.root,
            )
            self.assertEqual(rep["resolved_to"], "opencode:standby-2")
            self.assertIn("auto-routed", rep["body"])
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)

    def test_ttl_expiry_pid_reuse_and_human_transfer(self) -> None:
        now = int(time.time())
        register_session(self.conn, session_id="pi:m1", project="proj-t", cwd=str(self.root), role="orchestrator", mode="orchestrator", pid=os.getpid(), now=now, root=self.root)
        register_session(self.conn, session_id="agy:m2", project="proj-t", cwd=str(self.root), role="orchestrator", mode="orchestrator", pid=os.getpid(), now=now, root=self.root)

        claim_leader(self.conn, session_id="pi:m1", project="proj-t", ttl=30, now=now, root=self.root)

        # TTL expired while PID is still alive -> agy:m2 takes over epoch=2.
        res2 = claim_leader(self.conn, session_id="agy:m2", project="proj-t", ttl=60, now=now + 45, root=self.root)
        self.assertEqual(res2["epoch"], 2)
        self.assertEqual(res2["previous_reason"], "ttl_expired")

        # PID-reuse simulation: corrupt stored holder_pid_start -> treated as dead_pid immediately.
        self.conn.execute(
            "UPDATE project_leaders SET holder_pid_start = 'Thu Jan  1 00:00:00 1970' WHERE project = 'proj-t'"
        )
        st = get_leader_status(self.conn, "proj-t", now=now + 50)
        self.assertIsNotNone(st)
        self.assertFalse(st["alive"])
        self.assertEqual(st["liveness_reason"], "dead_pid")

        res3 = claim_leader(self.conn, session_id="pi:m1", project="proj-t", ttl=60, now=now + 50, root=self.root)
        self.assertEqual(res3["epoch"], 3)

        # Human force transfer while pi:m1 is alive -> epoch=4.
        res4 = claim_leader(self.conn, session_id="agy:m2", project="proj-t", ttl=60, force=True, now=now + 55, root=self.root)
        self.assertEqual(res4["epoch"], 4)
        self.assertEqual(res4["previous_reason"], "human_transfer")


if __name__ == "__main__":
    unittest.main()
