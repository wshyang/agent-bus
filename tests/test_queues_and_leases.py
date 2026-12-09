"""Tests for atomic role-queue claims, TTL requeue, exact glob overlap, and project isolation."""

from __future__ import annotations

import concurrent.futures
import os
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
from agent_bus.leases import (  # noqa: E402
    LeaseConflictError,
    acquire_leases,
    globs_overlap,
    list_leases,
    release_leases,
)
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    register_session,
    release_claim,
    send_message,
)


class QueuesAndLeasesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_glob_overlap_matrix(self) -> None:
        self.assertTrue(globs_overlap("web/src/**", "web/src/ui/App.tsx"))
        self.assertTrue(globs_overlap("web/src/ui/**", "web/src/**"))
        self.assertTrue(globs_overlap("**/*.rs", "crates/store/src/lib.rs"))
        self.assertTrue(globs_overlap("src/*/index.ts", "src/auth/index.ts"))
        self.assertTrue(globs_overlap("src/a*.ts", "src/*b.ts"))
        self.assertFalse(globs_overlap("web/src/api/**", "web/src/ui/**"))
        self.assertFalse(globs_overlap("*.md", "docs/readme.md"))
        self.assertFalse(globs_overlap("crates/store/*.rs", "crates/api/*.rs"))

    def test_atomic_multi_glob_and_project_isolation(self) -> None:
        register_session(self.conn, session_id="pi:o1", project="repo-a", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:o2", project="repo-a", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="opencode:o3", project="repo-b", cwd=str(self.root), pid=os.getpid(), root=self.root)

        acquire_leases(
            self.conn,
            session_id="pi:o1",
            project="repo-a",
            globs=["web/src/ui/**"],
            tasks=["T-10"],
            resources=["pg:5463"],
        )

        # All-or-nothing: web/src/api/** is free, but web/src/ui/Btn.tsx conflicts -> neither acquired!
        with self.assertRaises(LeaseConflictError):
            acquire_leases(
                self.conn,
                session_id="agy:o2",
                project="repo-a",
                globs=["web/src/api/**", "web/src/ui/Btn.tsx"],
            )
        self.assertEqual(
            [l["pattern"] for l in list_leases(self.conn, project="repo-a") if l["holder_session_id"] == "agy:o2"],
            [],
        )

        # Resource conflict in same project rejected
        with self.assertRaises(LeaseConflictError):
            acquire_leases(self.conn, session_id="agy:o2", project="repo-a", resources=["pg:5463"])

        # Same glob & resource in repo-b succeeds (project isolation)
        granted_b = acquire_leases(
            self.conn,
            session_id="opencode:o3",
            project="repo-b",
            globs=["web/src/ui/**"],
            resources=["pg:5463"],
        )
        self.assertEqual(len(granted_b), 2)

        # Disjoint glob in repo-a succeeds
        granted_a2 = acquire_leases(
            self.conn, session_id="agy:o2", project="repo-a", globs=["web/src/api/**"]
        )
        self.assertEqual(len(granted_a2), 1)

        # Release lets agy:o2 acquire previously held glob
        release_leases(self.conn, session_id="pi:o1", project="repo-a")
        granted_after = acquire_leases(
            self.conn, session_id="agy:o2", project="repo-a", globs=["web/src/ui/Btn.tsx"]
        )
        self.assertEqual(len(granted_after), 1)

    def test_competing_consumers_atomic_claim_and_ttl_requeue(self) -> None:
        register_session(self.conn, session_id="pi:orch", project="repo-a", cwd=str(self.root), role="orchestrator", mode="orchestrator", pid=os.getpid(), root=self.root)
        workers = [f"agy:w{i}" for i in range(6)]
        for w in workers:
            register_session(self.conn, session_id=w, project="repo-a", cwd=str(self.root), role="worker", mode="subagent-host", listen_mode="normal", pid=os.getpid(), root=self.root)

        sent = send_message(
            self.conn,
            from_session="pi:orch",
            to_target="queue:agy/worker",
            kind="task.assign",
            subject="Single task",
            body="Do lane 1",
            project="repo-a",
            root=self.root,
        )

        def _try_claim(sid: str) -> str | None:
            c = open_db(self.root)
            try:
                task, _ = claim_queue_task(c, session_id=sid, project="repo-a", ttl=10)
                return task["id"] if task else None
            finally:
                c.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(_try_claim, workers))

        winners = [w for w, mid in zip(workers, results) if mid == sent["id"]]
        self.assertEqual(len(winners), 1, f"Expected exactly 1 winner, got {winners}")
        winner = winners[0]

        # Explicit release returns task to queued so another worker (e.g. opencode on queue:any) can claim
        self.assertTrue(release_claim(self.conn, session_id=winner, message_id=sent["id"]))

        now = int(time.time())
        claimed, _ = claim_queue_task(self.conn, session_id="agy:w1", project="repo-a", ttl=5, now=now)
        self.assertIsNotNone(claimed)

        # Before expiry, agy:w2 gets nothing
        none_yet, _ = claim_queue_task(self.conn, session_id="agy:w2", project="repo-a", ttl=5, now=now + 2)
        self.assertIsNone(none_yet)

        # After TTL expiry, lazy reaper returns task to queued and agy:w2 claims it
        reclaimed, _ = claim_queue_task(self.conn, session_id="agy:w2", project="repo-a", ttl=5, now=now + 10)
        self.assertIsNotNone(reclaimed)
        self.assertEqual(reclaimed["id"], sent["id"])


if __name__ == "__main__":
    unittest.main()
