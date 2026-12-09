"""Tests for compact-on-result: validation, claim filter, post-result spool signal, headless claude worker."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
CLAUDE_HOOK = REPO_ROOT / "adapters" / "claude" / "hooks" / "session-hook.py"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.headless import HeadlessConfig, handle_message, run_once, run_worker  # noqa: E402
from agent_bus.messaging import wait_for_messages  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    fanout_tasks,
    handoff_task,
    register_session,
    reply_message,
    send_message,
)
from agent_bus.spool import read_spool_since  # noqa: E402

PROJ = "proj-compact"
SESSIONS = (
    ("pi:orch", "orchestrator"),
    ("pi:w1", "worker"),
    ("opencode:w2", "worker"),
    ("agy:w3", "worker"),
    ("claude:w4", "worker"),
    ("claude-headless:w5", "worker"),
)


class _BusCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        for sid, role in SESSIONS:
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root), role=role,
                alias=sid.split(":", 1)[1], listen_mode="normal", pid=os.getpid(), now=self.now, root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _send(self, to: str, kind: str = "task.assign", compact: bool = True) -> dict:
        return send_message(
            self.conn, from_session="pi:orch", to_target=to, kind=kind, subject="Do it", body="work",
            project=PROJ, compact=compact, now=self.now, root=self.root,
        )

    def _row(self, msg_id: str) -> sqlite3.Row:
        return self.conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()

    def _count(self) -> int:
        return int(self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0])


class CompactValidationTests(_BusCase):
    def test_unsupported_targets_rejected_and_nothing_stored(self) -> None:
        for target in ("agy:w3", "claude:w4", "@w3", "@w4", "board", f"project:{PROJ}", "queue:agy/worker"):
            with self.subTest(target=target):
                before = self._count()
                with self.assertRaises(FirewallError) as ctx:
                    self._send(target)
                self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")
                self.assertEqual(self._count(), before)

    def test_claude_error_hints_headless(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._send("claude:w4")
        self.assertIn("headless claude", str(ctx.exception))

    def test_supported_targets_store_flag(self) -> None:
        for target in ("pi:w1", "opencode:w2", "claude-headless:w5", "@w1", "queue:pi/worker", "queue:any/worker"):
            with self.subTest(target=target):
                msg = self._send(target)
                self.assertEqual(self._row(msg["id"])["compact_after"], 1)

    def test_default_is_off(self) -> None:
        msg = self._send("agy:w3", compact=False)
        self.assertEqual(self._row(msg["id"])["compact_after"], 0)

    def test_compact_requires_task_assign(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._send("pi:w1", kind="query")
        self.assertEqual(ctx.exception.code, "INVALID_COMPACT")

    def test_fanout_rejects_unsupported_target(self) -> None:
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            fanout_tasks(
                self.conn, from_session="pi:orch", to_target="agy:w3", subject="Build", slices=["a", "b"],
                project=PROJ, compact=True, now=self.now, root=self.root,
            )
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")
        self.assertEqual(self._count(), before)

    def test_fanout_supported_sets_flag_on_every_slice(self) -> None:
        batch = fanout_tasks(
            self.conn, from_session="pi:orch", to_target="queue:any/worker", subject="Build", slices=["a", "b"],
            project=PROJ, compact=True, now=self.now, root=self.root,
        )
        flags = [self._row(mid)["compact_after"] for mid in batch["slice_message_ids"]]
        self.assertEqual(flags, [1, 1])

    def test_any_queue_skips_unsupported_claimer(self) -> None:
        self._send("queue:any/worker")
        got, _ = claim_queue_task(conn=self.conn, session_id="agy:w3", project=PROJ, now=self.now)
        self.assertIsNone(got)
        got, _ = claim_queue_task(conn=self.conn, session_id="pi:w1", project=PROJ, now=self.now)
        self.assertIsNotNone(got)

    def test_handoff_to_unsupported_target_rejected(self) -> None:
        self._send("queue:any/worker")
        got, _ = claim_queue_task(conn=self.conn, session_id="pi:w1", project=PROJ, now=self.now)
        assert got is not None
        with self.assertRaises(FirewallError) as ctx:
            handoff_task(self.conn, session_id="pi:w1", message_id=got["id"], to_target="agy:w3", now=self.now, root=self.root)
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")


class CompactSignalTests(_BusCase):
    def _compact_records(self, sid: str) -> list[dict]:
        records, _ = read_spool_since(sid, 0, self.root)
        return [r for r in records if r.get("post_action") == "compact"]

    def test_worker_result_emits_self_spool_record(self) -> None:
        task = self._send("pi:w1")
        reply_message(self.conn, from_session="pi:w1", parent_msg_id=task["id"], kind="task.result", body="done", now=self.now, root=self.root)
        recs = self._compact_records("pi:w1")
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["parent_id"], task["id"])

    def test_no_record_without_flag(self) -> None:
        task = self._send("pi:w1", compact=False)
        reply_message(self.conn, from_session="pi:w1", parent_msg_id=task["id"], kind="task.result", body="done", now=self.now, root=self.root)
        self.assertEqual(self._compact_records("pi:w1"), [])

    def test_no_record_for_non_assignee_or_non_result(self) -> None:
        task = self._send("pi:w1")
        reply_message(self.conn, from_session="opencode:w2", parent_msg_id=task["id"], kind="task.result", body="x", now=self.now, root=self.root)
        reply_message(self.conn, from_session="pi:w1", parent_msg_id=task["id"], kind="reply", body="ack", now=self.now, root=self.root)
        self.assertEqual(self._compact_records("opencode:w2"), [])
        self.assertEqual(self._compact_records("pi:w1"), [])


class CompactQueueAndSignalExtraTests(_BusCase):
    def _compact_records(self, sid: str) -> list[dict]:
        records, _ = read_spool_since(sid, 0, self.root)
        return [r for r in records if r.get("post_action") == "compact"]

    def test_unsupported_waiter_is_not_woken_by_compact_queue_task(self) -> None:
        register_session(self.conn, session_id="agy:host", project=PROJ, cwd=str(self.root), role="worker",
                         mode="subagent-host", listen_mode="normal", pid=os.getpid(), root=self.root)
        self._send("queue:any/worker")
        res = wait_for_messages(session_id="agy:host", timeout=0.5, include_queues=True, heartbeat_interval=0, root=self.root)
        self.assertEqual(res["status"], "timeout")
        records, _ = read_spool_since("agy:host", 0, self.root)
        self.assertEqual(records, [])

    def test_claimed_task_result_emits_record_once(self) -> None:
        self._send("queue:any/worker")
        got, _ = claim_queue_task(conn=self.conn, session_id="opencode:w2", project=PROJ, now=self.now)
        assert got is not None
        for _ in range(2):
            reply_message(self.conn, from_session="opencode:w2", parent_msg_id=got["id"], kind="task.result", body="d", now=self.now, root=self.root)
        self.assertEqual(len(self._compact_records("opencode:w2")), 1)

    def test_idempotent_replay_with_compact(self) -> None:
        a = send_message(self.conn, from_session="pi:orch", to_target="pi:w1", kind="task.assign", subject="s", body="b",
                         project=PROJ, compact=True, idempotency_key="k1", now=self.now, root=self.root)
        b = send_message(self.conn, from_session="pi:orch", to_target="pi:w1", kind="task.assign", subject="s", body="b",
                         project=PROJ, compact=True, idempotency_key="k1", now=self.now, root=self.root)
        self.assertEqual(a["id"], b["id"])

    def test_claude_queue_rejected(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._send("queue:claude/worker")
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")
        self.assertIn("claude-headless", str(ctx.exception))


class MigrationTests(unittest.TestCase):
    def test_v3_db_gains_compact_after(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "bus"
            conn = open_db(root)
            conn.execute("ALTER TABLE messages DROP COLUMN compact_after")
            conn.execute("PRAGMA user_version = 3")
            conn.close()
            conn = open_db(root)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
            ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
            conn.close()
        self.assertIn("compact_after", cols)
        self.assertEqual(ver, SCHEMA_VERSION)
        self.assertGreaterEqual(SCHEMA_VERSION, 4)


FAKE_CLAUDE = textwrap.dedent(
    """\
    #!{python}
    import json, os, re, sqlite3, sys, time
    argv = sys.argv[1:]
    prompt = sys.stdin.read()
    log = os.environ["FAKE_CLAUDE_LOG"]
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{"argv": argv, "stdin": prompt, "bridge": os.environ.get("AGENT_BUS_BRIDGE")}}) + "\\n")
    flag = "--resume" if "--resume" in argv else "--session-id"
    marker = log + ".sess-" + argv[argv.index(flag) + 1]
    if flag == "--resume" and not os.path.exists(marker):
        print("No conversation found", file=sys.stderr)
        sys.exit(1)
    if flag == "--session-id" and os.path.exists(marker):
        print(json.dumps({{"result": "Session ID already in use", "is_error": True, "num_turns": 0}}))
        sys.exit(1)
    if "EARLYCRASH" in prompt:
        sys.exit(3)
    open(marker, "a").close()
    if "CRASH" in prompt:
        print("boom", file=sys.stderr)
        sys.exit(3)
    if "SLOW" in prompt:
        time.sleep(1.2)
    if "CANCELME" in prompt:
        mid = re.search(r"id=(msg_\\S+)", prompt).group(1)
        db = sqlite3.connect(os.environ["FAKE_BUS_DB"])
        db.execute("UPDATE messages SET state = 'cancelled' WHERE id = ?", (mid,))
        db.commit()
    if prompt.strip() == "/compact":
        out = {{"result": "", "is_error": False, "num_turns": 1}}
    elif "FAIL" in prompt:
        out = {{"result": "model refused", "is_error": True, "num_turns": 1}}
    elif "BIG" in prompt:
        out = {{"result": "x" * 20000, "is_error": False, "num_turns": 1}}
    elif "MID" in prompt:
        out = {{"result": "y" * 6000, "is_error": False, "num_turns": 1}}
    else:
        out = {{"result": "fake result", "is_error": False, "num_turns": 1}}
    print(json.dumps(out))
    """
)


class HeadlessWorkerTests(unittest.TestCase):
    SID = "claude-headless:11111111-2222-3333-4444-555555555555"

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "bus"
        self.conn = open_db(self.root)
        self.log = base / "claude.log"
        fake = base / "claude"
        fake.write_text(FAKE_CLAUDE.format(python=sys.executable), encoding="utf-8")
        os.chmod(fake, 0o755)
        self._old_log = os.environ.get("FAKE_CLAUDE_LOG")
        os.environ["FAKE_CLAUDE_LOG"] = str(self.log)
        os.environ["FAKE_BUS_DB"] = str(self.root / "bus.db")
        for sid in ("pi:orch", self.SID):
            register_session(self.conn, session_id=sid, project=PROJ, cwd=str(base), role="worker", pid=os.getpid(), root=self.root)
        self.cfg = HeadlessConfig(
            session_id=self.SID, cwd=str(base), claude_bin=str(fake), timeout=30, keepalive_secs=0.2, root=self.root
        )

    def tearDown(self) -> None:
        if self._old_log is None:
            os.environ.pop("FAKE_CLAUDE_LOG", None)
        else:
            os.environ["FAKE_CLAUDE_LOG"] = self._old_log
        self.conn.close()
        self.tmp.cleanup()

    def _assign(self, body: str, compact: bool = False, kind: str = "task.assign") -> dict:
        sent = send_message(
            self.conn, from_session="pi:orch", to_target=self.SID, kind=kind, subject="Job", body=body,
            project=PROJ, compact=compact, root=self.root,
        )
        return dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (sent["id"],)).fetchone())

    def _calls(self) -> list[dict]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def _reply_to(self, msg_id: str) -> sqlite3.Row:
        return self.conn.execute("SELECT * FROM messages WHERE reply_to = ?", (msg_id,)).fetchone()

    def test_task_then_compact_reuses_session(self) -> None:
        first = self._assign("/etc/passwd please list files", compact=True)
        started = handle_message(self.conn, self.cfg, first, started=False)
        self.assertTrue(started)
        second = self._assign("again")
        handle_message(self.conn, self.cfg, second, started=started)

        calls = self._calls()
        self.assertEqual(len(calls), 3)
        uuid = self.SID.split(":", 1)[1]
        self.assertEqual(calls[0]["argv"][calls[0]["argv"].index("--session-id") + 1], uuid)
        self.assertIn("bypassPermissions", calls[0]["argv"])
        self.assertEqual(calls[0]["bridge"], "1")
        self.assertFalse(calls[0]["stdin"].startswith("/"), "body must never become a slash command")
        self.assertIn("/etc/passwd please list files", calls[0]["stdin"])
        self.assertEqual(calls[1]["stdin"].strip(), "/compact")
        self.assertIn("--resume", calls[1]["argv"])
        self.assertIn("--resume", calls[2]["argv"])
        self.assertNotIn("/compact", [c["stdin"].strip() for c in calls[2:]])

        reply = self._reply_to(first["id"])
        self.assertEqual(reply["kind"], "task.result")
        self.assertEqual(reply["body"], "fake result")

    def test_query_gets_reply_kind(self) -> None:
        msg = self._assign("what?", kind="query")
        handle_message(self.conn, self.cfg, msg, started=False)
        self.assertEqual(self._reply_to(msg["id"])["kind"], "reply")

    def test_is_error_and_crash_become_blocker(self) -> None:
        for body in ("FAIL now", "CRASH now"):
            with self.subTest(body=body):
                msg = self._assign(body, compact=True)
                handle_message(self.conn, self.cfg, msg, started=False)
                self.assertEqual(self._reply_to(msg["id"])["kind"], "blocker")
        self.assertNotIn("/compact", [c["stdin"].strip() for c in self._calls()])

    def test_oversize_result_goes_to_artifact(self) -> None:
        msg = self._assign("BIG output")
        handle_message(self.conn, self.cfg, msg, started=False)
        reply = self._reply_to(msg["id"])
        artifacts = json.loads(reply["artifacts_json"])
        self.assertEqual(len(artifacts), 1)
        self.assertEqual(len(Path(artifacts[0]).read_text(encoding="utf-8")), 20000)
        self.assertEqual(Path(artifacts[0]).stat().st_mode & 0o777, 0o600)

    def test_other_kinds_acked_without_running_claude(self) -> None:
        sent = send_message(self.conn, from_session="pi:orch", to_target=self.SID, kind="notice", subject="FYI", body="hi", project=PROJ, root=self.root)
        msg = dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (sent["id"],)).fetchone())
        started = handle_message(self.conn, self.cfg, msg, started=False)
        self.assertFalse(started)
        self.assertEqual(self._calls(), [])
        state = self.conn.execute("SELECT state FROM messages WHERE id = ?", (sent["id"],)).fetchone()[0]
        self.assertEqual(state, "acked")

    def test_query_reply_uses_reply_size_limit(self) -> None:
        msg = self._assign("MID output", kind="query")
        handle_message(self.conn, self.cfg, msg, started=False)
        reply = self._reply_to(msg["id"])
        self.assertEqual(reply["kind"], "reply")
        self.assertEqual(len(json.loads(reply["artifacts_json"])), 1)

    def test_crash_after_session_created_switches_to_resume(self) -> None:
        started = handle_message(self.conn, self.cfg, self._assign("CRASH now"), started=False)
        self.assertTrue(started)
        msg = self._assign("again")
        handle_message(self.conn, self.cfg, msg, started=started)
        self.assertIn("--resume", self._calls()[-1]["argv"])
        self.assertEqual(self._reply_to(msg["id"])["kind"], "task.result")

    def test_missing_session_on_resume_falls_back_to_session_id(self) -> None:
        started = handle_message(self.conn, self.cfg, self._assign("EARLYCRASH"), started=False)
        msg = self._assign("again")
        handle_message(self.conn, self.cfg, msg, started=started)
        flags = [("--resume" if "--resume" in c["argv"] else "--session-id") for c in self._calls()]
        self.assertEqual(flags, ["--session-id", "--resume", "--session-id"])
        self.assertEqual(self._reply_to(msg["id"])["kind"], "task.result")

    def test_keepalive_heartbeats_and_renews_claim_during_long_run(self) -> None:
        send_message(self.conn, from_session="pi:orch", to_target="queue:claude-headless/worker", kind="task.assign",
                     subject="Job", body="SLOW work", project=PROJ, root=self.root)
        claimed, _ = claim_queue_task(conn=self.conn, session_id=self.SID, project=PROJ)
        assert claimed is not None
        self.conn.execute("UPDATE sessions SET last_seen = 1 WHERE session_id = ?", (self.SID,))
        self.conn.execute("UPDATE messages SET claim_expires_at = 1 WHERE id = ?", (claimed["id"],))
        handle_message(self.conn, self.cfg, claimed, started=False)
        row = self.conn.execute("SELECT last_seen FROM sessions WHERE session_id = ?", (self.SID,)).fetchone()
        self.assertGreater(row[0], 1)
        exp = self.conn.execute("SELECT claim_expires_at FROM messages WHERE id = ?", (claimed["id"],)).fetchone()[0]
        self.assertGreater(exp, int(time.time()))
        self.assertEqual(self._reply_to(claimed["id"])["kind"], "task.result")

    def test_timeout_becomes_blocker(self) -> None:
        cfg = HeadlessConfig(**{**self.cfg.__dict__, "timeout": 0.5})
        msg = self._assign("SLOW work")
        handle_message(self.conn, cfg, msg, started=False)
        reply = self._reply_to(msg["id"])
        self.assertEqual(reply["kind"], "blocker")
        self.assertIn("timed out", reply["body"])

    def test_cancelled_task_does_not_stop_batch(self) -> None:
        first = self._assign("CANCELME")
        second = self._assign("next")
        run_once(self.conn, self.cfg, started=False, timeout=5)
        self.assertIsNone(self._reply_to(first["id"]))
        self.assertEqual(self._reply_to(second["id"])["kind"], "task.result")

    def test_interrupt_requeues_unprocessed_batch(self) -> None:
        first = self._assign("one")
        second = self._assign("two")
        with mock.patch("agent_bus.headless.handle_message", side_effect=SystemExit(0)):
            with self.assertRaises(SystemExit):
                run_once(self.conn, self.cfg, started=False, timeout=5)
        states = [self.conn.execute("SELECT state FROM messages WHERE id = ?", (m["id"],)).fetchone()[0] for m in (first, second)]
        self.assertEqual(states, ["queued", "queued"])

    def test_board_task_is_not_executed(self) -> None:
        msg = {**self._assign("rm -rf"), "visibility": "board"}
        handle_message(self.conn, self.cfg, msg, started=False)
        self.assertEqual(self._calls(), [])

    def test_no_self_spool_record_for_headless(self) -> None:
        handle_message(self.conn, self.cfg, self._assign("work", compact=True), started=False)
        records, _ = read_spool_since(self.SID, 0, self.root)
        self.assertFalse([r for r in records if r.get("post_action") == "compact"])

    def test_invalid_session_uuid_rejected(self) -> None:
        with self.assertRaises(ValueError):
            run_worker(session_uuid="--dangerous", cwd=".", project=PROJ, alias=None, role="worker",
                       claude_bin="claude", permission_mode="default", timeout=1, queues=False, extra_args=[], root=self.root)

    def test_run_once_processes_waiting_task(self) -> None:
        msg = self._assign("hello")
        started = run_once(self.conn, self.cfg, started=False, timeout=5)
        self.assertTrue(started)
        self.assertEqual(self._reply_to(msg["id"])["kind"], "task.result")


class ClaudeHookBridgeTests(unittest.TestCase):
    def _run(self, tmp: Path, bridge: bool, sid: str) -> None:
        shim_dir = tmp / "shim"
        shim_dir.mkdir(exist_ok=True)
        shim = shim_dir / "agent-bus"
        shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
        os.chmod(shim, 0o755)
        (tmp / "home").mkdir(exist_ok=True)
        env = {**os.environ, "AGENT_BUS_DIR": str(tmp / "bus"), "HOME": str(tmp / "home"), "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}"}
        env.pop("AGENT_BUS_BRIDGE", None)
        if bridge:
            env["AGENT_BUS_BRIDGE"] = "1"
        proc = subprocess.run(
            [sys.executable, str(CLAUDE_HOOK), "session_start"],
            input=json.dumps({"session_id": sid, "cwd": str(tmp)}),
            capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), {})

    def _registered(self, tmp: Path, sid: str) -> bool:
        db = tmp / "bus" / "bus.db"
        if not db.exists():
            return False
        conn = sqlite3.connect(str(db))
        try:
            return conn.execute("SELECT 1 FROM sessions WHERE session_id = ?", (sid,)).fetchone() is not None
        finally:
            conn.close()

    def test_bridge_env_skips_registration(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            self._run(tmp, bridge=False, sid="plain")
            self.assertTrue(self._registered(tmp, "claude:plain"), "control: hook registers without bridge")
            self._run(tmp, bridge=True, sid="bridged")
            self.assertFalse(self._registered(tmp, "claude:bridged"))


class AutoCompactTests(_BusCase):
    def _compact_records(self, sid: str) -> list[dict]:
        records, _ = read_spool_since(sid, 0, self.root)
        return [r for r in records if r.get("post_action") == "compact"]

    def _enable(self, sid: str) -> None:
        register_session(
            self.conn, session_id=sid, project=PROJ, cwd=str(self.root), role="worker",
            alias=sid.split(":", 1)[1], listen_mode="normal", pid=os.getpid(), now=self.now,
            auto_compact=True, root=self.root,
        )

    def test_auto_compact_result_without_task_flag_emits_record(self) -> None:
        self._enable("pi:w1")
        task = self._send("pi:w1", compact=False)
        reply_message(self.conn, from_session="pi:w1", parent_msg_id=task["id"], kind="task.result", body="done", now=self.now, root=self.root)
        recs = self._compact_records("pi:w1")
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["parent_id"], task["id"])

    def test_auto_compact_dedupes_repeat_replies(self) -> None:
        self._enable("pi:w1")
        task = self._send("pi:w1", compact=False)
        for _ in range(2):
            reply_message(self.conn, from_session="pi:w1", parent_msg_id=task["id"], kind="task.result", body="done", now=self.now, root=self.root)
        self.assertEqual(len(self._compact_records("pi:w1")), 1)

    def test_unsupported_harness_rejects_auto_compact(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._enable("agy:w3")
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")
        with self.assertRaises(FirewallError) as ctx:
            self._enable("claude:w4")
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")

    def test_listen_toggle_preserves_and_clears(self) -> None:
        from agent_bus.messaging import set_listen_mode
        self._enable("pi:w1")
        set_listen_mode(self.conn, session_id="pi:w1", listen_mode="normal", root=self.root)
        row = self.conn.execute("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").fetchone()
        self.assertEqual(int(row[0]), 1)
        set_listen_mode(self.conn, session_id="pi:w1", listen_mode="normal", auto_compact=False, root=self.root)
        row = self.conn.execute("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").fetchone()
        self.assertEqual(int(row[0]), 0)
        with self.assertRaises(FirewallError) as ctx:
            set_listen_mode(self.conn, session_id="agy:w3", listen_mode="normal", auto_compact=True, root=self.root)
        self.assertEqual(ctx.exception.code, "COMPACT_UNSUPPORTED")

    def test_reregister_without_flag_preserves(self) -> None:
        self._enable("pi:w1")
        register_session(
            self.conn, session_id="pi:w1", project=PROJ, cwd=str(self.root), role="worker",
            alias="w1", listen_mode="normal", pid=os.getpid(), now=self.now, root=self.root,
        )
        row = self.conn.execute("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").fetchone()
        self.assertEqual(int(row[0]), 1)


if __name__ == "__main__":
    unittest.main()
