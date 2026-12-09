"""Zero-token per-session activity: busy/idle pushes from hooks + derived `doing` label."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
CLAUDE_HOOK = REPO_ROOT / "adapters" / "claude" / "hooks" / "session-hook.py"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.ledger import add_task, init_swarm, update_task  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    heartbeat_session,
    pause_quota,
    register_session,
    send_message,
)
from agent_bus.watch import build_status, format_status_text  # noqa: E402

PROJECT = "proj-act"


class SessionActivityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid in ("pi:orch", "claude:w1"):
            register_session(
                self.conn, session_id=sid, project=PROJECT, cwd=str(self.root), pid=os.getpid(), root=self.root
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _doing(self, session_id: str) -> str | None:
        sessions = build_status(self.conn, project=PROJECT)["sessions"]
        return next(s for s in sessions if s["session_id"] == session_id).get("doing")

    def test_doing_is_none_without_claimed_work(self) -> None:
        self.assertIsNone(self._doing("claude:w1"))

    def test_doing_shows_claimed_queue_message_subject(self) -> None:
        send_message(
            self.conn, from_session="pi:orch", to_target="queue:any/worker", kind="task.assign",
            subject="Fix login redirect", body="details", project=PROJECT, root=self.root,
        )
        claimed, _ = claim_queue_task(self.conn, session_id="claude:w1", project=PROJECT, queues=["queue:any/worker"])
        self.assertIsNotNone(claimed)
        self.assertEqual(self._doing("claude:w1"), "Fix login redirect")
        self.assertIn('doing="Fix login redirect"', format_status_text(build_status(self.conn, project=PROJECT)))

    def test_doing_prefers_working_swarm_task_title(self) -> None:
        init_swarm(self.conn, project=PROJECT, title="Sprint", created_by="pi:orch", root=self.root)
        task = add_task(self.conn, project=PROJECT, title="Extract verifier", owner_ref="claude:w1")
        self.assertIsNone(self._doing("claude:w1"))  # pending is not "doing"
        update_task(self.conn, task_id=task["id"], state="working")
        self.assertEqual(self._doing("claude:w1"), "Extract verifier")

    def test_busy_push_does_not_clear_quota_pause(self) -> None:
        pause_quota(self.conn, session_id="claude:w1", reason="rate limit")
        for status in ("busy", "idle"):
            rec = heartbeat_session(self.conn, session_id="claude:w1", status=status)
            self.assertEqual(rec["status"], "paused_quota")
        self.assertEqual(heartbeat_session(self.conn, session_id="pi:orch", status="busy")["status"], "busy")

    def test_claude_hook_pushes_busy_on_prompt_and_idle_on_stop(self) -> None:
        shim_dir = Path(self.tmp.name) / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
        os.chmod(shim, 0o755)
        env = dict(os.environ)
        env["AGENT_BUS_DIR"] = str(self.root)
        env["AGENT_BUS_OWNER_PID"] = str(os.getpid())  # live owner, so reaping keeps the session
        env["PATH"] = f"{shim_dir}:{env.get('PATH', '')}"
        env["HOME"] = str(Path(self.tmp.name) / "fakehome")
        Path(env["HOME"]).mkdir()

        def run_hook(event: str, payload: dict[str, object]) -> str:
            proc = subprocess.run(
                [sys.executable, str(CLAUDE_HOOK), event], input=json.dumps(payload),
                capture_output=True, text=True, env=env, check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return proc.stdout.strip()

        def status() -> str:
            row = self.conn.execute("SELECT status FROM sessions WHERE session_id = 'claude:cl-1'").fetchone()
            return str(row["status"])

        base = {"session_id": "cl-1", "cwd": str(self.root)}
        self.assertEqual(run_hook("session_start", base), "{}")
        # UserPromptSubmit stdout is model context: hook must emit only empty JSON.
        self.assertEqual(run_hook("user_prompt", base), "{}")
        self.assertEqual(status(), "busy")
        self.assertEqual(json.loads(run_hook("stop", {**base, "stop_hook_active": False})), {})
        self.assertEqual(status(), "idle")


if __name__ == "__main__":
    unittest.main()
