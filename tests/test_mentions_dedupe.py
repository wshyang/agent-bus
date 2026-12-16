"""Tests for fix-board-mentions-and-dedupe: strict board-reply mentions (F5),
unique-prefix resolution, reply idempotency parity (F4a), keyless 60s dedupe (F4b)."""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError, stage_artifact  # noqa: E402
from agent_bus import filters  # noqa: E402
from agent_bus.ledger import init_swarm  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    _find_recent_duplicate_tx,
    claim_queue_task,
    fanout_tasks,
    post_board_message,
    register_session,
    reply_message,
    send_message,
)
from agent_bus.spool import spool_path  # noqa: E402

PROJ = "proj-t"
ORCH = "pi:orchestrator01"
WA = "claude:workera01"
WB = "agy:workerb01"
LONG = "pi:01a26105-8ea8-7055-ba24-61961f447dbd"
AMB1 = "pi:aaaaaaaa-1111-2222-3333-444444444444"
AMB2 = "pi:aaaaaaaa-9999-8888-7777-666666666666"
PW = "sentinel-passcode-012345"


class MentionsDedupeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid, alias in [
            (ORCH, "orch"), (WA, "worker-a"), (WB, "worker-b"),
            (LONG, "longy"), (AMB1, "amb1"), (AMB2, "amb2"),
        ]:
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                alias=alias, pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _set_status(self, sid: str, status: str) -> None:
        self.conn.execute("UPDATE sessions SET status = ? WHERE session_id = ?", (status, sid))

    def _count(self, subject: str | None = None) -> int:
        if subject is None:
            return self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        return self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE subject = ?", (subject,)
        ).fetchone()[0]

    def _board_post(self, **kw):
        kw.setdefault("from_session", ORCH)
        kw.setdefault("subject", "Brief")
        kw.setdefault("body", "hello team")
        kw.setdefault("project", PROJ)
        kw.setdefault("root", self.root)
        return post_board_message(self.conn, **kw)

    def _send_direct(self, **kw):
        kw.setdefault("from_session", ORCH)
        kw.setdefault("to_target", WA)
        kw.setdefault("kind", "query")
        kw.setdefault("subject", "Question")
        kw.setdefault("body", "please advise")
        kw.setdefault("project", PROJ)
        kw.setdefault("root", self.root)
        return send_message(self.conn, **kw)

    # --- F5 strictness (4.1) ---

    def test_board_reply_unknown_body_mention_fails_closed(self) -> None:
        post = self._board_post(body="@worker-a please look")
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                          body="ack @nonexistent-peer", root=self.root)
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        self.assertIn("@nonexistent-peer", str(ctx.exception))
        self.assertIn("--allow-unregistered-mentions", str(ctx.exception))
        self.assertEqual(self._count(), before)

    def test_board_reply_allow_unregistered_mentions_posts(self) -> None:
        post = self._board_post(body="@worker-a please look")
        rep = reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                            body="ack @nonexistent-peer", root=self.root,
                            allow_unregistered_mentions=True)
        self.assertEqual(rep["visibility"], "board")
        self.assertIn(ORCH, rep["notified"])  # tolerant parent author still woken

    def test_board_reply_to_offline_parent_author_still_posts(self) -> None:
        post = self._board_post(body="status?")
        self._set_status(ORCH, "offline")
        rep = reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                            body="done, no blockers", root=self.root)
        self.assertEqual(rep["visibility"], "board")
        self.assertNotIn(ORCH, rep["notified"])

    def test_explicit_mention_of_offline_parent_author_fails_strict(self) -> None:
        post = self._board_post(body="status?")
        self._set_status(ORCH, "offline")
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                          body=f"done @{ORCH}", root=self.root)
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        self.assertEqual(self._count(), before)

    # --- prefix resolution (4.2) ---

    def test_unique_prefix_mention_resolves_and_wakes(self) -> None:
        post = self._board_post(body="@pi:01a26105-8ea8 please review")
        self.assertIn(LONG, post["notified"])

    def test_ambiguous_prefix_mention_fails_even_under_tolerate(self) -> None:
        for kwargs in ({}, {"allow_unregistered_mentions": True}):
            with self.assertRaises(FirewallError) as ctx:
                self._board_post(body="@pi:aaaaaaaa ping", **kwargs)
            self.assertEqual(ctx.exception.code, "AMBIGUOUS_MENTION")
            self.assertIn(AMB1, str(ctx.exception))
            self.assertIn(AMB2, str(ctx.exception))
            self.assertIn("2 sessions", str(ctx.exception))

    def test_short_prefix_and_offline_only_prefix_unknown(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._board_post(body="@pi:01a261 ping")
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        self.assertIn("too short", str(ctx.exception))
        self._set_status(LONG, "offline")
        with self.assertRaises(FirewallError) as ctx:
            self._board_post(body="@pi:01a26105-8ea8 ping")
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")

    def test_alias_prefix_and_cross_project_prefix_do_not_resolve(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._board_post(body="hi @worker")
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        register_session(self.conn, session_id="pi:01a26105-8ea8-dead-beef-000000000000",
                         project="proj-other", cwd=str(self.root), alias="foreign",
                         pid=os.getpid(), root=self.root)
        self._set_status(LONG, "offline")  # only the foreign-project session matches now
        with self.assertRaises(FirewallError) as ctx:
            self._board_post(body="@pi:01a26105-8ea8 ping")
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")

    def test_backticked_prose_at_word_is_not_a_mention(self) -> None:
        post = self._board_post(body="see `@pytest.fixture` in setup")
        self.assertEqual(post["notified"], [])
        with self.assertRaises(FirewallError) as ctx:
            self._board_post(body="the @pytest.fixture is configured")
        self.assertEqual(ctx.exception.code, "UNKNOWN_ALIAS")
        self.assertIn("@pytest.fixture", str(ctx.exception))
        self.assertIn("backtick", str(ctx.exception))

    # --- reply idempotency (4.3) ---

    def test_reply_idempotency_direct_and_board(self) -> None:
        parent = self._send_direct()
        r1 = reply_message(self.conn, from_session=WA, parent_msg_id=parent["id"],
                           body="answer", root=self.root, idempotency_key="rep-1", now=1000)
        r2 = reply_message(self.conn, from_session=WA, parent_msg_id=parent["id"],
                           body="answer", root=self.root, idempotency_key="rep-1", now=1010)
        self.assertEqual(r1["id"], r2["id"])
        self.assertTrue(r2.get("idempotent_replay"))
        with self.assertRaises(FirewallError) as ctx:
            reply_message(self.conn, from_session=WA, parent_msg_id=parent["id"],
                          body="different answer", root=self.root, idempotency_key="rep-1", now=1020)
        self.assertEqual(ctx.exception.code, "IDEMPOTENCY_KEY_REUSED")

        post = self._board_post(body="@worker-a look")
        b1 = reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                           body="board answer", root=self.root, idempotency_key="brep-1", now=2000)
        b2 = reply_message(self.conn, from_session=WA, parent_msg_id=post["id"],
                           body="board answer", root=self.root, idempotency_key="brep-1", now=2010)
        self.assertEqual(b1["id"], b2["id"])
        self.assertTrue(b2.get("idempotent_replay"))

    def test_reply_retry_does_not_double_apply_ledger_or_compact(self) -> None:
        claim_leader(self.conn, session_id=ORCH, project=PROJ, now=5000, root=self.root)
        init_swarm(self.conn, project=PROJ, title="T", goal="G",
                   verifier_target="queue:any/reviewer", created_by=ORCH, now=5000)
        register_session(self.conn, session_id="pi:worker9", project=PROJ,
                         cwd=str(self.root), alias="worker9", pid=os.getpid(), root=self.root)
        batch = fanout_tasks(self.conn, from_session=ORCH, to_target="queue:any/worker",
                             subject="Slice", slices=["s1"], leader_epoch=1, now=5010, root=self.root)
        claimed, _ = claim_queue_task(conn=self.conn, session_id="pi:worker9", project=PROJ,
                                      queues=["queue:any/worker"], now=5020)
        self.assertIsNotNone(claimed)
        self.conn.execute("UPDATE messages SET compact_after = 1 WHERE id = ?", (claimed["id"],))
        art = stage_artifact("diff.patch", b"+ok\n", self.root)

        def task_row():
            return self.conn.execute(
                "SELECT state, review_msg_id FROM swarm_tasks WHERE id = ?", (batch["swarm_task_ids"][0],)
            ).fetchone()

        def compact_spools() -> int:
            p = spool_path("pi:worker9", self.root)
            return p.read_text(encoding="utf-8").count(":compact") if p.exists() else 0

        def do_reply(key):
            return reply_message(self.conn, from_session="pi:worker9", parent_msg_id=claimed["id"],
                                 kind="task.result", body="done", artifacts=[str(art)],
                                 root=self.root, idempotency_key=key, now=5030)

        first = do_reply("res-1")
        self.assertEqual(first["swarm_task"]["state"], "in_review")
        stable = (task_row()["state"], task_row()["review_msg_id"], compact_spools(), self._count())
        for key in ("res-1", None):  # keyed replay, then keyless-duplicate retry
            again = do_reply(key)
            self.assertEqual(again["id"], first["id"])
            self.assertTrue(again.get("idempotent_replay") or again.get("duplicate_of"))
            self.assertEqual((task_row()["state"], task_row()["review_msg_id"], compact_spools(), self._count()), stable)

    # --- keyless dedupe (4.4) ---

    def test_keyless_send_dedupe_window_and_boundary(self) -> None:
        r1 = self._send_direct(now=1000)
        r2 = self._send_direct(now=1030)
        self.assertEqual(r2.get("duplicate_of"), r1["id"])
        self.assertEqual(r2["duplicate_window_seconds"], 60)
        r3 = self._send_direct(now=1060)  # exactly 60s old still counts
        self.assertEqual(r3.get("duplicate_of"), r1["id"])
        r4 = self._send_direct(now=1061)
        self.assertNotIn("duplicate_of", r4)
        self.assertNotEqual(r4["id"], r1["id"])
        self.assertEqual(self._count("Question"), 2)

    def test_keyless_post_dedupe_and_mention_added_repost_goes_through(self) -> None:
        p1 = self._board_post(body="@worker-a start", now=1000)
        p2 = self._board_post(body="@worker-a start", now=1010)
        self.assertEqual(p2.get("duplicate_of"), p1["id"])
        p3 = self._board_post(body="@worker-a start", mentions=["@worker-b"], now=1020)
        self.assertNotIn("duplicate_of", p3)
        self.assertIn(WB, p3["notified"])

    def test_dedupe_tuple_counterexamples(self) -> None:
        self._send_direct(subject="AckQ", body="ack", now=1000)
        b = self._send_direct(subject="AckQ", body="ack", to_target=WB, now=1010)
        self.assertNotIn("duplicate_of", b)  # different recipient
        c = self._send_direct(subject="AckQ", body="ack!", now=1020)
        self.assertNotIn("duplicate_of", c)  # different body
        # same text replying to two different parents: both stored (reply_to differs)
        post1 = self._board_post(subject="P1", body="one", now=2000)
        post2 = self._board_post(subject="P2", body="two", now=2010)
        r1 = reply_message(self.conn, from_session=WA, parent_msg_id=post1["id"], body="ack", root=self.root, now=2020)
        r2 = reply_message(self.conn, from_session=WA, parent_msg_id=post2["id"], body="ack", root=self.root, now=2030)
        self.assertNotEqual(r1["id"], r2["id"])
        self.assertNotIn("duplicate_of", r2)

    def test_distinct_key_bypasses_and_cancelled_original_not_suppressed(self) -> None:
        r1 = self._send_direct(subject="K", now=1000)
        r2 = self._send_direct(subject="K", now=1010, idempotency_key="fresh-1")
        self.assertNotIn("duplicate_of", r2)
        self.conn.execute("UPDATE messages SET state = 'cancelled' WHERE id = ?", (r1["id"],))
        self.conn.execute("UPDATE messages SET state = 'cancelled' WHERE id = ?", (r2["id"],))
        r3 = self._send_direct(subject="K", now=1020)
        self.assertNotIn("duplicate_of", r3)

    def test_project_broadcast_and_queue_are_never_deduped(self) -> None:
        b1 = send_message(self.conn, from_session=ORCH, to_target=f"project:{PROJ}", kind="notice",
                          subject="BC", body="hello all", project=PROJ, root=self.root, now=1000)
        b2 = send_message(self.conn, from_session=ORCH, to_target=f"project:{PROJ}", kind="notice",
                          subject="BC", body="hello all", project=PROJ, root=self.root, now=1010)
        self.assertTrue(b1.get("broadcast") and b2.get("broadcast"))
        self.assertNotEqual(set(b1["message_ids"]), set(b2["message_ids"]))
        q1 = send_message(self.conn, from_session=ORCH, to_target="queue:pi/worker", kind="task.assign",
                          subject="Job", body="do it", project=PROJ, root=self.root, now=2000)
        q2 = send_message(self.conn, from_session=ORCH, to_target="queue:pi/worker", kind="task.assign",
                          subject="Job", body="do it", project=PROJ, root=self.root, now=2010)
        self.assertNotEqual(q1["id"], q2["id"])
        self.assertNotIn("duplicate_of", q2)

    def test_alias_vs_direct_retry_not_deduped(self) -> None:
        r1 = self._send_direct(to_target="@worker-a", subject="Same", now=1000)
        r2 = self._send_direct(to_target=WA, subject="Same", now=1010)
        self.assertNotIn("duplicate_of", r2)
        self.assertNotEqual(r1["id"], r2["id"])

    def test_blocked_sender_never_receives_duplicate(self) -> None:
        self._send_direct(subject="Guarded", now=1000)
        filters.block_add(self.conn, actor_session=WA, recipient_session=WA, pattern=ORCH)
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            self._send_direct(subject="Guarded", now=1010)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertEqual(self._count(), before)

    def test_passcode_exclusion_guard_is_pinned_and_unreachable_v12(self) -> None:
        # Schema v12 retired passcodes (table dropped), so passcode-bound pairs
        # cannot be created; keyless dedupe never consults a secret. The helper
        # guard stays explicit and test-pinned if passcodes return.
        tables = {r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertNotIn("passcodes", tables)
        r1 = self._send_direct(subject="Pin", now=1000, caller_verified=True)
        found = _find_recent_duplicate_tx(
            self.conn, from_session=ORCH, project=PROJ, kind="query", visibility="direct",
            to_target=WA, subject="Pin", body="please advise", reply_to=None, mentions=[],
            artifacts=[], ts=1010, sender_verified=1, passcode_pin_exists=True,
        )
        self.assertIsNone(found)
        found_live = _find_recent_duplicate_tx(
            self.conn, from_session=ORCH, project=PROJ, kind="query", visibility="direct",
            to_target=WA, subject="Pin", body="please advise", reply_to=None, mentions=[],
            artifacts=[], ts=1010, sender_verified=1, passcode_pin_exists=False,
        )
        self.assertIsNotNone(found_live)
        self.assertEqual(found_live["id"], r1["id"])

    def test_verified_flag_change_is_not_a_duplicate(self) -> None:
        r1 = self._send_direct(subject="Attest", now=1000, caller_verified=False)
        r2 = self._send_direct(subject="Attest", now=1010, caller_verified=True)
        self.assertNotIn("duplicate_of", r2)
        self.assertNotEqual(r1["id"], r2["id"])
        r3 = self._send_direct(subject="Attest", now=1020, caller_verified=True)
        self.assertEqual(r3.get("duplicate_of"), r2["id"])  # same attestation dedupes again
        r4 = self._send_direct(subject="Attest", now=1030)  # unattested (None) differs from 1
        self.assertNotIn("duplicate_of", r4)

    def test_attestation_equality_two_row_cases(self) -> None:
        # Same attestation state dedupes; differing sender_verified stores 2 rows.
        u1 = self._send_direct(subject="Att2", now=1000)
        u2 = self._send_direct(subject="Att2", now=1010)
        self.assertEqual(u2.get("duplicate_of"), u1["id"])
        a1 = self._send_direct(subject="Att2", now=1020, caller_verified=True)
        a2 = self._send_direct(subject="Att2", now=1030, caller_verified=True)
        self.assertEqual(a2.get("duplicate_of"), a1["id"])
        self.assertNotIn("duplicate_of", a1)
        u3 = self._send_direct(subject="Att2", now=1040)
        self.assertEqual(u3.get("duplicate_of"), u1["id"])
        self.assertEqual(self._count("Att2"), 2)

    def test_duplicate_to_offlined_recipient_returns_original_fresh_fails_offline(self) -> None:
        r1 = self._send_direct(subject="Later", now=1000)
        self._set_status(WA, "offline")
        r2 = self._send_direct(subject="Later", now=1010)
        self.assertEqual(r2.get("duplicate_of"), r1["id"])
        with self.assertRaises(FirewallError) as ctx:
            self._send_direct(subject="Later!", now=1020)
        self.assertEqual(ctx.exception.code, "RECIPIENT_OFFLINE")

    def test_blocked_plus_offline_precedence_is_blocked(self) -> None:
        self._send_direct(subject="Prec", now=1000)
        filters.block_add(self.conn, actor_session=WA, recipient_session=WA, pattern=ORCH)
        self._set_status(WA, "offline")
        with self.assertRaises(FirewallError) as ctx:
            self._send_direct(subject="Prec!", now=1010)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")

    def test_concurrent_identical_keyless_sends_store_one_row(self) -> None:
        barrier = threading.Barrier(2)
        results: list[dict] = []
        errors: list[BaseException] = []

        def worker() -> None:
            conn = open_db(self.root)
            try:
                barrier.wait(timeout=10)
                results.append(send_message(
                    conn, from_session=ORCH, to_target=WA, kind="query", subject="Race",
                    body="same payload", project=PROJ, root=self.root, now=3000,
                ))
            except BaseException as exc:  # noqa: BLE001 - surfaced via assertion below
                errors.append(exc)
            finally:
                conn.close()

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for th in threads:
            th.start()
        for th in threads:
            th.join(timeout=30)
        self.assertEqual(errors, [])
        self.assertEqual(self._count("Race"), 1)
        self.assertEqual(len({r["id"] for r in results}), 1)
        self.assertEqual(sum(1 for r in results if r.get("duplicate_of")), 1)

    def test_artifact_added_repost_goes_through_and_wakes(self) -> None:
        p1 = self._board_post(body="@worker-a start", now=1000)
        art = stage_artifact("diff.patch", b"+ok\n", self.root)
        p2 = self._board_post(body="@worker-a start", artifacts=[str(art)], now=1010)
        self.assertNotIn("duplicate_of", p2)
        self.assertNotEqual(p2["id"], p1["id"])
        self.assertIn(WA, p2["notified"])
        self.assertEqual(p2["artifacts"], [str(art)])

    def test_kind_and_subject_are_dedupe_tuple_counterexamples(self) -> None:
        k1 = self._send_direct(kind="query", subject="Same", now=1000)
        k2 = self._send_direct(kind="notice", subject="Same", now=1010)
        self.assertNotIn("duplicate_of", k2)
        self.assertNotEqual(k1["id"], k2["id"])
        s1 = self._send_direct(kind="query", subject="Subject-A", now=1020)
        s2 = self._send_direct(kind="query", subject="Subject-B", now=1030)
        self.assertNotIn("duplicate_of", s2)
        self.assertNotEqual(s1["id"], s2["id"])
        self.assertEqual(self._count("Same"), 2)
        self.assertEqual(self._count("Subject-A"), 1)
        self.assertEqual(self._count("Subject-B"), 1)

    def test_cli_duplicate_warning_on_send(self) -> None:
        out, err = io.StringIO(), io.StringIO()
        args = ["--bus-dir", str(self.root), "--session", ORCH, "--json", "send",
                "--to", WA, "--kind", "query", "--subject", "CliDup", "--body", "hello cli"]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(cli.main(args), 0)
            self.assertEqual(cli.main(args), 0)
        self.assertIn("DUPLICATE of", err.getvalue())


if __name__ == "__main__":
    unittest.main()
