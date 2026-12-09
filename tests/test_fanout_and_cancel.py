"""Tests for atomic sharded Fanout, STALE_EPOCH rollback, and scoped task cancellation."""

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
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.leader import StaleEpochError, claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    cancel_tasks,
    claim_queue_task,
    fanout_tasks,
    fetch_inbox,
    list_board_posts,
    register_session,
    reply_message,
)


class FanoutAndCancelTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        register_session(
            self.conn,
            session_id="pi:m1",
            project="proj-f",
            cwd=str(self.root),
            alias="m1",
            role="orchestrator",
            mode="orchestrator",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w1",
            project="proj-f",
            cwd=str(self.root),
            alias="w1",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="agy:w2",
            project="proj-f",
            cwd=str(self.root),
            alias="w2",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_atomic_fanout_idempotency_and_stale_epoch_rollback(self) -> None:
        claim_leader(self.conn, session_id="pi:m1", project="proj-f", root=self.root)
        res = fanout_tasks(
            self.conn,
            from_session="pi:m1",
            to_target="queue:any/worker",
            subject="Add unit tests",
            slices=["src/date.py", "src/currency.py"],
            brief="# Shared Brief\nUse unittest.",
            verifier_target="queue:any/reviewer",
            leader_epoch=1,
            idempotency_key="fan-1",
            root=self.root,
        )
        self.assertEqual(len(res["slice_message_ids"]), 2)
        self.assertTrue(Path(res["brief_artifact"]).exists())
        self.assertEqual(list_board_posts(self.conn, project="proj-f")["count"], 1)

        # Idempotent retry replays without duplicating slices
        replay = fanout_tasks(
            self.conn,
            from_session="pi:m1",
            to_target="queue:any/worker",
            subject="Add unit tests",
            slices=["src/date.py", "src/currency.py"],
            brief="# Shared Brief\nUse unittest.",
            verifier_target="queue:any/reviewer",
            leader_epoch=1,
            idempotency_key="fan-1",
            root=self.root,
        )
        self.assertEqual(replay["fanout_id"], res["fanout_id"])
        self.assertTrue(replay.get("idempotent_replay"))
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM messages WHERE fanout_id = ?", (res["fanout_id"],)).fetchone()[0],
            3,  # 1 board post + 2 slices
        )

        # STALE_EPOCH rolls back entire batch and removes newly staged artifact
        arts_before = set((self.root / "artifacts").iterdir())
        with self.assertRaises(StaleEpochError):
            fanout_tasks(
                self.conn,
                from_session="pi:m1",
                to_target="queue:any/worker",
                subject="Bad epoch",
                count=3,
                brief="# Should vanish",
                leader_epoch=99,
                root=self.root,
            )
        arts_after = set((self.root / "artifacts").iterdir())
        self.assertEqual(arts_before, arts_after)

    def test_scoped_cancellation_failover_authority_and_reply_guard(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            register_session(
                self.conn,
                session_id="pi:dead-m",
                project="proj-f",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=child.pid,
                root=self.root,
            )
            claim_leader(self.conn, session_id="pi:dead-m", project="proj-f", root=self.root)
            batch = fanout_tasks(
                self.conn,
                from_session="pi:dead-m",
                to_target="queue:any/worker",
                subject="Batch X",
                slices=["s1", "s2"],
                leader_epoch=1,
                root=self.root,
            )

            # Worker w1 claims slice 1; slice 2 remains queued
            claimed, _ = claim_queue_task(conn=self.conn, session_id="claude:w1", project="proj-f")
            self.assertIsNotNone(claimed)

            # Unrelated peer w2 cannot cancel dead-m's batch
            with self.assertRaises(PermissionError):
                cancel_tasks(
                    self.conn,
                    actor_session="agy:w2",
                    target_id=batch["fanout_id"],
                    reason="unauthorized",
                    root=self.root,
                )

            # Master failover to pi:m1 at epoch 2 grants cancel authority over prior master's batch!
            child.terminate()
            child.wait(timeout=5)
            tk = claim_leader(self.conn, session_id="pi:m1", project="proj-f", root=self.root)
            self.assertEqual(tk["epoch"], 2)

            res_cancel = cancel_tasks(
                self.conn,
                actor_session="pi:m1",
                target_id=batch["fanout_id"],
                reason="superseded",
                leader_epoch=2,
                root=self.root,
            )
            self.assertEqual(len(res_cancel["cancelled_ids"]), 2)
            self.assertEqual(len(res_cancel["interrupt_message_ids"]), 1)

            # Queued slice 2 cannot be claimed anymore
            none_left, _ = claim_queue_task(self.conn, session_id="agy:w2", project="proj-f")
            self.assertIsNone(none_left)

            # Worker w1 received urgent task.cancel interrupt
            w1_msgs, _ = fetch_inbox(self.conn, session_id="claude:w1", urgent_only=True)
            self.assertTrue(any(m["kind"] == "task.cancel" for m in w1_msgs))

            # Submitting task.result against cancelled task fails with TASK_CANCELLED
            with self.assertRaises(FirewallError) as ctx:
                reply_message(
                    self.conn,
                    from_session="claude:w1",
                    parent_msg_id=claimed["id"],
                    kind="task.result",
                    body="too late",
                    root=self.root,
                )
            self.assertEqual(ctx.exception.code, "TASK_CANCELLED")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
