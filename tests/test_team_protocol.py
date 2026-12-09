"""Tests for cross-harness team protocol: request anchor and cross-vendor independent verification."""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.context_packs import CONTEXT_PACK_LIMIT_BYTES, create_context_pack  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.identity import model_vendor  # noqa: E402
from agent_bus.ledger import (  # noqa: E402
    get_swarm_status,
    init_swarm,
    update_swarm_title,
    update_task,
    verify_task,
)
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    ack_messages,
    fanout_tasks,
    handoff_task,
    register_session,
    reply_message,
)
from agent_bus.monitor import analyze_stalls  # noqa: E402

PROJ = "proj-team"
SESSIONS = (
    ("pi:orch", "orchestrator", "gpt-5.4"),
    ("claude:impl", "worker", "claude-sonnet-4-6"),
    ("agy:rev_claude", "reviewer", "bedrock.claude-opus-5-5"),
    ("pi:rev_gpt", "reviewer", "gpt-5.4"),
    ("agy:nomodel", "reviewer", None),
)


class ModelVendorTests(unittest.TestCase):
    def test_vendor_parsing(self) -> None:
        cases = {
            "claude-sonnet-4-6": "anthropic",
            "bedrock.claude-opus-5-5": "anthropic",
            "us.anthropic.claude-3-haiku": "anthropic",
            "opus": "anthropic",
            "openrouter/anthropic/claude-3": "anthropic",
            "GPT-5.4": "openai",
            "o3-mini": "openai",
            "gemini-3-pro": "google",
            "qwen2.5-coder": "alibaba",
        }
        for model, vendor in cases.items():
            self.assertEqual(model_vendor(model), vendor, model)
        for unknown in (None, "  ", "4o", "mylocal-7b"):
            self.assertIsNone(model_vendor(unknown), unknown)


class TeamProtocolTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        for sid, role, model in SESSIONS:
            self._register(sid, role, model)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _register(self, sid: str, role: str, model: str | None) -> None:
        register_session(
            self.conn, session_id=sid, project=PROJ, cwd=str(self.root), role=role,
            listen_mode="normal", model=model, pid=os.getpid(), now=self.now, root=self.root,
        )

    def _run(self, **kw: object) -> dict:
        return init_swarm(
            self.conn, project=PROJ, title="Team", created_by="pi:orch", now=self.now, root=self.root, **kw
        )

    def _deliver(self, fork_pack: str | None = None) -> tuple[str, dict]:
        batch = fanout_tasks(
            self.conn, from_session="pi:orch", to_target="queue:any/worker", subject="Build",
            slices=["core"], fork_ref=fork_pack, now=self.now, root=self.root,
        )
        claimed, _ = claim_queue_task(conn=self.conn, session_id="claude:impl", project=PROJ, now=self.now)
        assert claimed is not None
        reply_message(
            self.conn, from_session="claude:impl", parent_msg_id=claimed["id"], kind="task.result",
            body="Implemented core", now=self.now, root=self.root,
        )
        return batch["swarm_task_ids"][0], claimed

    def _claim(self, sid: str, offset: int = 1) -> dict | None:
        got, _ = claim_queue_task(conn=self.conn, session_id=sid, project=PROJ, now=self.now + offset)
        return got

    def _task(self, task_id: str) -> dict:
        status = get_swarm_status(self.conn, project=PROJ) or {}
        return next(t for t in status["tasks"] if t["id"] == task_id)

    def _review(self) -> sqlite3.Row:
        return self.conn.execute(
            "SELECT * FROM messages WHERE project = ? AND subject LIKE 'Verify %' ORDER BY created_at DESC, rowid DESC",
            (PROJ,),
        ).fetchone()

    def _verify(self, task_id: str, actor: str, approve: bool = True, offset: int = 2) -> dict:
        return verify_task(
            self.conn, task_id=task_id, approve=approve, reason="r", actor_session=actor,
            now=self.now + offset, root=self.root,
        )

    def test_schema_v3_columns(self) -> None:
        self.assertGreaterEqual(SCHEMA_VERSION, 3)
        run_cols = {r[1] for r in self.conn.execute("PRAGMA table_info(swarm_runs)")}
        task_cols = {r[1] for r in self.conn.execute("PRAGMA table_info(swarm_tasks)")}
        self.assertTrue({"request_pack_id", "independent_verify"} <= run_cols)
        self.assertIn("review_msg_id", task_cols)

    def test_implementer_vendor_snapshot_survives_reregister(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        self.assertEqual(self._task(task_id)["implementer_vendor"], "anthropic")
        self._register("claude:impl", "worker", "gpt-5.4")  # implementer switches vendor after submitting
        self.assertIsNone(self._claim("agy:rev_claude"))
        self.assertIsNotNone(self._claim("pi:rev_gpt"))  # judged against the snapshot, not the new model

    def test_non_owner_result_cannot_hijack_slice(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, claimed = self._deliver()
        before = self._task(task_id)
        reply_message(
            self.conn, from_session="pi:rev_gpt", parent_msg_id=claimed["id"], kind="task.result",
            body="I did it", now=self.now + 1, root=self.root,
        )
        after = self._task(task_id)
        self.assertEqual(after["owner_session_id"], "claude:impl")
        self.assertEqual(after["review_msg_id"], before["review_msg_id"])

    def test_independent_run_needs_queue_verifier(self) -> None:
        with self.assertRaises(ValueError):
            self._run(verifier_target="@orch", independent_verify=True)
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        for bad in ("", "  ", "@orch"):
            with self.assertRaises(ValueError):
                update_swarm_title(self.conn, project=PROJ, verifier_target=bad, actor_session="pi:orch")

    def test_independent_result_without_queue_verifier_blocks(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        self.conn.execute("UPDATE swarm_runs SET verifier_target = NULL")  # simulate a run with no verifier left
        batch = fanout_tasks(
            self.conn, from_session="pi:orch", to_target="queue:any/worker", subject="Build",
            slices=["core"], verifier_target="@orch", now=self.now, root=self.root,
        )
        claimed = self._claim("claude:impl", 0)
        reply_message(
            self.conn, from_session="claude:impl", parent_msg_id=claimed["id"], kind="task.result",
            body="done", now=self.now + 1, root=self.root,
        )
        self.assertEqual(self._task(batch["swarm_task_ids"][0])["state"], "blocked")

    def test_reviewer_ack_before_verify_still_allowed(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        review = self._claim("pi:rev_gpt")
        ack_messages(self.conn, session_id="pi:rev_gpt", message_ids=[review["id"]], now=self.now + 1)
        self._verify(task_id, "pi:rev_gpt")
        self.assertEqual(self._task(task_id)["state"], "done")

    def test_human_may_update_independent_slice(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        update_task(self.conn, task_id=task_id, state="done", actor_session="human:owner", now=self.now + 1)
        self.assertEqual(self._task(task_id)["state"], "done")

    def test_implementer_cannot_hand_off_own_review(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        with self.assertRaises(PermissionError):
            handoff_task(
                self.conn, session_id="claude:impl", message_id=self._task(task_id)["review_msg_id"],
                to_target="queue:any/reviewer", now=self.now + 1, root=self.root,
            )

    def test_empty_request_rejected(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._run(request_text="   ")
        self.assertEqual(cm.exception.code, "EMPTY_BODY")
        self.assertIsNone(get_swarm_status(self.conn, project=PROJ))

    def test_request_pack_rides_on_fanout_and_review(self) -> None:
        pack_id = self._run(request_text="Build a CSV exporter.", verifier_target="queue:any/reviewer")[
            "request_pack_id"
        ]
        self.assertTrue(pack_id)
        self._deliver()
        slice_body = self.conn.execute(
            "SELECT body FROM messages WHERE project = ? AND slice_index = 1", (PROJ,)
        ).fetchone()["body"]
        self.assertIn(f"REQUEST_PACK: {pack_id}", slice_body)
        self.assertIn(f"REQUEST_PACK: {pack_id}", self._review()["body"])

    def test_oversized_request_rejected_without_run(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._run(request_text="x" * (CONTEXT_PACK_LIMIT_BYTES + 1))
        self.assertEqual(cm.exception.code, "BODY_TOO_LARGE")
        self.assertIsNone(get_swarm_status(self.conn, project=PROJ))

    def test_independent_requires_verifier(self) -> None:
        with self.assertRaises(ValueError):
            self._run(independent_verify=True)
        self.assertIsNone(get_swarm_status(self.conn, project=PROJ))

    def test_claim_filters_by_vendor(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        self._deliver()
        self.assertIsNone(self._claim("agy:rev_claude"))
        self.assertIsNone(self._claim("agy:nomodel"))
        self.assertIsNotNone(self._claim("pi:rev_gpt"))

    def test_verify_bound_to_independent_claimer(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        with self.assertRaises(ValueError) as cm:
            self._verify(task_id, "pi:rev_gpt")
        self.assertIn("NOT_REVIEW_CLAIMER", str(cm.exception))

        self.assertIsNotNone(self._claim("pi:rev_gpt"))
        self._register("pi:rev_gpt", "reviewer", "claude-opus-4-6")  # switched vendor after claiming
        with self.assertRaises(ValueError) as cm:
            self._verify(task_id, "pi:rev_gpt")
        self.assertIn("NOT_INDEPENDENT", str(cm.exception))
        self.assertEqual(self._task(task_id)["state"], "in_review")

        self._register("pi:rev_gpt", "reviewer", "gpt-5.4")
        review_id = self._task(task_id)["review_msg_id"]
        self._verify(task_id, "pi:rev_gpt")
        self.assertEqual(self._task(task_id)["state"], "done")
        state = self.conn.execute("SELECT state FROM messages WHERE id = ?", (review_id,)).fetchone()[0]
        self.assertEqual(state, "acked")

    def test_human_may_verify(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        self._verify(task_id, "human:owner")
        self.assertEqual(self._task(task_id)["state"], "done")

    def test_update_cannot_skip_review(self) -> None:
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        task_id, _ = self._deliver()
        with self.assertRaises(ValueError):
            update_task(self.conn, task_id=task_id, state="done", actor_session="claude:impl", now=self.now + 1)
        with self.assertRaises(ValueError):
            update_task(self.conn, task_id=task_id, owner_ref="pi:rev_gpt", actor_session="claude:impl")
        self.assertEqual(self._task(task_id)["state"], "in_review")

    def test_rework_reply_reenters_review(self) -> None:
        self._run(verifier_target="queue:any/reviewer")
        task_id, _ = self._deliver()
        self.assertIsNotNone(self._claim("pi:rev_gpt"))
        first_review = self._task(task_id)["review_msg_id"]
        self._verify(task_id, "pi:rev_gpt", approve=False)
        self.assertEqual(self._task(task_id)["state"], "working")
        rework = self.conn.execute(
            "SELECT id FROM messages WHERE subject LIKE 'Rework requested%' AND resolved_to = 'claude:impl'"
        ).fetchone()
        reply_message(
            self.conn, from_session="claude:impl", parent_msg_id=rework["id"], kind="task.result",
            body="Fixed edge", now=self.now + 3, root=self.root,
        )
        t = self._task(task_id)
        self.assertEqual(t["state"], "in_review")
        self.assertNotEqual(t["review_msg_id"], first_review)

    def test_fresh_context_drops_implementer_pack_only(self) -> None:
        impl_pack = create_context_pack(
            self.conn, creator_session="claude:impl", name="impl-notes", summary="my notes",
            project=PROJ, now=self.now, root=self.root,
        )
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        self._deliver(fork_pack=impl_pack["id"])
        rev = self._review()
        self.assertIsNone(rev["context_pack_id"])
        self.assertNotIn("CONTEXT_PACK:", rev["body"])
        self.assertIn("CLAIM: Implemented core", rev["body"])

    def test_fresh_context_keeps_dispatcher_pack(self) -> None:
        spec_pack = create_context_pack(
            self.conn, creator_session="pi:orch", name="spec", summary="the spec",
            project=PROJ, now=self.now, root=self.root,
        )
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        self._deliver(fork_pack=spec_pack["id"])
        self.assertEqual(self._review()["context_pack_id"], spec_pack["id"])

    def test_monitor_flags_missing_independent_reviewer(self) -> None:
        self.conn.execute("DELETE FROM sessions WHERE session_id = 'pi:rev_gpt'")
        self._run(verifier_target="queue:any/reviewer", independent_verify=True)
        self._deliver()
        findings = analyze_stalls(self.conn, project=PROJ, queue_threshold=0, now=self.now + 5)
        self.assertTrue(
            any(f["code"] == "UNSTAFFED_QUEUE" and "queue:any/reviewer" in f["summary"] for f in findings)
        )

    def test_legacy_run_unchanged(self) -> None:
        self._run(verifier_target="queue:any/reviewer")
        task_id, _ = self._deliver()
        self.assertIsNotNone(self._claim("agy:rev_claude"))
        self._verify(task_id, "agy:rev_claude")
        self.assertEqual(self._task(task_id)["state"], "done")
        self.assertIn("SUMMARY: Implemented core", self._review()["body"])


if __name__ == "__main__":
    unittest.main()
