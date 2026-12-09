"""Tests for v1->v2 migration, Session model metadata, Quota Pause, and grounded Worktree/Lease handoff."""

from __future__ import annotations

import os
import sqlite3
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

from agent_bus.context_packs import create_context_pack  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.leases import list_leases  # noqa: E402
from agent_bus.liveness import reap_stale  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    handoff_task,
    heartbeat_session,
    pause_quota,
    register_session,
    resume_quota,
    send_message,
    set_listen_mode,
)
from agent_bus.spool import read_spool_since  # noqa: E402
from agent_bus.worktrees import create_worktree, inspect_worktree  # noqa: E402


def _init_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "-C", str(repo_dir), "init"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.email", "t@local"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.name", "T"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "commit.gpgsign", "false"], check=True, capture_output=True)
    (repo_dir / "app.py").write_text("v = 1\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "commit", "-m", "init"], check=True, capture_output=True)


class ModelAndQuotaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_v1_to_v2_migration_preserves_rows_and_foreign_keys(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "spools").mkdir(mode=0o700, exist_ok=True)
        (self.root / "artifacts").mkdir(mode=0o700, exist_ok=True)
        db_file = self.root / "bus.db"
        now = int(time.time())
        c1 = sqlite3.connect(str(db_file))
        c1.executescript(
            f"""
            PRAGMA user_version = 1;
            PRAGMA foreign_keys = ON;
            CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                harness TEXT NOT NULL,
                native_session_id TEXT NOT NULL,
                alias TEXT,
                role TEXT NOT NULL DEFAULT 'peer',
                mode TEXT NOT NULL DEFAULT 'peer',
                project TEXT NOT NULL,
                cwd TEXT NOT NULL,
                pid INTEGER NOT NULL,
                pid_start TEXT NOT NULL,
                listen_mode TEXT NOT NULL DEFAULT 'off',
                status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online','idle','busy','offline')),
                last_seen INTEGER NOT NULL,
                registered_at INTEGER NOT NULL,
                meta_json TEXT NOT NULL DEFAULT '{{}}'
            );
            CREATE TABLE project_leaders (
                project TEXT PRIMARY KEY,
                holder_session_id TEXT NOT NULL REFERENCES sessions(session_id),
                holder_pid INTEGER NOT NULL,
                holder_pid_start TEXT NOT NULL,
                epoch INTEGER NOT NULL DEFAULT 1,
                leased_until INTEGER NOT NULL,
                checkpoint_path TEXT,
                checkpoint_summary TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                reply_to TEXT,
                project TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('task.assign','task.result','query','reply','handoff','blocker','decision.needed','notice','leader.changed')),
                priority TEXT NOT NULL DEFAULT 'normal',
                from_session TEXT NOT NULL,
                to_target TEXT NOT NULL,
                resolved_to TEXT,
                leader_epoch INTEGER,
                subject TEXT NOT NULL,
                body TEXT NOT NULL,
                body_bytes INTEGER NOT NULL,
                artifacts_json TEXT NOT NULL DEFAULT '[]',
                state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','delivered','acked','expired','orphaned')),
                claimed_by TEXT,
                claim_expires_at INTEGER,
                created_at INTEGER NOT NULL,
                delivered_at INTEGER,
                acked_at INTEGER
            );
            CREATE TABLE leases (
                id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, pattern TEXT NOT NULL,
                holder_session_id TEXT NOT NULL, holder_pid INTEGER NOT NULL, holder_pid_start TEXT NOT NULL,
                leader_epoch INTEGER, leased_until INTEGER NOT NULL, created_at INTEGER NOT NULL
            );
            CREATE TABLE audit_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, project TEXT NOT NULL,
                event_type TEXT NOT NULL, actor_session TEXT, summary TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{{}}'
            );
            INSERT INTO sessions VALUES ('pi:old','pi','old','orch','orchestrator','orchestrator','p1','/tmp',{os.getpid()},'unknown','normal','online',{now},{now},'{{}}');
            INSERT INTO project_leaders VALUES ('p1','pi:old',{os.getpid()},'unknown',1,{now + 100},NULL,NULL,{now});
            INSERT INTO messages VALUES ('msg_v1','thr_v1',NULL,'p1','query','normal','pi:old','pi:old','pi:old',1,'Hi','Body',4,'[]','queued',NULL,NULL,{now},NULL,NULL);
            """
        )
        c1.close()

        conn = open_db(self.root)
        try:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone()[0], SCHEMA_VERSION)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 1)
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])
            # New paused_quota status works cleanly on migrated DB
            res = pause_quota(conn, session_id="pi:old", reason="429", now=now + 1)
            self.assertEqual(res["status"], "paused_quota")
        finally:
            conn.close()

    def test_model_pinning_quota_pause_and_auto_resume(self) -> None:
        conn = open_db(self.root)
        try:
            now = int(time.time())
            register_session(
                conn,
                session_id="pi:orch",
                project="proj-q",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )
            register_session(
                conn,
                session_id="claude:w1",
                project="proj-q",
                cwd=str(self.root),
                role="worker",
                mode="subagent-host",
                listen_mode="normal",
                model="claude-sonnet-4-6",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )
            register_session(
                conn,
                session_id="agy:w2",
                project="proj-q",
                cwd=str(self.root),
                role="worker",
                mode="subagent-host",
                listen_mode="normal",
                model="gemini-3.1-pro",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )

            # Model-pinned task wakes and matches only gemini-*
            t_gem = send_message(
                conn,
                from_session="pi:orch",
                to_target="queue:any/worker",
                kind="task.assign",
                subject="Gemini review",
                body="Check UI",
                project="proj-q",
                required_model="gemini-*",
                now=now,
                root=self.root,
            )
            self.assertEqual(read_spool_since("claude:w1", 0, self.root)[0], [])
            self.assertEqual(len(read_spool_since("agy:w2", 0, self.root)[0]), 1)

            c_cl, _ = claim_queue_task(conn, session_id="claude:w1", project="proj-q", now=now)
            self.assertIsNone(c_cl)
            c_ag, _ = claim_queue_task(conn, session_id="agy:w2", project="proj-q", now=now)
            self.assertEqual(c_ag["id"], t_gem["id"])

            # Quota pause with --requeue-claimed returns task and skips claude:w1
            pause_quota(
                conn,
                session_id="agy:w2",
                reason="daily limit",
                resume_after=60,
                requeue_claimed=True,
                now=now + 10,
            )
            # Heartbeat before cooldown preserves paused_quota
            hb = heartbeat_session(conn, session_id="agy:w2", now=now + 30)
            self.assertEqual(hb["status"], "paused_quota")
            # Paused session cannot claim
            c_paused, _ = claim_queue_task(conn, session_id="agy:w2", project="proj-q", now=now + 30)
            self.assertIsNone(c_paused)

            # After resume_after elapses, heartbeat/reap auto-resumes to idle
            hb_after = heartbeat_session(conn, session_id="agy:w2", now=now + 80)
            self.assertEqual(hb_after["status"], "idle")

            # Explicit resume can update model
            res_explicit = resume_quota(conn, session_id="claude:w1", model="claude-opus-4-6", now=now + 85)
            self.assertEqual(res_explicit["model"], "claude-opus-4-6")
            set_listen_mode(conn, session_id="claude:w1", listen_mode="normal", model="claude-sonnet-4-6")
            with self.conn_check(conn):
                reap_stale(conn, now=now + 90)
        finally:
            conn.close()

    def conn_check(self, conn: sqlite3.Connection) -> sqlite3.Connection:
        return conn

    def test_grounded_handoff_transfers_worktree_leases_and_context_pack(self) -> None:
        repo = Path(self.tmp.name) / "repo-h"
        _init_git_repo(repo)
        conn = open_db(self.root)
        try:
            now = int(time.time())
            register_session(
                conn,
                session_id="pi:orch",
                project="repo-h",
                cwd=str(repo),
                role="orchestrator",
                mode="orchestrator",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )
            register_session(
                conn,
                session_id="claude:w1",
                project="repo-h",
                cwd=str(repo),
                role="worker",
                mode="subagent-host",
                model="claude-sonnet-4-6",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )
            register_session(
                conn,
                session_id="pi:w2",
                project="repo-h",
                cwd=str(repo),
                role="worker",
                mode="subagent-host",
                model="gpt-5.4",
                pid=os.getpid(),
                now=now,
                root=self.root,
            )

            task = send_message(
                conn,
                from_session="pi:orch",
                to_target="queue:any/worker",
                kind="task.assign",
                subject="Build endpoint",
                body="Edit app.py",
                project="repo-h",
                now=now,
                root=self.root,
            )
            claimed, _ = claim_queue_task(conn, session_id="claude:w1", project="repo-h", now=now)
            self.assertEqual(claimed["id"], task["id"])

            wt = create_worktree(
                conn,
                session_id="claude:w1",
                name="wt-api",
                mode="share",
                cwd=repo,
                globs=["app.py"],
                now=now,
                root=self.root,
            )
            # Uncommitted edit on disk in wt-api
            (Path(wt["path"]) / "app.py").write_text("v = 2  # WIP\n", encoding="utf-8")

            pack = create_context_pack(
                conn,
                creator_session="claude:w1",
                name="handoff-notes",
                summary="Edited app.py in wt-api; needs tests.",
                project="repo-h",
                now=now,
                root=self.root,
            )
            pause_quota(conn, session_id="claude:w1", reason="429", now=now)
            handoff_task(
                conn,
                session_id="claude:w1",
                message_id=task["id"],
                to_target="queue:any/worker",
                required_model="gpt-*",
                worktree_name="wt-api",
                fork_ref=pack["id"],
                now=now,
                root=self.root,
            )

            # pi:w2 claims handed-off task and inherits wt-api + bound Lease + Context Pack!
            claimed2, _ = claim_queue_task(conn, session_id="pi:w2", project="repo-h", now=now + 1)
            self.assertIsNotNone(claimed2)
            self.assertEqual(claimed2["context_pack_id"], pack["id"])
            wt_after = inspect_worktree(conn, name="wt-api", project="repo-h")
            self.assertEqual(wt_after["owner_session_id"], "pi:w2")
            self.assertEqual((Path(wt["path"]) / "app.py").read_text(encoding="utf-8"), "v = 2  # WIP\n")
            leases = list_leases(conn, project="repo-h")
            self.assertEqual(leases[0]["holder_session_id"], "pi:w2")
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
