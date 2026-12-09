"""Claude monitor must follow in-process session-id changes (/clear, /resume) signalled by SessionStart."""

from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
CLAUDE_HOOK = REPO_ROOT / "adapters" / "claude" / "hooks" / "session-hook.py"
CLAUDE_MONITOR = REPO_ROOT / "adapters" / "claude" / "bin" / "bus_monitor.py"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.messaging import register_session, send_message, set_listen_mode  # noqa: E402


class ClaudeMonitorRebindTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "bus"
        self.conn = open_db(self.root)
        shim_dir = base / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
        os.chmod(shim, 0o755)
        (base / "fakehome").mkdir()
        self.env = {
            **os.environ,
            "AGENT_BUS_DIR": str(self.root),
            "AGENT_BUS_OWNER_PID": str(os.getpid()),  # stands in for the long-lived Claude process
            "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}",
            "HOME": str(base / "fakehome"),
        }
        self.env.pop("AGENT_BUS_BRIDGE", None)
        self.monitor: subprocess.Popen[str] | None = None

    def tearDown(self) -> None:
        if self.monitor and self.monitor.poll() is None:
            self.monitor.terminate()
            self.monitor.wait(timeout=10)
        self.conn.close()
        self.tmp.cleanup()

    def _wait_registered(self, session_id: str, timeout: float = 10.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.conn.execute("SELECT 1 FROM sessions WHERE session_id = ?", (session_id,)).fetchone():
                return
            time.sleep(0.1)
        self.fail(f"{session_id} never registered")

    def _read_event(self, timeout: float = 10.0) -> dict[str, object]:
        assert self.monitor and self.monitor.stdout
        ready, _, _ = select.select([self.monitor.stdout], [], [], timeout)
        self.assertTrue(ready, "monitor emitted nothing")
        return json.loads(self.monitor.stdout.readline())

    def _start_monitor(self, native_id: str) -> None:
        self.monitor = subprocess.Popen(
            [sys.executable, str(CLAUDE_MONITOR)],
            env={**self.env, "CLAUDE_CODE_SESSION_ID": native_id},
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=str(self.root),
        )
        self._wait_registered(f"claude:{native_id}")

    def _session_start_hook(self, native_id: str) -> None:
        proc = subprocess.run(
            [sys.executable, str(CLAUDE_HOOK), "session_start"],
            input=json.dumps({"session_id": native_id, "cwd": str(self.root)}),
            capture_output=True, text=True, env=self.env, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_monitor_pushes_mail_that_was_waiting_before_the_switch(self) -> None:
        # /resume into a session that already has unread mail: push it on rebind, not on the next message.
        self._start_monitor("old-1")
        register_session(
            self.conn, session_id="claude:resumed-3", project="_global", cwd=str(self.root),
            listen_mode="normal", pid=os.getpid(), root=self.root,
        )
        send_message(
            self.conn, from_session="pi:peer", to_target="claude:resumed-3", kind="query",
            subject="Waiting while away", body="hi", priority="normal", project="_global", root=self.root,
        )
        self._session_start_hook("resumed-3")
        event = self._read_event()
        self.assertEqual(event["session_id"], "claude:resumed-3")
        self.assertIn("Waiting while away", str(event["digest"]))

    def test_monitor_follows_session_id_change_signalled_by_session_start(self) -> None:
        self._start_monitor("old-1")

        # /clear: same Claude process, new session id; SessionStart hook fires with the new id.
        self._session_start_hook("new-2")
        set_listen_mode(self.conn, session_id="claude:new-2", listen_mode="normal")
        time.sleep(1.0)  # let the monitor notice the pointer before mail arrives

        send_message(
            self.conn, from_session="pi:peer", to_target="claude:new-2", kind="query",
            subject="Ping after clear", body="still there?", priority="normal", project="_global", root=self.root,
        )
        event = self._read_event()
        self.assertEqual(event["session_id"], "claude:new-2")
        self.assertIn("Ping after clear", str(event["digest"]))


if __name__ == "__main__":
    unittest.main()
