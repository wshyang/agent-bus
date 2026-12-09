"""Subagent isolation: peers/broadcast filtering, agy Stop-hook escape, pi non-UI defaults."""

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
AGY_HOOK = REPO_ROOT / "adapters" / "agy" / "hooks" / "bus-hook.py"
PI_ADAPTER = REPO_ROOT / "adapters" / "pi" / "index.ts"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.messaging import list_peers, register_session, send_message, set_listen_mode  # noqa: E402
from agent_bus.tombstone import SessionStores  # noqa: E402

PROJ = "proj-iso"

# Drives the real pi adapter with a fake ExtensionAPI; registers via the agent-bus shim.
PI_DRIVER = r"""
import { pathToFileURL } from "node:url";
const handlers = {};
const pi = {
  on: (e, h) => { handlers[e] = h; },
  registerCommand: () => {},
  sendMessage: () => {},
};
const mod = await import(pathToFileURL(process.argv[2]).href);
mod.default(pi);
const ctx = {
  hasUI: process.argv[4] === "ui",
  cwd: process.argv[3],
  sessionManager: { getSessionId: () => process.argv[5] },
  isIdle: () => true,
  hasPendingMessages: () => false,
  ui: { notify: () => {} },
  compact: () => {},
};
await handlers.session_start({}, ctx);
console.log(JSON.stringify({ sessionId: process.env.AGENT_BUS_SESSION_ID }));
process.exit(0);
"""


class SubagentIsolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "bus"
        self.conn = open_db(self.root)
        # Empty harness stores so list_peers tombstone scans stay hermetic.
        for name in ("claude", "pi", "agy-cli", "agy-ide"):
            (base / name).mkdir(parents=True, exist_ok=True)
        self.stores = SessionStores(
            claude_dir=base / "claude",
            pi_dir=base / "pi",
            agy_dirs=(base / "agy-cli", base / "agy-ide"),
            opencode_db=base / "opencode" / "opencode.db",
        )
        shim_dir = base / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(
            f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n",
            encoding="utf-8",
        )
        os.chmod(shim, 0o755)
        (base / "fakehome").mkdir()
        self.base_env = dict(os.environ)
        self.base_env.update(
            {
                "AGENT_BUS_DIR": str(self.root),
                "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}",
                "HOME": str(base / "fakehome"),
            }
        )
        for key in (
            "AGENT_BUS_SESSION_ID",
            "AGENT_BUS_SUBAGENT",
            "AGENT_BUS_LISTEN",
            "AGENT_BUS_ROLE",
            "AGENT_BUS_MODE",
            "AGENT_BUS_ALIAS",
            "AGENT_BUS_BRIDGE",
            "AGENT_BUS_AGY_AUTO_WAIT",
        ):
            self.base_env.pop(key, None)
        self.driver = base / "pi_driver.mjs"
        self.driver.write_text(PI_DRIVER, encoding="utf-8")

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _row(self, session_id: str):
        return self.conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()

    def _register_core_peers(self) -> None:
        register_session(
            self.conn, session_id="pi:peer1", project=PROJ, cwd=str(self.root),
            role="peer", listen_mode="normal", pid=os.getpid(), root=self.root,
        )
        register_session(
            self.conn, session_id="pi:peer2", project=PROJ, cwd=str(self.root),
            role="peer", listen_mode="normal", pid=os.getpid(), root=self.root,
        )
        register_session(
            self.conn, session_id="pi:sub1", project=PROJ, cwd=str(self.root),
            role="subagent", listen_mode="off", pid=os.getpid(), root=self.root,
        )
        register_session(
            self.conn, session_id="agy:quiet", project=PROJ, cwd=str(self.root),
            role="peer", listen_mode="off", pid=os.getpid(), root=self.root,
        )

    def test_default_peers_exclude_subagents_but_all_includes_them(self) -> None:
        self._register_core_peers()
        default_ids = {
            r["session_id"]
            for r in list_peers(self.conn, project=PROJ, stores=self.stores)
        }
        self.assertNotIn("pi:sub1", default_ids)
        self.assertIn("pi:peer1", default_ids)
        self.assertIn("pi:peer2", default_ids)

        all_ids = {
            r["session_id"]
            for r in list_peers(
                self.conn, project=PROJ, include_offline=True, stores=self.stores
            )
        }
        self.assertIn("pi:sub1", all_ids)

    def test_project_broadcast_skips_subagents_and_listen_off(self) -> None:
        self._register_core_peers()
        res = send_message(
            self.conn,
            from_session="pi:peer1",
            to_target=f"project:{PROJ}",
            kind="query",
            subject="Team ping",
            body="Hello team",
            project=PROJ,
            root=self.root,
        )
        self.assertTrue(res["broadcast"])
        recipients = {
            r["resolved_to"]
            for r in self.conn.execute(
                "SELECT resolved_to FROM messages WHERE id IN ({})".format(
                    ",".join("?" for _ in res["message_ids"])
                ),
                res["message_ids"],
            ).fetchall()
        }
        self.assertEqual(recipients, {"pi:peer2"})

    def _run_agy_hook(
        self, payload: dict[str, object], extra_env: dict[str, str] | None = None
    ) -> dict[str, object]:
        env = dict(self.base_env)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [sys.executable, str(AGY_HOOK)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_agy_subagent_registration_and_stop_never_traps(self) -> None:
        # Payload-marked subagent registers subagent/off and exits cleanly on Stop.
        out = self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": "sub-agy-1",
                "isSubagent": True,
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out, {})
        row = self._row("agy:sub-agy-1")
        self.assertIsNotNone(row)
        self.assertEqual(row["role"], "subagent")
        self.assertEqual(row["listen_mode"], "off")

        out_stop = self._run_agy_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "sub-agy-1",
                "isSubagent": True,
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_stop, {})

        # Even with listen flipped back on, a role=subagent row is never trapped.
        set_listen_mode(self.conn, session_id="agy:sub-agy-1", listen_mode="normal")
        out_stop2 = self._run_agy_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "sub-agy-1",
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_stop2, {})

        # parentConversationId payload and AGENT_BUS_SUBAGENT=1 env both detect subagents.
        self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": "sub-agy-2",
                "parentConversationId": "parent-conv",
                "cwd": str(self.root),
            }
        )
        row2 = self._row("agy:sub-agy-2")
        self.assertEqual((row2["role"], row2["listen_mode"]), ("subagent", "off"))

        self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": "sub-agy-3",
                "cwd": str(self.root),
            },
            extra_env={"AGENT_BUS_SUBAGENT": "1"},
        )
        row3 = self._row("agy:sub-agy-3")
        self.assertEqual((row3["role"], row3["listen_mode"]), ("subagent", "off"))

        # Explicit env overrides win registration, but a subagent Stop payload still escapes.
        self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": "agy-worker",
                "isSubagent": True,
                "cwd": str(self.root),
            },
            extra_env={"AGENT_BUS_LISTEN": "normal", "AGENT_BUS_ROLE": "worker"},
        )
        row4 = self._row("agy:agy-worker")
        self.assertEqual((row4["role"], row4["listen_mode"]), ("worker", "normal"))

        out_stop_sub = self._run_agy_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "agy-worker",
                "isSubagent": True,
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_stop_sub, {})

        # The same worker without a subagent payload keeps normal Stop re-arm behavior.
        out_stop_normal = self._run_agy_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "agy-worker",
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_stop_normal.get("decision"), "continue")

    def _run_pi_adapter(
        self, *, has_ui: bool, native_id: str, extra_env: dict[str, str] | None = None
    ) -> dict[str, str]:
        env = dict(self.base_env)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [
                "node",
                str(self.driver),
                str(PI_ADAPTER),
                str(self.root),
                "ui" if has_ui else "noui",
                native_id,
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout.strip().splitlines()[-1])

    @unittest.skipUnless(shutil.which("node"), "node not installed")
    def test_pi_non_ui_defaults_to_subagent_off_and_env_overrides(self) -> None:
        out = self._run_pi_adapter(has_ui=False, native_id="pisub1")
        self.assertEqual(out["sessionId"], "pi:pisub1")
        row = self._row("pi:pisub1")
        self.assertIsNotNone(row)
        self.assertEqual((row["role"], row["listen_mode"]), ("subagent", "off"))

        self._run_pi_adapter(
            has_ui=False,
            native_id="piwork1",
            extra_env={"AGENT_BUS_LISTEN": "normal", "AGENT_BUS_ROLE": "worker"},
        )
        row2 = self._row("pi:piwork1")
        self.assertEqual((row2["role"], row2["listen_mode"]), ("worker", "normal"))

        self._run_pi_adapter(has_ui=True, native_id="piui1")
        row3 = self._row("pi:piui1")
        self.assertEqual((row3["role"], row3["listen_mode"]), ("peer", "normal"))

        self._run_pi_adapter(
            has_ui=True, native_id="piuissub", extra_env={"AGENT_BUS_SUBAGENT": "1"}
        )
        row4 = self._row("pi:piuissub")
        self.assertEqual((row4["role"], row4["listen_mode"]), ("subagent", "off"))


if __name__ == "__main__":
    unittest.main()
