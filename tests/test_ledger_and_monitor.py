"""Tests for Swarm Ledger, Verifier Gate, full-swarm Master failover, and 5 Stall Detectors."""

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
from agent_bus.firewall import stage_artifact  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.ledger import (  # noqa: E402
    add_task,
    close_swarm,
    get_swarm_status,
    init_swarm,
    update_task,
    verify_task,
)
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    fanout_tasks,
    fetch_inbox,
    pause_quota,
    register_session,
    reply_message,
    send_message,
)
from agent_bus.monitor import analyze_stalls, emit_stall_nudges  # noqa: E402


class LedgerAndMonitorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        register_session(
            self.conn,
            session_id="pi:orch",
            project="proj-m",
            cwd=str(self.root),
            alias="orch",
            role="orchestrator",
            mode="orchestrator",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w1",
            project="proj-m",
            cwd=str(self.root),
            alias="w1",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="agy:w2",
            project="proj-m",
            cwd=str(self.root),
            alias="w2",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="opencode:rev",
            project="proj-m",
            cwd=str(self.root),
            alias="rev",
            role="reviewer",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_swarm_lifecycle_verifier_gate_and_coordinator_failover(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            register_session(
                self.conn,
                session_id="pi:lead1",
                project="proj-m",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=child.pid,
                now=self.now,
                root=self.root,
            )
            claim_leader(self.conn, session_id="pi:lead1", project="proj-m", now=self.now, root=self.root)
            sw = init_swarm(
                self.conn,
                project="proj-m",
                title="Auth Refactor",
                goal="Extract verifier",
                verifier_target="queue:any/reviewer",
                created_by="pi:lead1",
                now=self.now,
            )
            self.assertEqual(sw["leader_epoch"], 1)

            batch = fanout_tasks(
                self.conn,
                from_session="pi:lead1",
                to_target="queue:any/worker",
                subject="Refactor",
                slices=["auth"],
                leader_epoch=1,
                now=self.now,
                root=self.root,
            )
            task_id = batch["swarm_task_ids"][0]
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["pending"], 1)

            # Claim -> working
            claimed, _ = claim_queue_task(conn=self.conn, session_id="claude:w1", project="proj-m", now=self.now)
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["working"], 1)

            # Reply task.result -> in_review + review task enqueued for Verifier
            art = stage_artifact("diff.patch", b"+ok\n", self.root)
            rep = reply_message(
                self.conn,
                from_session="claude:w1",
                parent_msg_id=claimed["id"],
                kind="task.result",
                body="Implemented auth refactor",
                artifacts=[str(art)],
                now=self.now,
                root=self.root,
            )
            self.assertEqual(rep["swarm_task"]["state"], "in_review")
            rev_task, _ = claim_queue_task(conn=self.conn, session_id="opencode:rev", project="proj-m", now=self.now)
            self.assertIsNotNone(rev_task)

            # Master failover mid-swarm transfers swarm_runs.leader_epoch & reports swarm_summary
            child.terminate()
            child.wait(timeout=5)
            tk = claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now + 1, root=self.root)
            self.assertEqual(tk["epoch"], 2)
            self.assertEqual(tk["swarm_summary"]["leader_epoch"], 2)
            self.assertEqual(tk["swarm_summary"]["summary"]["in_review"], 1)

            # Verifier requeues -> back to working + wake owner
            verify_task(
                self.conn,
                task_id=task_id,
                approve=False,
                reason="missing edge test",
                actor_session="opencode:rev",
                now=self.now + 2,
                root=self.root,
            )
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["working"], 1)
            w1_inbox, _ = fetch_inbox(self.conn, session_id="claude:w1", now=self.now + 2)
            self.assertTrue(any("missing edge test" in m["body"] for m in w1_inbox))

            # Second submission + Verifier approve -> done
            update_task(self.conn, task_id=task_id, state="in_review", now=self.now + 3)
            verify_task(
                self.conn,
                task_id=task_id,
                approve=True,
                actor_session="opencode:rev",
                now=self.now + 4,
            )
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["done"], 1)
            close_swarm(self.conn, project="proj-m", actor_session="pi:orch", now=self.now + 5)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)

    def test_five_stall_detectors_and_cooldown_nudges(self) -> None:
        # No master initially -> ORPHANED_ESCALATION once escalation exists
        send_message(
            self.conn,
            from_session="claude:w1",
            to_target="pi:orch",
            kind="decision.needed",
            subject="Need schema choice",
            body="A or B?",
            project="proj-m",
            now=self.now,
            root=self.root,
        )
        # Deliver message to claude:w1 and let ack_threshold pass -> UNACKED_DELIVERY
        send_message(
            self.conn,
            from_session="pi:orch",
            to_target="claude:w1",
            kind="query",
            subject="Status ping",
            body="Are you alive?",
            project="proj-m",
            now=self.now,
            root=self.root,
        )
        fetch_inbox(self.conn, session_id="claude:w1", now=self.now)

        # Unstaffed queue: send to queue:claude/worker while claude:w1 is paused_quota
        pause_quota(self.conn, session_id="claude:w1", reason="429", now=self.now)
        send_message(
            self.conn,
            from_session="pi:orch",
            to_target="queue:claude/worker",
            kind="task.assign",
            subject="Claude-only job",
            body="Needs claude",
            project="proj-m",
            now=self.now,
            root=self.root,
        )

        # Swarm with WAIT_CYCLE + ALL_IDLE_OPEN_WORK
        init_swarm(self.conn, project="proj-m", title="Cycle Test", created_by="pi:orch", now=self.now)
        t1 = add_task(self.conn, project="proj-m", title="Slice 1", owner_ref="@w1", actor_session="pi:orch", now=self.now)
        t2 = add_task(self.conn, project="proj-m", title="Slice 2", owner_ref="@w2", actor_session="pi:orch", now=self.now)
        update_task(self.conn, task_id=t1["id"], state="waiting_on_peer", waited_on_ref="@w2", now=self.now)
        update_task(self.conn, task_id=t2["id"], state="waiting_on_peer", waited_on_ref="@w1", now=self.now)

        # Check at now + 200 (still fresh sessions via heartbeat=now+190) -> all 5 detectors fire!
        self.conn.execute("UPDATE sessions SET last_seen = ?, status = 'idle' WHERE project = 'proj-m' AND status != 'paused_quota'", (self.now + 190,))
        findings = analyze_stalls(
            self.conn,
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            now=self.now + 200,
        )
        codes = {f["code"] for f in findings}
        self.assertEqual(
            codes,
            {"WAIT_CYCLE", "ALL_IDLE_OPEN_WORK", "UNACKED_DELIVERY", "UNSTAFFED_QUEUE", "ORPHANED_ESCALATION"},
        )

        # Claim master so WAIT_CYCLE/UNSTAFFED_QUEUE have unstick_target = pi:orch, then test cooldown deduplication
        claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now + 200, root=self.root)
        n1 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 205,
            root=self.root,
        )
        self.assertGreaterEqual(len(n1["nudged"]), 3)
        n2 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 250,
            root=self.root,
        )
        self.assertEqual(n2["nudged"], [])
        self.assertEqual(len(n2["suppressed"]), len(n1["nudged"]))

        # After cooldown expires, nudges fire again
        self.conn.execute("UPDATE sessions SET last_seen = ? WHERE project = 'proj-m'", (self.now + 900,))
        n3 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 905,
            root=self.root,
        )
        self.assertGreaterEqual(len(n3["nudged"]), 1)


if __name__ == "__main__":
    unittest.main()
