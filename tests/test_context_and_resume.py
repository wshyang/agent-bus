"""Tests for portable Context Packs (--fork), resumable stopped slots, and AGY mid-turn Stop wake."""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.context_packs import (  # noqa: E402
    create_context_pack,
    get_context_pack,
    list_context_packs,
    resolve_fork_pack,
)
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError, stage_artifact  # noqa: E402
from agent_bus.liveness import reap_stale  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    deregister_session,
    fetch_inbox,
    post_board_message,
    register_session,
    send_message,
)
from agent_bus.worktrees import create_worktree  # noqa: E402


class ContextAndResumeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_context_pack_creation_limits_readonly_and_fork_resolution(self) -> None:
        register_session(
            self.conn,
            session_id="pi:res",
            project="proj-c",
            cwd=str(self.root),
            alias="researcher",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w1",
            project="proj-c",
            cwd=str(self.root),
            alias="worker-1",
            pid=os.getpid(),
            root=self.root,
        )

        # Oversized summary > 8192 rejected
        with self.assertRaises(FirewallError) as ctx:
            create_context_pack(
                self.conn,
                creator_session="pi:res",
                name="too-big",
                summary="s" * 8193,
                project="proj-c",
                root=self.root,
            )
        self.assertEqual(ctx.exception.code, "BODY_TOO_LARGE")

        # Staged artifact inside bus_root is hardlinked; external workspace file is copied (perms intact!)
        staged = stage_artifact("notes.md", b"# Notes\nKey seam is db.py\n", self.root)
        ws_file = Path(self.tmp.name) / "workspace_file.py"
        ws_file.write_text("print('ok')\n", encoding="utf-8")
        os.chmod(ws_file, 0o644)

        pack = create_context_pack(
            self.conn,
            creator_session="pi:res",
            name="auth-findings",
            summary="Use SQLite BEGIN IMMEDIATE + epoch fencing.",
            project="proj-c",
            files=["src/agent_bus/db.py"],
            artifacts=[str(staged), str(ws_file)],
            root=self.root,
        )
        self.assertEqual(len(pack["artifacts"]), 2)
        for bundled in pack["artifacts"]:
            self.assertEqual(stat.S_IMODE(Path(bundled).lstat().st_mode), 0o400)
        # External workspace file retained writable 0o644!
        self.assertEqual(stat.S_IMODE(ws_file.lstat().st_mode), 0o644)

        self.assertEqual(get_context_pack(self.conn, pack["id"])["name"], "auth-findings")
        self.assertEqual(len(list_context_packs(self.conn, project="proj-c")), 1)
        self.assertEqual(
            resolve_fork_pack(self.conn, fork_ref="@researcher", project="proj-c")["id"],
            pack["id"],
        )

        sent = send_message(
            self.conn,
            from_session="pi:res",
            to_target="@worker-1",
            kind="task.assign",
            subject="Implement from pack",
            body="Follow attached Context Pack.",
            project="proj-c",
            fork_ref="@researcher",
            root=self.root,
        )
        self.assertEqual(sent["context_pack_id"], pack["id"])
        self.assertEqual(len(sent["artifacts"]), 2)

    def test_stopped_slot_preservation_reclamation_and_purge(self) -> None:
        now = int(time.time())
        register_session(
            self.conn,
            session_id="pi:orch",
            project="proj-r",
            cwd=str(self.root),
            alias="orch",
            pid=os.getpid(),
            now=now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:old-1",
            project="proj-r",
            cwd=str(self.root),
            alias="worker-1",
            pid=os.getpid(),
            resume_ttl=600,
            now=now,
            root=self.root,
        )
        pack = create_context_pack(
            self.conn,
            creator_session="claude:old-1",
            name="wip",
            summary="Halfway through API handler",
            project="proj-r",
            now=now,
            root=self.root,
        )
        # Deregister without --purge keeps stopped slot
        deregister_session(self.conn, session_id="claude:old-1", now=now + 5)

        # Board mention sent while worker-1 is stopped queues cleanly
        post = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Resume notice",
            body="@worker-1 please finish endpoint",
            project="proj-r",
            now=now + 10,
            root=self.root,
        )

        # Restarted session reclaims @worker-1 slot and receives resume_brief
        resumed = register_session(
            self.conn,
            session_id="claude:new-2",
            project="proj-r",
            cwd=str(self.root),
            alias="worker-1",
            pid=os.getpid(),
            now=now + 20,
            root=self.root,
        )
        brief = resumed.get("resume_brief")
        self.assertIsNotNone(brief)
        self.assertEqual(brief["reclaimed_from"], "claude:old-1")
        self.assertEqual(brief["migrated_mention_count"], 1)
        self.assertEqual(brief["latest_context_pack"]["id"], pack["id"])

        msgs, _ = fetch_inbox(self.conn, session_id="claude:new-2", now=now + 20)
        self.assertEqual([m["id"] for m in msgs], [post["id"]])

        # Purge releases alias immediately; resume_ttl expiry releases stopped slot
        deregister_session(self.conn, session_id="claude:new-2", purge=True, now=now + 30)
        row_after = self.conn.execute(
            "SELECT status, alias FROM sessions WHERE session_id = 'claude:new-2'"
        ).fetchone()
        self.assertEqual(row_after["status"], "offline")
        self.assertIsNone(row_after["alias"])

        # Stopped slot expires when resume_ttl elapses
        register_session(
            self.conn,
            session_id="agy:exp-1",
            project="proj-r",
            cwd=str(self.root),
            alias="temp-slot",
            pid=os.getpid(),
            resume_ttl=10,
            now=now + 40,
            root=self.root,
        )
        deregister_session(self.conn, session_id="agy:exp-1", now=now + 41)
        with self.conn:
            reap_stale(self.conn, now=now + 100)
        exp_row = self.conn.execute(
            "SELECT status, alias FROM sessions WHERE session_id = 'agy:exp-1'"
        ).fetchone()
        self.assertEqual(exp_row["status"], "offline")
        self.assertIsNone(exp_row["alias"])


if __name__ == "__main__":
    unittest.main()
