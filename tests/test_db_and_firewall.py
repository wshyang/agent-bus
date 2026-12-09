"""Tests for SQLite WAL schema, context-pollution firewall, artifacts, and harness extensibility."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
BIN_PATH = REPO_ROOT / "bin" / "agent-bus"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import (  # noqa: E402
    FirewallError,
    format_untrusted_message,
    stage_artifact,
    validate_envelope,
)
from agent_bus.messaging import (  # noqa: E402
    ack_messages,
    fetch_inbox,
    register_session,
    send_message,
)


class DbAndFirewallTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_inline_byte_limits_enforced(self) -> None:
        # 4096 bytes allowed for query / task.assign
        ok = validate_envelope(
            kind="task.assign",
            priority="normal",
            to_target="queue:agy/worker",
            subject="bounded task",
            body="a" * 4096,
        )
        self.assertEqual(ok["body_bytes"], 4096)

        # 4097 bytes rejected with actionable --artifact hint
        with self.assertRaises(FirewallError) as ctx:
            validate_envelope(
                kind="task.assign",
                priority="normal",
                to_target="queue:agy/worker",
                subject="too big",
                body="a" * 4097,
            )
        self.assertEqual(ctx.exception.code, "BODY_TOO_LARGE")
        self.assertIn("--artifact", str(ctx.exception))

        # task.result allows 8192 bytes, rejects 8193
        ok_res = validate_envelope(
            kind="task.result",
            priority="normal",
            to_target="pi:sess-1",
            subject="result",
            body="b" * 8192,
        )
        self.assertEqual(ok_res["body_bytes"], 8192)
        with self.assertRaises(FirewallError) as ctx2:
            validate_envelope(
                kind="task.result",
                priority="normal",
                to_target="pi:sess-1",
                subject="too big result",
                body="b" * 8193,
            )
        self.assertEqual(ctx2.exception.code, "BODY_TOO_LARGE")

    def test_subject_and_artifact_validation(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            validate_envelope(
                kind="query",
                priority=None,
                to_target="claude:abc",
                subject="line1\nline2",
                body="hello",
            )
        self.assertEqual(ctx.exception.code, "INVALID_SUBJECT")

        with self.assertRaises(FirewallError) as ctx2:
            validate_envelope(
                kind="query",
                priority=None,
                to_target="claude:abc",
                subject="s" * 161,
                body="hello",
            )
        self.assertEqual(ctx2.exception.code, "SUBJECT_TOO_LARGE")

        with self.assertRaises(FirewallError) as ctx3:
            validate_envelope(
                kind="query",
                priority=None,
                to_target="claude:abc",
                subject="missing file",
                body="see attached",
                artifacts=[str(self.root / "does-not-exist.txt")],
            )
        self.assertEqual(ctx3.exception.code, "ARTIFACT_NOT_FOUND")

        art = stage_artifact("trace.log", b"line1\nline2\n", self.root)
        self.assertTrue(art.exists())
        self.assertEqual(stat.S_IMODE(art.lstat().st_mode), 0o600)
        ok = validate_envelope(
            kind="query",
            priority=None,
            to_target="claude:abc",
            subject="with artifact",
            body="see trace",
            artifacts=[str(art)],
        )
        self.assertEqual(ok["artifacts"], [str(art)])

    def test_extensible_harnesses_and_untrusted_framing(self) -> None:
        harnesses = [
            ("pi:pi-01", "pi-orch", "orchestrator", "orchestrator"),
            ("claude:cl-01", "cl-rev", "reviewer", "subagent-host"),
            ("agy:ag-01", "ag-ui", "worker", "subagent-host"),
            ("opencode:oc-01", "oc-peer", "worker", "peer"),
            ("custom-cli:cc-99", "custom", "peer", "peer"),
        ]
        for sid, alias, role, mode in harnesses:
            rec = register_session(
                self.conn,
                session_id=sid,
                project="proj-x",
                cwd=str(self.root),
                alias=alias,
                role=role,
                mode=mode,
                pid=os.getpid(),
                root=self.root,
            )
            self.assertEqual(rec["session_id"], sid)

        sent = send_message(
            self.conn,
            from_session="custom-cli:cc-99",
            to_target="@oc-peer",
            kind="query",
            subject="Schema check",
            body="Does endpoint /v2 return 409 on stale version?",
            project="proj-x",
            root=self.root,
        )
        self.assertEqual(sent["resolved_to"], "opencode:oc-01")

        msgs, senders = fetch_inbox(self.conn, session_id="opencode:oc-01")
        self.assertEqual(len(msgs), 1)
        rendered = format_untrusted_message(msgs[0], senders.get(msgs[0]["from_session"]))
        self.assertIn("[agent-bus untrusted-message", rendered)
        self.assertIn("FROM: custom-cli:cc-99 (@custom, role=peer, mode=peer)", rendered)
        self.assertIn("[/agent-bus]", rendered)

        self.assertEqual(ack_messages(self.conn, session_id="opencode:oc-01", message_ids=[sent["id"]]), 1)
        msgs_after, _ = fetch_inbox(self.conn, session_id="opencode:oc-01")
        self.assertEqual(len(msgs_after), 0)

    def test_cli_firewall_exit_code_2(self) -> None:
        env = dict(os.environ)
        env["AGENT_BUS_DIR"] = str(self.root)
        proc = subprocess.run(
            [
                sys.executable,
                str(BIN_PATH),
                "--session",
                "pi:cli-1",
                "--json",
                "send",
                "--to",
                "agy:cli-2",
                "--kind",
                "query",
                "--subject",
                "oversized",
                "--body",
                "x" * 5000,
            ],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(proc.returncode, 2)
        err = json.loads(proc.stderr)
        self.assertEqual(err["error"], "BODY_TOO_LARGE")


if __name__ == "__main__":
    unittest.main()
