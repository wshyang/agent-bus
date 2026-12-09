"""Tests for priority spool tiers, coalescing waiter, and agy/claude hook adapters."""

from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
AGY_HOOK = REPO_ROOT / "adapters" / "agy" / "hooks" / "bus-hook.py"
CLAUDE_HOOK = REPO_ROOT / "adapters" / "claude" / "hooks" / "session-hook.py"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import immediate_tx, open_db  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    fetch_inbox,
    register_session,
    send_message,
    set_listen_mode,
    wait_for_messages,
)
from agent_bus.spool import (  # noqa: E402
    SpoolWatcher,
    acquire_waiter_lock,
    append_spool,
    is_waiter_active,
    read_spool_since,
    release_waiter_lock,
)


class SpoolsWaitAndHooksTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_low_priority_never_spools_or_auto_injects(self) -> None:
        register_session(self.conn, session_id="pi:s1", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:s2", project="p1", cwd=str(self.root), listen_mode="normal", pid=os.getpid(), root=self.root)

        send_message(
            self.conn,
            from_session="pi:s1",
            to_target="agy:s2",
            kind="notice",  # explicit low priority stays pull-only
            priority="low",
            subject="FYI only",
            body="Background status",
            project="p1",
            root=self.root,
        )

        recs, _ = read_spool_since("agy:s2", 0, self.root)
        self.assertEqual(recs, [], "low-priority message must never enter push spool")

        default_inbox, _ = fetch_inbox(self.conn, session_id="agy:s2")
        self.assertEqual(default_inbox, [])

        all_inbox, _ = fetch_inbox(self.conn, session_id="agy:s2", include_low=True)
        self.assertEqual(len(all_inbox), 1)
        self.assertEqual(all_inbox[0]["priority"], "low")

    def test_direct_notice_defaults_normal_and_spools(self) -> None:
        register_session(self.conn, session_id="pi:s1", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:s2", project="p1", cwd=str(self.root), listen_mode="normal", pid=os.getpid(), root=self.root)

        sent = send_message(
            self.conn,
            from_session="pi:s1",
            to_target="agy:s2",
            kind="notice",  # direct notice defaults to normal now
            subject="FYI only",
            body="Background status",
            project="p1",
            root=self.root,
        )
        self.assertEqual(sent["priority"], "normal")
        recs, _ = read_spool_since("agy:s2", 0, self.root)
        self.assertEqual(len(recs), 1, "direct notice must enter push spool")

    def test_wait_coalesces_normal_burst_and_urgent_wakes_immediately(self) -> None:
        register_session(self.conn, session_id="pi:s1", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:s2", project="p1", cwd=str(self.root), listen_mode="normal", pid=os.getpid(), root=self.root)

        def _send_burst() -> None:
            time.sleep(0.15)
            c = open_db(self.root)
            try:
                send_message(c, from_session="pi:s1", to_target="agy:s2", kind="query", subject="Q1", body="First", project="p1", root=self.root)
                time.sleep(0.05)
                send_message(c, from_session="pi:s1", to_target="agy:s2", kind="query", subject="Q2", body="Second", project="p1", root=self.root)
            finally:
                c.close()

        t = threading.Thread(target=_send_burst)
        t.start()
        res = wait_for_messages(
            session_id="agy:s2",
            timeout=5.0,
            coalesce_ms=250,
            heartbeat_interval=0,
            root=self.root,
        )
        t.join(timeout=5)
        self.assertEqual(res["status"], "received")
        self.assertEqual(len(res["messages"]), 2)
        self.assertIn("coalesced-digest count=2", res["digest"])

        # Urgent breaks immediately even with a huge coalesce window.
        def _send_urgent() -> None:
            time.sleep(0.1)
            c = open_db(self.root)
            try:
                send_message(c, from_session="pi:s1", to_target="agy:s2", kind="blocker", subject="Stop", body="Blocked now", project="p1", root=self.root)
            finally:
                c.close()

        t2 = threading.Thread(target=_send_urgent)
        t2.start()
        start = time.monotonic()
        res_u = wait_for_messages(
            session_id="agy:s2",
            timeout=5.0,
            coalesce_ms=3000,
            heartbeat_interval=0,
            root=self.root,
        )
        elapsed = time.monotonic() - start
        t2.join(timeout=5)
        self.assertEqual(res_u["status"], "received")
        self.assertLess(elapsed, 1.5, "Urgent message must bypass normal coalesce window")

    def test_agy_and_claude_hooks_end_to_end(self) -> None:
        # Prepare a temporary PATH containing our executable shim so hooks resolve agent-bus.
        shim_dir = Path(self.tmp.name) / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
        os.chmod(shim, 0o755)

        env = dict(os.environ)
        env["AGENT_BUS_DIR"] = str(self.root)
        env["PATH"] = f"{shim_dir}:{env.get('PATH', '')}"
        # Point HOME to temp dir so hook falls back to PATH shim instead of ~/.local/bin.
        env["HOME"] = str(Path(self.tmp.name) / "fakehome")
        Path(env["HOME"]).mkdir()

        def _run_hook(script: Path, args: list[str], payload: dict[str, object]) -> dict[str, object]:
            proc = subprocess.run(
                [sys.executable, str(script), *args],
                input=json.dumps(payload),
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return json.loads(proc.stdout)

        # 1. agy SessionStart registers session (listen_mode=normal by default).
        out = _run_hook(AGY_HOOK, [], {"hookEventName": "SessionStart", "conversationId": "conv-1", "cwd": str(self.root)})
        self.assertEqual(out, {})

        register_session(self.conn, session_id="pi:sender", project="_global", cwd=str(self.root), pid=os.getpid(), root=self.root)
        send_message(self.conn, from_session="pi:sender", to_target="agy:conv-1", kind="query", subject="Hi", body="Hello agy", project="_global", root=self.root)

        # After opting out (listen_mode=off), PreInvocation stays completely silent (zero pollution).
        set_listen_mode(self.conn, session_id="agy:conv-1", listen_mode="off")
        out_silent = _run_hook(AGY_HOOK, [], {"hookEventName": "PreInvocation", "conversationId": "conv-1", "cwd": str(self.root)})
        self.assertEqual(out_silent, {})

        # Enable listening -> PreInvocation injects coalesced digest.
        set_listen_mode(self.conn, session_id="agy:conv-1", listen_mode="normal")
        out_inj = _run_hook(AGY_HOOK, [], {"hookEventName": "PreInvocation", "conversationId": "conv-1", "cwd": str(self.root)})
        self.assertIn("injectSteps", out_inj)
        self.assertIn("Hello agy", out_inj["injectSteps"][0]["systemMessage"]["systemMessage"])

        # Urgent message during turn -> Stop returns continue (unless continuationActive=True).
        send_message(self.conn, from_session="pi:sender", to_target="agy:conv-1", kind="blocker", subject="Urgent!", body="Hold fire", project="_global", root=self.root)
        out_stop_skip = _run_hook(AGY_HOOK, [], {"hookEventName": "Stop", "conversationId": "conv-1", "continuationActive": True, "cwd": str(self.root)})
        self.assertEqual(out_stop_skip, {})
        out_stop = _run_hook(AGY_HOOK, [], {"hookEventName": "Stop", "conversationId": "conv-1", "continuationActive": False, "cwd": str(self.root)})
        self.assertEqual(out_stop.get("decision"), "continue")
        self.assertIn("Hold fire", str(out_stop.get("reason", "")))

        # Mid-turn normal message -> Stop also wakes agy when continuationActive=False.
        send_message(self.conn, from_session="pi:sender", to_target="agy:conv-1", kind="query", subject="Midturn", body="Normal ping", project="_global", root=self.root)
        out_stop_norm = _run_hook(AGY_HOOK, [], {"hookEventName": "Stop", "conversationId": "conv-1", "continuationActive": False, "cwd": str(self.root)})
        self.assertEqual(out_stop_norm.get("decision"), "continue")
        self.assertIn("Normal ping", str(out_stop_norm.get("reason", "")))

        # 2. Claude hook SessionStart + Stop urgent check.
        out_cl = _run_hook(CLAUDE_HOOK, ["session_start"], {"session_id": "cl-99", "cwd": str(self.root)})
        self.assertEqual(out_cl, {})
        set_listen_mode(self.conn, session_id="claude:cl-99", listen_mode="normal")
        send_message(self.conn, from_session="pi:sender", to_target="claude:cl-99", kind="blocker", subject="Urgent claude", body="Check this", project="_global", root=self.root)
        out_cl_stop = _run_hook(CLAUDE_HOOK, ["stop"], {"session_id": "cl-99", "stop_hook_active": False, "cwd": str(self.root)})
        self.assertEqual(out_cl_stop.get("decision"), "block")
        self.assertIn("Check this", str(out_cl_stop.get("reason", "")))

    def test_post_commit_spool_rollback_and_kqueue_watcher(self) -> None:
        register_session(self.conn, session_id="agy:rb", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        # Rolled-back transaction must NOT emit phantom wake records to the spool.
        try:
            with immediate_tx(self.conn):
                append_spool("agy:rb", {"id": "phantom", "priority": "urgent"}, self.root, conn=self.conn)
                raise RuntimeError("boom")
        except RuntimeError:
            pass
        recs, _ = read_spool_since("agy:rb", 0, self.root)
        self.assertEqual(recs, [])

        watcher = SpoolWatcher("agy:rb", self.root)
        try:
            if hasattr(select, "kqueue") and hasattr(select, "KQ_FILTER_VNODE"):
                self.assertTrue(watcher.uses_kqueue)
        finally:
            watcher.close()

    def test_waiter_flock_exclusivity_and_instant_listen_off_wake(self) -> None:
        register_session(self.conn, session_id="pi:s1", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:w1", project="p1", cwd=str(self.root), listen_mode="normal", pid=os.getpid(), root=self.root)
        self.assertFalse(is_waiter_active("agy:w1", self.root))

        result_holder: dict[str, object] = {}

        def _run_wait() -> None:
            result_holder["res"] = wait_for_messages(
                session_id="agy:w1",
                timeout=10.0,
                coalesce_ms=200,
                heartbeat_interval=0,
                root=self.root,
            )

        t = threading.Thread(target=_run_wait)
        t.start()
        deadline = time.monotonic() + 2.0
        while not is_waiter_active("agy:w1", self.root) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(is_waiter_active("agy:w1", self.root))

        # Second concurrent waiter must immediately report already_waiting.
        dup = wait_for_messages(session_id="agy:w1", timeout=5.0, heartbeat_interval=0, root=self.root)
        self.assertEqual(dup["status"], "already_waiting")

        # Toggling listen_mode=off bumps spool mtime (zero bytes appended) and wakes kqueue immediately.
        spool_before, _ = read_spool_since("agy:w1", 0, self.root)
        t0 = time.monotonic()
        set_listen_mode(self.conn, session_id="agy:w1", listen_mode="off", root=self.root)
        t.join(timeout=3.0)
        elapsed = time.monotonic() - t0
        self.assertFalse(t.is_alive())
        self.assertEqual(result_holder["res"]["status"], "listen_off")  # type: ignore[index]
        self.assertLess(elapsed, 1.5)
        self.assertFalse(is_waiter_active("agy:w1", self.root))
        spool_after, _ = read_spool_since("agy:w1", 0, self.root)
        self.assertEqual(spool_before, spool_after)

    def test_wait_ignores_empty_drain_race_and_keeps_waiting(self) -> None:
        register_session(self.conn, session_id="pi:s1", project="p1", cwd=str(self.root), pid=os.getpid(), root=self.root)
        register_session(self.conn, session_id="agy:race", project="p1", cwd=str(self.root), listen_mode="normal", pid=os.getpid(), root=self.root)

        def _drive_race() -> None:
            time.sleep(0.1)
            c = open_db(self.root)
            try:
                # Message 1 starts wait's coalesce window, then PreInvocation steals it before coalesce ends.
                send_message(c, from_session="pi:s1", to_target="agy:race", kind="query", subject="Stolen", body="Drained by hook", project="p1", root=self.root)
                time.sleep(0.08)
                stolen, _ = fetch_inbox(c, session_id="agy:race", include_delivered=False, mark_delivered=True)
                self.assertEqual(len(stolen), 1)
                # After coalesce window passes, send Message 2 — waiter must still be alive to deliver it.
                time.sleep(0.35)
                send_message(c, from_session="pi:s1", to_target="agy:race", kind="query", subject="Real", body="Delivered by wait", project="p1", root=self.root)
            finally:
                c.close()

        t = threading.Thread(target=_drive_race)
        t.start()
        res = wait_for_messages(
            session_id="agy:race",
            timeout=5.0,
            coalesce_ms=250,
            heartbeat_interval=0,
            root=self.root,
        )
        t.join(timeout=5)
        self.assertEqual(res["status"], "received")
        self.assertEqual(len(res["messages"]), 1)
        self.assertEqual(res["messages"][0]["subject"], "Real")

    def test_agy_hook_waiter_coordination_and_auto_rearm_guard(self) -> None:
        shim_dir = Path(self.tmp.name) / "shim2"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
        os.chmod(shim, 0o755)

        base_env = dict(os.environ)
        base_env["AGENT_BUS_DIR"] = str(self.root)
        base_env["PATH"] = f"{shim_dir}:{base_env.get('PATH', '')}"
        base_env["HOME"] = str(Path(self.tmp.name) / "fakehome2")
        Path(base_env["HOME"]).mkdir()

        def _run_hook(payload: dict[str, object], extra_env: dict[str, str] | None = None) -> dict[str, object]:
            env = dict(base_env)
            if extra_env:
                env.update(extra_env)
            proc = subprocess.run(
                [sys.executable, str(AGY_HOOK)],
                input=json.dumps(payload),
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return json.loads(proc.stdout)

        # Env-var parity on SessionStart.
        _run_hook(
            {"hookEventName": "SessionStart", "conversationId": "conv-w", "cwd": str(self.root)},
            extra_env={
                "AGENT_BUS_LISTEN": "normal",
                "AGENT_BUS_ROLE": "worker",
                "AGENT_BUS_MODE": "subagent-host",
                "AGENT_BUS_ALIAS": "agy-w",
                "AGENT_BUS_MODEL": "gemini-3-pro",
            },
        )
        row = self.conn.execute("SELECT * FROM sessions WHERE session_id = 'agy:conv-w'").fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["role"], "worker")
        self.assertEqual(row["mode"], "subagent-host")
        self.assertEqual(row["alias"], "agy-w")
        self.assertEqual(row["model"], "gemini-3-pro")

        # Stop on clean NO_TOOL_CALL without waiter prompts to arm background waiter (--queues for subagent-host).
        out_rearm = _run_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "conv-w",
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_rearm.get("decision"), "continue")
        # Waiter is pinned to this conversation so a stale process-level env id cannot hijack it.
        self.assertIn(
            "agent-bus --session agy:conv-w wait --once --heartbeat --coalesce-ms 1500 --queues",
            str(out_rearm.get("reason", "")),
        )

        # USER_CANCELED or AGENT_BUS_AGY_AUTO_WAIT=0 must never trap the user.
        out_cancel = _run_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "conv-w",
                "continuationActive": False,
                "terminationReason": "USER_CANCELED",
                "cwd": str(self.root),
            }
        )
        self.assertEqual(out_cancel, {})
        out_disabled = _run_hook(
            {
                "hookEventName": "Stop",
                "conversationId": "conv-w",
                "continuationActive": False,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(self.root),
            },
            extra_env={"AGENT_BUS_AGY_AUTO_WAIT": "0"},
        )
        self.assertEqual(out_disabled, {})

        # When waiter flock IS held: Stop returns {}, PreInvocation leaves normal mail for waiter,
        # but still injects urgent mail immediately.
        register_session(self.conn, session_id="pi:sender2", project="_global", cwd=str(self.root), pid=os.getpid(), root=self.root)
        lock_fd = acquire_waiter_lock("agy:conv-w", self.root)
        self.assertIsNotNone(lock_fd)
        try:
            out_stop_armed = _run_hook(
                {
                    "hookEventName": "Stop",
                    "conversationId": "conv-w",
                    "continuationActive": False,
                    "terminationReason": "NO_TOOL_CALL",
                    "cwd": str(self.root),
                }
            )
            self.assertEqual(out_stop_armed, {})

            send_message(self.conn, from_session="pi:sender2", to_target="agy:conv-w", kind="query", subject="Normal while armed", body="Waiter should get this", project="_global", root=self.root)
            out_pre_norm = _run_hook(
                {"hookEventName": "PreInvocation", "conversationId": "conv-w", "invocationNum": 1, "cwd": str(self.root)}
            )
            self.assertEqual(out_pre_norm, {})

            send_message(self.conn, from_session="pi:sender2", to_target="agy:conv-w", kind="blocker", subject="Urgent while armed", body="Preempt immediately", project="_global", root=self.root)
            out_pre_urg = _run_hook(
                {"hookEventName": "PreInvocation", "conversationId": "conv-w", "invocationNum": 1, "cwd": str(self.root)}
            )
            self.assertIn("injectSteps", out_pre_urg)
            msg_text = out_pre_urg["injectSteps"][0]["systemMessage"]["systemMessage"]
            self.assertIn("Preempt immediately", msg_text)
            self.assertNotIn("Waiter should get this", msg_text)
        finally:
            release_waiter_lock(lock_fd)

        # Mid-turn PreInvocation (invocationNum > 1) without waiter also ignores normal mail.
        out_mid = _run_hook(
            {"hookEventName": "PreInvocation", "conversationId": "conv-w", "invocationNum": 2, "cwd": str(self.root)}
        )
        self.assertEqual(out_mid, {})

        # AGENT_BUS_BRIDGE=1 silences the hook completely.
        out_bridge = _run_hook(
            {"hookEventName": "PreInvocation", "conversationId": "conv-w", "invocationNum": 1, "cwd": str(self.root)},
            extra_env={"AGENT_BUS_BRIDGE": "1"},
        )
        self.assertEqual(out_bridge, {})


if __name__ == "__main__":
    unittest.main()
