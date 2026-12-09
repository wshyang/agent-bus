"""OpenCode plugin must keep its bus identity on the top-level session (child/subagent sessions
must not steal it) and must push mail already waiting when it binds a session."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
OPENCODE_PLUGIN = REPO_ROOT / "adapters" / "opencode" / "index.js"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.messaging import register_session, send_message  # noqa: E402

# Drives the real plugin with a fake OpenCode client; prints the promptAsync calls as JSON.
DRIVER = r"""
import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(process.argv[2]).href);
const calls = [];
const client = { session: { promptAsync: async (a) => { calls.push(a); }, summarize: async () => {} } };
const hooks = await mod.AgentBusPlugin({ client, directory: process.argv[3] });
const ev = (type, properties) => hooks.event({ event: { type, properties } });
await ev("session.created", { info: { id: "parent-1" } });
await ev("session.created", { info: { id: "child-1", parentID: "parent-1" } });
await ev("message.updated", { info: { id: "m1", sessionID: "child-1", role: "assistant" } });
await ev("message.part.updated", { sessionID: "child-1" });
await new Promise((r) => setTimeout(r, 4000));
console.log(JSON.stringify({ sessionId: process.env.AGENT_BUS_SESSION_ID, calls }));
process.exit(0);
"""


@unittest.skipUnless(shutil.which("node"), "node not installed")
class OpenCodeSessionBindingTests(unittest.TestCase):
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
        self.driver = base / "driver.mjs"
        self.driver.write_text(DRIVER, encoding="utf-8")
        self.env = {
            **os.environ,
            "AGENT_BUS_DIR": str(self.root),
            "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}",
            "HOME": str(base / "fakehome"),
            "AGENT_BUS_LISTEN": "normal",
        }
        for key in ("AGENT_BUS_SESSION_ID", "OPENCODE_SESSION_ID", "AGENT_BUS_BRIDGE"):
            self.env.pop(key, None)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_child_session_events_do_not_steal_identity_and_backlog_is_pushed(self) -> None:
        register_session(
            self.conn, session_id="opencode:parent-1", project="_global", cwd=str(self.root),
            listen_mode="normal", pid=os.getpid(), root=self.root,
        )
        send_message(
            self.conn, from_session="pi:peer", to_target="opencode:parent-1", kind="query",
            subject="Waiting for parent", body="hi", priority="normal", project="_global", root=self.root,
        )
        proc = subprocess.run(
            ["node", str(self.driver), str(OPENCODE_PLUGIN), str(self.root)],
            capture_output=True, text=True, env=self.env, timeout=60, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout.strip().splitlines()[-1])

        self.assertEqual(out["sessionId"], "opencode:parent-1")
        child = self.conn.execute("SELECT 1 FROM sessions WHERE session_id = 'opencode:child-1'").fetchone()
        self.assertIsNone(child, "child/subagent session must not register as the bus identity")
        texts = [p["text"] for c in out["calls"] for p in c["body"]["parts"]]
        self.assertTrue(any("Waiting for parent" in t for t in texts), out)
        self.assertTrue(all(c["path"]["id"] == "parent-1" for c in out["calls"]), out)


if __name__ == "__main__":
    unittest.main()
