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
CLAUDE_HOOK = REPO_ROOT / "adapters" / "claude" / "hooks" / "session-hook.py"
OPENCODE_V1 = REPO_ROOT / "adapters" / "opencode" / "index.js"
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
            "AGENT_BUS_PARENT_SESSION",
            "AGENT_BUS_SUBAGENT",
            "AGENT_BUS_LISTEN",
            "AGENT_BUS_ROLE",
            "AGENT_BUS_MODE",
            "AGENT_BUS_ALIAS",
            "AGENT_BUS_BRIDGE",
            "AGENT_BUS_AGY_AUTO_WAIT",
            "AGENT_BUS_AGY_BRAIN_DIR",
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

        self._run_pi_adapter(
            has_ui=True,
            native_id="pichild1",
            extra_env={"AGENT_BUS_PARENT_SESSION": "pi:piui1"},
        )
        row5 = self._row("pi:pichild1")
        self.assertEqual((row5["role"], row5["listen_mode"]), ("subagent", "off"))
        self.assertEqual(row5["parent_session_id"], "pi:piui1")

    def test_agy_detects_subagent_from_brain_descriptor_without_false_positives(self) -> None:
        brain = Path(self.tmp.name) / "agy-brain"
        parent_id = "parent-conv-1"
        child_id = "child-conv-1"
        sibling_id = "sibling-conv-2"
        sub_dir = brain / parent_id / ".system_generated" / "subagents"
        sub_dir.mkdir(parents=True)
        (sub_dir / f"{child_id}.json").write_text(
            json.dumps({"conversationId": child_id}), encoding="utf-8"
        )
        (brain / child_id / ".system_generated" / "logs").mkdir(parents=True)
        (brain / sibling_id).mkdir(parents=True)

        # Child has NO isSubagent field in payload — detected solely from brain/<parent>/.system_generated/subagents/.
        out = self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": child_id,
                "artifactDirectoryPath": str(brain / child_id),
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out, {})
        row = self._row(f"agy:{child_id}")
        self.assertIsNotNone(row)
        self.assertEqual((row["role"], row["listen_mode"]), ("subagent", "off"))
        self.assertEqual(row["parent_session_id"], f"agy:{parent_id}")

        # Stop never prompts `agent-bus wait` even when resolved via transcriptPath alone.
        out_stop = self._run_agy_hook(
            {
                "hookEventName": "Stop",
                "conversationId": child_id,
                "transcriptPath": str(brain / child_id / ".system_generated" / "logs" / "transcript.jsonl"),
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_stop, {})

        # Independent top-level conversation in the same brain root stays peer/normal.
        self._run_agy_hook(
            {
                "hookEventName": "SessionStart",
                "conversationId": sibling_id,
                "artifactDirectoryPath": str(brain / sibling_id),
                "cwd": str(self.root),
            }
        )
        sib = self._row(f"agy:{sibling_id}")
        self.assertEqual((sib["role"], sib["listen_mode"]), ("peer", "normal"))
        self.assertIsNone(sib["parent_session_id"])

    def _run_hook(
        self, script: Path, args: list[str], payload: dict[str, object], extra_env: dict[str, str] | None = None
    ) -> dict[str, object]:
        env = dict(self.base_env)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [sys.executable, str(script), *args],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_claude_subagent_registers_silent_preserves_parent_pointer_and_escapes_stop(self) -> None:
        # Parent registers first and writes owners/claude-<pid>.
        self._run_hook(
            CLAUDE_HOOK,
            ["session_start"],
            {"session_id": "claude-main", "cwd": str(self.root)},
        )
        owners = list((self.root / "owners").glob("claude-*"))
        self.assertEqual(len(owners), 1)
        self.assertEqual(owners[0].read_text(encoding="utf-8").strip(), "claude:claude-main")

        # Subagent carries agent_type / parent_session_id: must register subagent/off and NOT steal owner pointer.
        self._run_hook(
            CLAUDE_HOOK,
            ["session_start"],
            {
                "session_id": "claude-sub-1",
                "parent_session_id": "claude-main",
                "agent_type": "Explore",
                "cwd": str(self.root),
            },
        )
        sub_row = self._row("claude:claude-sub-1")
        self.assertIsNotNone(sub_row)
        self.assertEqual((sub_row["role"], sub_row["listen_mode"]), ("subagent", "off"))
        self.assertEqual(sub_row["parent_session_id"], "claude:claude-main")
        self.assertEqual(owners[0].read_text(encoding="utf-8").strip(), "claude:claude-main")

        # Even if urgent mail is queued and listen flipped on, Stop stays silent for role=subagent.
        set_listen_mode(self.conn, session_id="claude:claude-sub-1", listen_mode="normal")
        send_message(
            self.conn,
            from_session="claude:claude-main",
            to_target="claude:claude-sub-1",
            kind="blocker",
            priority="urgent",
            subject="Urgent ping",
            body="Do not trap subagent",
            project=sub_row["project"],
            allow_offline=True,
            root=self.root,
        )
        out_stop = self._run_hook(
            CLAUDE_HOOK,
            ["stop"],
            {"session_id": "claude-sub-1", "cwd": str(self.root)},
        )
        self.assertEqual(out_stop, {})

    @unittest.skipUnless(shutil.which("node"), "node not installed")
    def test_opencode_isolates_subagents_and_ignores_child_events(self) -> None:
        v1_driver = Path(self.tmp.name) / "oc_v1_driver.mjs"
        v1_driver.write_text(
            """
import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(process.argv[2]).href);
let prompts = 0;
const hooks = await mod.AgentBusPlugin({
  client: { session: { promptAsync: async () => { prompts += 1; } } },
  directory: process.argv[3],
});
// Child event (non-session.*) must be ignored and never bind.
await hooks.event({ event: { type: "message.updated", properties: { sessionID: "oc-child", parentID: "oc-parent" } } });
await hooks.event({ event: { type: "session.created", properties: { info: { id: "oc-main" } } } });
console.log(JSON.stringify({ prompts }));
process.exit(0);
""",
            encoding="utf-8",
        )
        env = dict(self.base_env)
        env["AGENT_BUS_SUBAGENT"] = "1"
        env["AGENT_BUS_PARENT_SESSION"] = "opencode:oc-root"
        proc = subprocess.run(
            ["node", str(v1_driver), str(OPENCODE_V1), str(self.root)],
            capture_output=True, text=True, env=env, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIsNone(self._row("opencode:oc-child"))
        row = self._row("opencode:oc-main")
        self.assertIsNotNone(row)
        self.assertEqual((row["role"], row["listen_mode"]), ("subagent", "off"))
        self.assertEqual(row["parent_session_id"], "opencode:oc-root")


if __name__ == "__main__":
    unittest.main()
