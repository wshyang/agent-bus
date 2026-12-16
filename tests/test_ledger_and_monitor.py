"""Tests for Swarm Ledger, Verifier Gate, full-swarm Master failover, and 5 Stall Detectors."""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import stage_artifact  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.ledger import (  # noqa: E402
    add_task,
    close_swarm,
    get_swarm_status,
    init_swarm,
    update_task,
    verify_task,
)
from agent_bus import cli  # noqa: E402
from agent_bus.identity import validate_model  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    fanout_tasks,
    fetch_inbox,
    pause_quota,
    post_board_message,
    register_session,
    reply_message,
    send_message,
)
from agent_bus.monitor import analyze_stalls, emit_stall_nudges  # noqa: E402


class LedgerAndMonitorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        register_session(
            self.conn,
            session_id="pi:orch",
            project="proj-m",
            cwd=str(self.root),
            alias="orch",
            role="orchestrator",
            mode="orchestrator",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w1",
            project="proj-m",
            cwd=str(self.root),
            alias="w1",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="agy:w2",
            project="proj-m",
            cwd=str(self.root),
            alias="w2",
            role="worker",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="opencode:rev",
            project="proj-m",
            cwd=str(self.root),
            alias="rev",
            role="reviewer",
            mode="subagent-host",
            listen_mode="normal",
            pid=os.getpid(),
            now=self.now,
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_swarm_lifecycle_verifier_gate_and_coordinator_failover(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            register_session(
                self.conn,
                session_id="pi:lead1",
                project="proj-m",
                cwd=str(self.root),
                role="orchestrator",
                mode="orchestrator",
                pid=child.pid,
                now=self.now,
                root=self.root,
            )
            claim_leader(self.conn, session_id="pi:lead1", project="proj-m", now=self.now, root=self.root)
            sw = init_swarm(
                self.conn,
                project="proj-m",
                title="Auth Refactor",
                goal="Extract verifier",
                verifier_target="queue:any/reviewer",
                created_by="pi:lead1",
                now=self.now,
            )
            self.assertEqual(sw["leader_epoch"], 1)

            batch = fanout_tasks(
                self.conn,
                from_session="pi:lead1",
                to_target="queue:any/worker",
                subject="Refactor",
                slices=["auth"],
                leader_epoch=1,
                now=self.now,
                root=self.root,
            )
            task_id = batch["swarm_task_ids"][0]
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["pending"], 1)

            # Claim -> working
            claimed, _ = claim_queue_task(conn=self.conn, session_id="claude:w1", project="proj-m", now=self.now)
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["working"], 1)

            # Reply task.result -> in_review + review task enqueued for Verifier
            art = stage_artifact("diff.patch", b"+ok\n", self.root)
            rep = reply_message(
                self.conn,
                from_session="claude:w1",
                parent_msg_id=claimed["id"],
                kind="task.result",
                body="Implemented auth refactor",
                artifacts=[str(art)],
                now=self.now,
                root=self.root,
            )
            self.assertEqual(rep["swarm_task"]["state"], "in_review")
            rev_task, _ = claim_queue_task(conn=self.conn, session_id="opencode:rev", project="proj-m", now=self.now)
            self.assertIsNotNone(rev_task)

            # Master failover mid-swarm transfers swarm_runs.leader_epoch & reports swarm_summary
            child.terminate()
            child.wait(timeout=5)
            tk = claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now + 1, root=self.root)
            self.assertEqual(tk["epoch"], 2)
            self.assertEqual(tk["swarm_summary"]["leader_epoch"], 2)
            self.assertEqual(tk["swarm_summary"]["summary"]["in_review"], 1)

            # Verifier requeues -> back to working + wake owner
            verify_task(
                self.conn,
                task_id=task_id,
                approve=False,
                reason="missing edge test",
                actor_session="opencode:rev",
                now=self.now + 2,
                root=self.root,
            )
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["working"], 1)
            w1_inbox, _ = fetch_inbox(self.conn, session_id="claude:w1", now=self.now + 2)
            self.assertTrue(any("missing edge test" in m["body"] for m in w1_inbox))

            # Second submission + Verifier approve -> done
            update_task(self.conn, task_id=task_id, state="in_review", now=self.now + 3)
            verify_task(
                self.conn,
                task_id=task_id,
                approve=True,
                actor_session="opencode:rev",
                now=self.now + 4,
            )
            self.assertEqual(get_swarm_status(self.conn, project="proj-m")["summary"]["done"], 1)
            close_swarm(self.conn, project="proj-m", actor_session="pi:orch", now=self.now + 5)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)

    def test_five_stall_detectors_and_cooldown_nudges(self) -> None:
        # No master initially -> ORPHANED_ESCALATION once escalation exists
        send_message(
            self.conn,
            from_session="claude:w1",
            to_target="pi:orch",
            kind="decision.needed",
            subject="Need schema choice",
            body="A or B?",
            project="proj-m",
            now=self.now,
            root=self.root,
        )
        # Deliver message to claude:w1 and let ack_threshold pass -> UNACKED_DELIVERY
        send_message(
            self.conn,
            from_session="pi:orch",
            to_target="claude:w1",
            kind="query",
            subject="Status ping",
            body="Are you alive?",
            project="proj-m",
            now=self.now,
            root=self.root,
        )
        fetch_inbox(self.conn, session_id="claude:w1", now=self.now)

        # Unstaffed queue: send to queue:claude/worker while claude:w1 is paused_quota
        pause_quota(self.conn, session_id="claude:w1", reason="429", now=self.now)
        send_message(
            self.conn,
            from_session="pi:orch",
            to_target="queue:claude/worker",
            kind="task.assign",
            subject="Claude-only job",
            body="Needs claude",
            project="proj-m",
            now=self.now,
            root=self.root,
        )

        # Swarm with WAIT_CYCLE + ALL_IDLE_OPEN_WORK
        init_swarm(self.conn, project="proj-m", title="Cycle Test", created_by="pi:orch", now=self.now)
        t1 = add_task(self.conn, project="proj-m", title="Slice 1", owner_ref="@w1", actor_session="pi:orch", now=self.now)
        t2 = add_task(self.conn, project="proj-m", title="Slice 2", owner_ref="@w2", actor_session="pi:orch", now=self.now)
        update_task(self.conn, task_id=t1["id"], state="waiting_on_peer", waited_on_ref="@w2", now=self.now)
        update_task(self.conn, task_id=t2["id"], state="waiting_on_peer", waited_on_ref="@w1", now=self.now)

        # Check at now + 200 (still fresh sessions via heartbeat=now+190) -> all 5 detectors fire!
        self.conn.execute("UPDATE sessions SET last_seen = ?, status = 'idle' WHERE project = 'proj-m' AND status != 'paused_quota'", (self.now + 190,))
        findings = analyze_stalls(
            self.conn,
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            now=self.now + 200,
        )
        codes = {f["code"] for f in findings}
        self.assertEqual(
            codes,
            {"WAIT_CYCLE", "ALL_IDLE_OPEN_WORK", "UNACKED_DELIVERY", "UNSTAFFED_QUEUE", "ORPHANED_ESCALATION"},
        )

        # Claim master so WAIT_CYCLE/UNSTAFFED_QUEUE have unstick_target = pi:orch, then test cooldown deduplication
        claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now + 200, root=self.root)
        n1 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 205,
            root=self.root,
        )
        self.assertGreaterEqual(len(n1["nudged"]), 3)
        n2 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 250,
            root=self.root,
        )
        self.assertEqual(n2["nudged"], [])
        self.assertEqual(len(n2["suppressed"]), len(n1["nudged"]))

        # After cooldown expires, nudges fire again
        self.conn.execute("UPDATE sessions SET last_seen = ? WHERE project = 'proj-m'", (self.now + 900,))
        n3 = emit_stall_nudges(
            self.conn,
            actor_session="pi:orch",
            project="proj-m",
            idle_threshold=100,
            ack_threshold=100,
            queue_threshold=100,
            cooldown=600,
            now=self.now + 905,
            root=self.root,
        )
        self.assertGreaterEqual(len(n3["nudged"]), 1)



class SwarmObservabilityTests(unittest.TestCase):
    """STOPPED_UNACKED_TASK, SWARM_LEDGER_DRIFT, subagent monitor scope (swarm-observability-and-hygiene)."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        for sid, alias, role in (
            ("pi:orch", "orch", "orchestrator"),
            ("claude:w1", "w1", "worker"),
            ("agy:w2", "w2", "worker"),
        ):
            register_session(
                self.conn, session_id=sid, project="proj-m", cwd=str(self.root),
                alias=alias, role=role, mode="peer", listen_mode="normal",
                pid=os.getpid(), now=self.now, root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _analyze(self, offset: int = 1000) -> list[dict]:
        # Keep live sessions (and leader liveness) fresh at analyze time;
        # explicitly stopped/offline fixtures keep their own last_seen.
        self.conn.execute(
            "UPDATE sessions SET last_seen = ? WHERE status NOT IN ('offline','stopped')",
            (self.now + offset - 10,),
        )
        self.conn.commit()
        return analyze_stalls(
            self.conn, project="proj-m", idle_threshold=100, ack_threshold=100,
            queue_threshold=100, now=self.now + offset,
        )

    def _stopped(self, findings: list[dict]) -> list[dict]:
        return [f for f in findings if f["code"] == "STOPPED_UNACKED_TASK"]

    def _aged_assign(self, to_sid: str, *, state: str = "delivered", age: int = 200, kind: str = "task.assign", at: int | None = None) -> str:
        self._aged_n = getattr(self, "_aged_n", 0) + 1  # unique per send: keyless 60s dedupe must not collapse fixtures
        sent = send_message(
            self.conn, from_session="pi:orch", to_target=to_sid, kind=kind,
            subject=f"Work-{self._aged_n}", body=f"Body-{self._aged_n}", project="proj-m", now=self.now, root=self.root,
        )
        mid = sent["id"]
        base = self.now if at is None else at
        self.conn.execute(
            "UPDATE messages SET state = ?, kind = ?, delivered_at = ?, created_at = ? WHERE id = ?",
            (state, kind, (base - age if state == "delivered" else None), base - age if state == "queued" else base, mid),
        )
        self.conn.commit()
        return mid

    def _set_status(self, sid: str, status: str, last_seen: int | None = None) -> None:
        if last_seen is None:
            self.conn.execute("UPDATE sessions SET status = ? WHERE session_id = ?", (status, sid))
        else:
            self.conn.execute(
                "UPDATE sessions SET status = ?, last_seen = ? WHERE session_id = ?", (status, last_seen, sid)
            )
        self.conn.commit()

    def test_stopped_unacked_fires_with_leader_unstick(self) -> None:
        mid = self._aged_assign("claude:w1")
        self._set_status("claude:w1", "stopped")
        claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now + 990, root=self.root)
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["unstick_target"], "pi:orch")
        self.assertEqual(got[0]["evidence"]["message_id"], mid)
        self.assertEqual(got[0]["evidence"]["assigner"], "pi:orch")
        self.assertIn("1 of 1 held unacked assigns", got[0]["summary"])

    def test_recent_offline_fires_old_offline_silent(self) -> None:
        self._aged_assign("claude:w1")
        self._set_status("claude:w1", "offline", last_seen=self.now + 1000 - 3600)
        self.assertEqual(len(self._stopped(self._analyze())), 1)
        self._set_status("claude:w1", "offline", last_seen=self.now - 100000)
        self.assertEqual(self._stopped(self._analyze()), [])

    def test_queued_died_before_fetch_fires(self) -> None:
        self._aged_assign("claude:w1", state="queued")
        self._set_status("claude:w1", "stopped")
        self.assertEqual(len(self._stopped(self._analyze())), 1)

    def test_handoff_kind_fires(self) -> None:
        self._aged_assign("claude:w1", kind="handoff")
        self._set_status("claude:w1", "stopped")
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 1)
        self.assertIn("handoff", got[0]["summary"])

    def test_no_leader_fallback_to_live_assigner(self) -> None:
        self._aged_assign("claude:w1")
        self._set_status("claude:w1", "stopped")
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["unstick_target"], "pi:orch")
        self._set_status("pi:orch", "stopped")
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 1)
        self.assertIsNone(got[0]["unstick_target"])

    def test_cap_five_with_total_oldest_first(self) -> None:
        ids = [self._aged_assign("claude:w1", age=1000 - i * 10) for i in range(7)]
        # age=i biggest wait for i=0 (created earliest); waiting_since ascending = ids order
        self._set_status("claude:w1", "stopped")
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 5)
        self.assertEqual({f["evidence"]["message_id"] for f in got}, set(ids[:5]))
        self.assertTrue(all("of 7 held unacked assigns" in f["summary"] for f in got))

    def test_prerun_assign_silent_with_active_run(self) -> None:
        init_swarm(self.conn, project="proj-m", title="Sprint", created_by="pi:orch", now=self.now + 500)
        self._aged_assign("claude:w1", age=800)  # created now-800, pre-run
        self._aged_assign("claude:w1", at=self.now + 600, age=200)  # created now+600, in-run
        self._set_status("claude:w1", "stopped")
        got = self._stopped(self._analyze())
        self.assertEqual(len(got), 1)

    def test_fresh_claimed_orphaned_low_silent(self) -> None:
        mid = self._aged_assign("claude:w1", age=10)
        self._set_status("claude:w1", "stopped")
        self.assertEqual(self._stopped(self._analyze(offset=50)), [])
        self.conn.execute("UPDATE messages SET delivered_at = ? WHERE id = ?", (self.now - 200, mid))
        self.assertEqual(len(self._stopped(self._analyze())), 1)
        self.conn.execute("UPDATE messages SET priority = 'low' WHERE id = ?", (mid,))
        self.assertEqual(self._stopped(self._analyze()), [])
        self.conn.execute("UPDATE messages SET priority = 'normal', state = 'claimed' WHERE id = ?", (mid,))
        self.assertEqual(self._stopped(self._analyze()), [])
        self.conn.execute("UPDATE messages SET state = 'orphaned' WHERE id = ?", (mid,))
        self.assertEqual(self._stopped(self._analyze()), [])
        self.conn.commit()

    def test_acked_stopped_assign_silent(self) -> None:
        mid = self._aged_assign("claude:w1")
        self._set_status("claude:w1", "stopped")
        self.conn.execute("UPDATE messages SET state = 'acked' WHERE id = ?", (mid,))
        self.conn.commit()
        self.assertEqual(self._stopped(self._analyze()), [])

    def test_live_recipient_only_unacked_delivery(self) -> None:
        self._aged_assign("claude:w1")
        findings = self._analyze()
        codes = {f["code"] for f in findings}
        self.assertIn("UNACKED_DELIVERY", codes)
        self.assertNotIn("STOPPED_UNACKED_TASK", codes)

    def _drift(self, *, author: str, subject: str, body: str = "done", post_at: int | None = None, created_by: str = "pi:orch", task_state: str | None = None, close: bool = False) -> list[dict]:
        self.conn.execute("UPDATE swarm_runs SET status = 'closed' WHERE project = 'proj-m' AND status = 'active'")
        self.conn.commit()
        claim_leader(self.conn, session_id="pi:orch", project="proj-m", now=self.now, root=self.root)
        sw = init_swarm(self.conn, project="proj-m", title="Sprint", created_by=created_by, now=self.now)
        task = add_task(self.conn, project="proj-m", title="Slice", owner_ref="@w1", actor_session=created_by, now=self.now)
        if task_state:
            update_task(self.conn, task_id=task["id"], state=task_state, now=self.now)
        post_board_message(
            self.conn, from_session=author, subject=subject, body=body,
            project="proj-m", now=(self.now + 10 if post_at is None else post_at), root=self.root,
        )
        if close:
            close_swarm(self.conn, project="proj-m", actor_session="pi:orch", now=self.now + 20)
        got = [f for f in self._analyze(offset=100) if f["code"] == "SWARM_LEDGER_DRIFT"]
        if got:
            self.assertEqual(got[0]["evidence"]["run_id"], sw["id"])
        return got

    def test_drift_fires_on_worker_landed_subject(self) -> None:
        got = self._drift(author="claude:w1", subject="[#board] LANDED slice done")
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["evidence"]["pending_task_count"], 1)
        self.assertEqual(len(got[0]["evidence"]["board_message_ids"]), 1)

    def test_drift_silent_on_unverified_and_body_only(self) -> None:
        self.assertEqual(self._drift(author="claude:w1", subject="UNVERIFIED: slice 1"), [])
        self.assertEqual(self._drift(author="claude:w1", subject="Slice 1 update", body="LANDED it"), [])

    def test_drift_silent_on_roster_and_leader_posts(self) -> None:
        self.assertEqual(self._drift(author="pi:orch", subject="[#roster] LANDED means done"), [])
        self.assertEqual(
            self._drift(author="pi:orch", subject="LANDED slice", created_by="claude:w1"), []
        )

    def test_drift_silent_prerun_nonpending_closed(self) -> None:
        self.assertEqual(self._drift(author="claude:w1", subject="LANDED early", post_at=self.now - 50), [])
        self.assertEqual(self._drift(author="claude:w1", subject="LANDED slice", task_state="working"), [])
        self.assertEqual(self._drift(author="claude:w1", subject="LANDED slice", close=True), [])

    def test_subagent_busy_does_not_suppress_all_idle(self) -> None:
        register_session(
            self.conn, session_id="pi:sub1", project="proj-m", cwd=str(self.root),
            role="subagent", mode="peer", listen_mode="off", pid=os.getpid(),
            now=self.now, root=self.root,
        )
        self.conn.execute("UPDATE sessions SET last_seen = ? WHERE session_id = 'pi:sub1'", (self.now,))
        self.conn.execute("UPDATE sessions SET status = 'busy' WHERE session_id = 'pi:sub1'")
        self.conn.execute("UPDATE sessions SET status = 'idle', last_seen = ? WHERE session_id != 'pi:sub1'", (self.now,))
        self.conn.commit()
        init_swarm(self.conn, project="proj-m", title="Sprint", created_by="pi:orch", now=self.now)
        add_task(self.conn, project="proj-m", title="Slice", owner_ref="@w1", actor_session="pi:orch", now=self.now)
        codes = {f["code"] for f in self._analyze()}
        self.assertIn("ALL_IDLE_OPEN_WORK", codes)

    def test_subagent_unacked_does_not_fire(self) -> None:
        register_session(
            self.conn, session_id="claude:sub1", project="proj-m", cwd=str(self.root),
            role="subagent", mode="peer", listen_mode="off", pid=os.getpid(),
            now=self.now, root=self.root,
        )
        self._aged_assign("claude:sub1")
        findings = self._analyze()
        self.assertFalse(
            any(f["code"] == "UNACKED_DELIVERY" and f["evidence"].get("session_id") == "claude:sub1" for f in findings)
        )

    def test_validate_model_multislash_and_oversize(self) -> None:
        self.assertEqual(
            validate_model("openrouter/meta/muse-ember-1.1:free"), "openrouter/meta/muse-ember-1.1:free"
        )
        with self.assertRaises(ValueError):
            validate_model("x" * 129)
        with self.assertRaises(ValueError):
            validate_model("bad model!")

    def _cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    def test_monitor_model_diversity_live_scope_and_peers_pin(self) -> None:
        register_session(self.conn, session_id="pi:live1", project="proj-m", cwd=str(self.root), role="worker", model="gpt-5", pid=os.getpid(), now=self.now, root=self.root)
        register_session(self.conn, session_id="claude:live2", project="proj-m", cwd=str(self.root), role="worker", model="claude-sonnet-4-6", pid=os.getpid(), now=self.now, root=self.root)
        register_session(self.conn, session_id="agy:off1", project="proj-m", cwd=str(self.root), role="worker", model="gpt-5", pid=os.getpid(), now=self.now, root=self.root)
        register_session(self.conn, session_id="claude:stop1", project="proj-m", cwd=str(self.root), role="worker", model="claude-sonnet-4-6", pid=os.getpid(), now=self.now, root=self.root)
        register_session(self.conn, session_id="pi:subm", project="proj-m", cwd=str(self.root), role="subagent", model="gpt-5", pid=os.getpid(), now=self.now, root=self.root)
        self.conn.execute("UPDATE sessions SET status = 'offline' WHERE session_id = 'agy:off1'")
        self.conn.execute("UPDATE sessions SET status = 'stopped' WHERE session_id = 'claude:stop1'")
        self.conn.commit()
        code, out, _ = self._cli("monitor", "--project", "proj-m", "--json")
        self.assertEqual(code, 0)
        payload = json.loads(out)
        div = {(d["harness"], d["model"], d["count"]) for d in payload.get("model_diversity", [])}
        self.assertEqual(div, {("pi", "gpt-5", 1), ("claude", "claude-sonnet-4-6", 1)})
        code, out, _ = self._cli("monitor", "--project", "proj-m")
        self.assertEqual(code, 0)
        self.assertIn("models: ", out)
        code, out, _ = self._cli("peers", "--project", "proj-m")
        self.assertEqual(code, 0)
        self.assertIn("model=gpt-5", out)

    def test_monitor_diversity_absent_when_no_live_model(self) -> None:
        register_session(
            self.conn, session_id="pi:nomodel", project="proj-nomodel",
            cwd=str(self.root), role="worker", pid=os.getpid(), now=self.now, root=self.root,
        )
        code, out, _ = self._cli("monitor", "--project", "proj-nomodel", "--json")
        self.assertEqual(code, 0)
        self.assertNotIn("model_diversity", json.loads(out))
        code, out, _ = self._cli("monitor", "--project", "proj-nomodel")
        self.assertEqual(code, 0)
        self.assertNotIn("models:", out)

    def test_monitor_diversity_queried_after_analyze_reap(self) -> None:
        register_session(
            self.conn, session_id="pi:stale-model", project="proj-reap",
            cwd=str(self.root), role="worker", model="gpt-5",
            pid=os.getpid(), now=self.now, root=self.root,
        )
        self.conn.execute(
            "UPDATE sessions SET last_seen = ? WHERE session_id = 'pi:stale-model'",
            (self.now - 1000,),
        )
        self.conn.commit()
        code, out, _ = self._cli("monitor", "--project", "proj-reap", "--json")
        self.assertEqual(code, 0)
        self.assertNotIn("model_diversity", json.loads(out))
        row = self.conn.execute(
            "SELECT status FROM sessions WHERE session_id = 'pi:stale-model'"
        ).fetchone()
        self.assertEqual(row[0], "offline")


class CwdWarningsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.repo1 = base / "repo1"
        self.repo2 = base / "repo2"
        self.plain = base / "plain"
        for d in (self.repo1, self.repo2, self.plain):
            d.mkdir()
        subprocess.run(["git", "init", "-q", str(self.repo1)], check=True)
        subprocess.run(["git", "init", "-q", str(self.repo2)], check=True)
        self.root = base / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _reg(self, sid: str, cwd: str, project: str | None = "proj-cw") -> dict:
        return register_session(
            self.conn, session_id=sid, project=project, cwd=cwd, role="worker",
            pid=os.getpid(), now=self.now, root=self.root,
        )

    def test_healthy_cwd_no_warnings_key(self) -> None:
        out = self._reg("pi:a", str(self.repo1))
        self.assertNotIn("warnings", out)
        out2 = self._reg("pi:b", str(self.repo1))
        self.assertNotIn("warnings", out2)

    def test_no_git_root_explicit_project_warns(self) -> None:
        out = self._reg("pi:c", str(self.plain), project="proj-cw2")
        self.assertEqual(out["warnings"], [f"cwd_no_git_root:{self.plain.resolve()}"])

    def test_implicit_global_no_git_root_silent(self) -> None:
        out = self._reg("pi:d", str(self.plain), project=None)
        self.assertFalse(any(w.startswith("cwd_no_git_root") for w in out.get("warnings", [])))

    def test_unreadable_cwd_warns_and_registers(self) -> None:
        out = self._reg("pi:e", "/nonexistent/agent-bus-nope", project="proj-cw3")
        self.assertEqual(out["session_id"], "pi:e")
        self.assertTrue(any(w.startswith("cwd_unreadable:") for w in out.get("warnings", [])))

    def test_differs_from_peers_names_peer(self) -> None:
        self._reg("pi:a", str(self.repo1))
        out = self._reg("pi:f", str(self.repo2))
        warns = out.get("warnings", [])
        self.assertTrue(any(w.startswith("cwd_differs_from_peers:pi:a@") for w in warns), warns)

    def _seed_fake_peers(self, n: int) -> None:
        for i in range(n):
            self._reg(f"pi:p{i}", str(self.repo1))
        for i in range(n):
            self.conn.execute(
                "UPDATE sessions SET cwd = ?, last_seen = ? WHERE session_id = ?",
                (f"/fake/{i % 3}", self.now + i, f"pi:p{i}"),
            )
        self.conn.commit()

    def test_probe_count_bounded(self) -> None:
        self._seed_fake_peers(20)
        calls: list[str] = []

        def fake(cwd: str) -> Path:
            calls.append(cwd)
            return Path(cwd)

        with mock.patch("agent_bus.messaging.detect_repo_root", fake):
            self._reg("pi:new", str(self.repo2))
        self.assertLessEqual(len(calls), 6)  # 1 eff + ≤5 peer probes
        self.assertEqual(calls.count(str(self.repo2.resolve())), 1)

    def test_sleeping_git_respects_budget(self) -> None:
        self._seed_fake_peers(10)

        def slow(cwd: str) -> Path:
            time.sleep(0.4)
            return Path(cwd)

        start = time.monotonic()
        with mock.patch("agent_bus.messaging.detect_repo_root", slow):
            self._reg("pi:slow", str(self.repo2))
        self.assertLess(time.monotonic() - start, 3.0)


class AdapterModelReportingStaticTests(unittest.TestCase):
    def test_pi_adapter_live_model_with_guard(self) -> None:
        text = (REPO_ROOT / "adapters/pi/index.ts").read_text(encoding="utf-8")
        self.assertIn("ctx.model.provider", text)
        self.assertIn("SAFE_MODEL_RE", text)
        self.assertIn("chosenModel", text)

    def test_claude_hook_payload_and_env_with_guard(self) -> None:
        text = (REPO_ROOT / "adapters/claude/hooks/session-hook.py").read_text(encoding="utf-8")
        self.assertIn('payload.get("model")', text)
        self.assertIn("AGENT_BUS_MODEL", text)
        self.assertIn("_SAFE_MODEL_RE", text)


if __name__ == "__main__":
    unittest.main()
