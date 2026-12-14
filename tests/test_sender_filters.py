"""Tests for sender filters: per-session blocklists + PID-attested allow-lists (schema v8)."""

from __future__ import annotations

import contextlib
import io
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli, filters, trust  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.messaging import fanout_tasks, register_session, send_message  # noqa: E402
from agent_bus.spool import emit_spool_notifications  # noqa: E402
from agent_bus.paths import spool_path  # noqa: E402
from agent_bus.watch import build_status, format_status_text  # noqa: E402

PROJ = "proj-filters"
A, X, W, B, C = "claude:sender-a", "agy:recipient-x", "pi:worker-w", "pi:peer-b", "pi:intruder-c"
PW_X = "x-trust-passcode-0123"

ALIAS = {A: "sender-a", X: "recipient-x", W: "worker-w", B: "peer-b", C: "intruder-c"}
ROLE = {W: "worker"}


class _FilterCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid in (A, X, W, B, C):
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                alias=ALIAS[sid], role=ROLE.get(sid, "peer"),
                pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _send(self, frm: str = A, to: str = X, *, kind: str = "query", verified: bool | None = True,
              now: int | None = None, priority: str | None = None, subject: str = "s") -> dict:
        return send_message(
            self.conn, from_session=frm, to_target=to, kind=kind, subject=subject, body="hello",
            project=PROJ, priority=priority, caller_verified=verified, now=now, root=self.root,
        )

    def _count(self) -> int:
        return int(self.conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0])

    def _spool(self, sid: str) -> str:
        p = spool_path(sid, self.root)
        return p.read_text(encoding="utf-8") if p.exists() else ""

    def _block(self, pattern: str, *, recipient: str = X, reason: str | None = None) -> dict:
        return filters.block_add(
            self.conn, actor_session=recipient, recipient_session=recipient,
            pattern=pattern, reason=reason,
        )


class BlockTests(_FilterCase):
    def test_direct_block_is_synchronous_and_inserts_nothing(self) -> None:
        self._block(A, reason="noisy")
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            self._send(subject="BLOCKME-1")
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertIn("Blocked by", str(ctx.exception))
        self.assertIn("noisy", str(ctx.exception))
        self.assertEqual(self._count(), before)
        self.assertNotIn("BLOCKME-1", self._spool(X))

    def test_blocked_audit_persisted(self) -> None:
        self._block(A)
        with self.assertRaises(FirewallError):
            self._send(now=1000)
        rows = self.conn.execute(
            "SELECT actor_session, details_json FROM audit_events WHERE event_type = 'message.blocked'"
        ).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], A)
        import json as _json
        details = _json.loads(rows[0][1])
        self.assertEqual(details["target"], X)
        self.assertEqual(details["mode"], "block")

    def test_urgent_still_blocked(self) -> None:
        self._block(A)
        with self.assertRaises(FirewallError) as ctx:
            self._send(kind="task.assign", priority="urgent")
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertEqual(self._count(), 0)

    def test_alias_target_blocked_by_session_pattern(self) -> None:
        self._block(A)
        with self.assertRaises(FirewallError) as ctx:
            self._send(to="@recipient-x")
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")

    def test_alias_and_role_patterns_match_sender(self) -> None:
        self._block("@sender-a")
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=A)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        filters.block_remove(self.conn, actor_session=X, recipient_session=X, pattern="@sender-a")
        self._block("role:worker")
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=W)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        # non-worker sender unaffected by the role rule
        self._send(frm=C)

    def test_human_sender_never_blocked(self) -> None:
        self._block(A)
        self._block("role:peer")
        res = send_message(
            self.conn, from_session="human:alice", to_target=X, kind="query",
            subject="s", body="hi", project=PROJ, root=self.root,
        )
        self.assertEqual(res["priority"], "normal")

    def test_block_remove_reallows(self) -> None:
        self._block(A)
        res = filters.block_remove(self.conn, actor_session=X, recipient_session=X, pattern=A)
        self.assertTrue(res["removed"])
        self._send(frm=A)


class RepeatEscalationTests(_FilterCase):
    def test_third_attempt_escalates_and_status_warns(self) -> None:
        self._block(A, reason="spam")
        for ts in (1000, 1010):
            with self.assertRaises(FirewallError) as ctx:
                self._send(now=ts)
            self.assertNotIn("REPEATED_BLOCKED_SEND", str(ctx.exception))
        with self.assertRaises(FirewallError) as ctx:
            self._send(now=1020)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertIn("REPEATED_BLOCKED_SEND", str(ctx.exception))

        st = build_status(self.conn, project=PROJ, now=1030)
        self.assertEqual(len(st["blocked_senders"]), 1)
        entry = st["blocked_senders"][0]
        self.assertEqual(entry["sender"], A)
        self.assertEqual(entry["target"], X)
        self.assertEqual(entry["count"], 3)
        text = format_status_text(st)
        self.assertIn("BLOCKED_SENDER:", text)
        self.assertIn(A, text)

    def test_repeat_counter_resets_after_window(self) -> None:
        self._block(A)
        for ts in (1000, 1010, 1020):
            with self.assertRaises(FirewallError):
                self._send(now=ts)
        with self.assertRaises(FirewallError) as ctx:
            self._send(now=2000)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertNotIn("REPEATED_BLOCKED_SEND", str(ctx.exception))


class AllowlistTests(_FilterCase):
    def test_reject_unverified_spoof_even_when_pattern_matches(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@worker-w"], mode="reject",
        )
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=W, verified=False)
        self.assertEqual(ctx.exception.code, "RECIPIENT_ALLOWLISTED")
        self.assertEqual(self._count(), 0)
        # verified listed sender passes
        self._send(frm=W, verified=True)

    def test_reject_verified_but_unlisted(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@worker-w"], mode="reject",
        )
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=A, verified=True)
        self.assertEqual(ctx.exception.code, "RECIPIENT_ALLOWLISTED")

    def test_mute_stores_low_priority_without_wake(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@worker-w"], mode="mute",
        )
        res = self._send(frm=A, kind="task.assign", subject="MUTE-ME-1")
        self.assertEqual(res["priority"], "low")
        self.assertTrue(res["muted_by_allowlist"])
        row = dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (res["id"],)).fetchone())
        self.assertEqual(row["priority"], "low")
        self.assertNotIn("MUTE-ME-1", self._spool(X))
        self.assertEqual(res.get("notified"), [])

    def test_block_overrides_allowlist_allow(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=[A], mode="reject",
        )
        self._block(A)
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=A, verified=True)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")

    def test_allowlist_off_reopens(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@worker-w"], mode="reject",
        )
        filters.allowlist_off(self.conn, actor_session=X, recipient_session=X)
        self._send(frm=A)
        listing = filters.allowlist_list(self.conn, actor_session=X, recipient_session=X)
        self.assertEqual(listing["mode"], "open")
        self.assertEqual(listing["allow"], [])

    def test_invalid_patterns_rejected(self) -> None:
        for bad in ("no-colon-here", "role:", "@", "claude:bad id"):
            with self.assertRaises(FirewallError) as ctx:
                filters.block_add(self.conn, actor_session=X, recipient_session=X, pattern=bad)
            self.assertEqual(ctx.exception.code, "INVALID_FILTER_PATTERN", bad)


class MultiRecipientTests(_FilterCase):
    def test_project_broadcast_skips_blocked_peer_silently(self) -> None:
        self._block(A)
        res = self._send(to=f"project:{PROJ}", kind="notice", subject="BCAST-1")
        self.assertTrue(res["broadcast"])
        rows = self.conn.execute("SELECT resolved_to FROM messages").fetchall()
        resolved = {r[0] for r in rows}
        self.assertNotIn(X, resolved)
        self.assertIn(B, resolved)
        self.assertNotIn("BCAST-1", self._spool(X))

    def test_board_mention_skips_blocked_recipient(self) -> None:
        self._block(A)
        res = send_message(
            self.conn, from_session=A, to_target=f"board:{PROJ}", kind="query",
            subject="s", body="hi @recipient-x @peer-b", project=PROJ,
            caller_verified=True, root=self.root,
        )
        self.assertIn(B, res["mentioned_sessions"])
        self.assertNotIn(X, res["mentioned_sessions"])
        rows = self.conn.execute("SELECT session_id FROM board_mentions").fetchall()
        self.assertNotIn(X, {r[0] for r in rows})

    def test_board_mention_attested_allowlisted_sender_wakes_recipient(self) -> None:
        # Regression: board INSERT must persist sender_verified, else the spool
        # re-check silently drops wakes for attested allowlisted senders.
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@sender-a"], mode="reject",
        )
        res = send_message(
            self.conn, from_session=A, to_target=f"board:{PROJ}", kind="query",
            subject="ALLOW-WAKE-1", body="hi @recipient-x", project=PROJ,
            caller_verified=True, root=self.root,
        )
        self.assertIn(X, res["mentioned_sessions"])
        row = dict(self.conn.execute(
            "SELECT sender_verified FROM messages WHERE id = ?", (res["id"],)
        ).fetchone())
        self.assertEqual(row["sender_verified"], 1)
        bm = self.conn.execute(
            "SELECT COUNT(*) FROM board_mentions WHERE message_id = ? AND session_id = ?",
            (res["id"], X),
        ).fetchone()[0]
        self.assertEqual(bm, 1)
        self.assertIn(X, res["notified"])
        self.assertIn("ALLOW-WAKE-1", self._spool(X))

    def test_project_broadcast_stores_sender_verified(self) -> None:
        res = self._send(to=f"project:{PROJ}", kind="notice", subject="BCAST-SV-1")
        self.assertTrue(res["broadcast"])
        rows = self.conn.execute("SELECT sender_verified FROM messages").fetchall()
        self.assertTrue(rows)
        self.assertTrue(all(r[0] == 1 for r in rows))

    def test_queue_wake_skips_blocked_worker(self) -> None:
        self._block(A, recipient=W)
        res = self._send(to="queue:any/worker", kind="task.assign", subject="Q-1")
        self.assertNotIn(W, res.get("notified") or [])
        self.assertNotIn("Q-1", self._spool(W))


class AuthorityTests(_FilterCase):
    def test_peer_cannot_edit_another_sessions_filters(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            filters.block_add(self.conn, actor_session=W, recipient_session=X, pattern=A)
        self.assertEqual(ctx.exception.code, "CALLER_UNVERIFIED")
        with self.assertRaises(FirewallError) as ctx:
            filters.allowlist_set(
                self.conn, actor_session=W, recipient_session=X, patterns=[A],
            )
        self.assertEqual(ctx.exception.code, "CALLER_UNVERIFIED")

    def test_human_for_override_works(self) -> None:
        with mock.patch.dict(os.environ):
            for key in trust.HUMAN_ONLY_ENV_KEYS:
                os.environ.pop(key, None)
            res = filters.block_add(
                self.conn, actor_session="human:alice", recipient_session=X, pattern=A, reason="ops",
            )
            self.assertEqual(res["pattern"], A)
            with self.assertRaises(FirewallError):
                self._send(frm=A)

    def test_human_blocked_when_agent_env_present(self) -> None:
        with mock.patch.dict(os.environ, {"AGENT_BUS_SESSION_ID": A}):
            with self.assertRaises(FirewallError) as ctx:
                filters.block_add(
                    self.conn, actor_session="human:alice", recipient_session=X, pattern=A,
                )
            self.assertEqual(ctx.exception.code, "HUMAN_ONLY")


class CliTests(_FilterCase):
    def _cli(self, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env or {}):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    def test_cli_block_then_send_exit_2(self) -> None:
        code, _, _ = self._cli("--session", X, "block", "add", A, "--reason", "cli spam")
        self.assertEqual(code, 0)
        code, out, _ = self._cli("--session", X, "block", "list")
        self.assertEqual(code, 0)
        self.assertIn(A, out)
        self.assertIn("cli spam", out)
        self.assertEqual(self._count(), 0)
        code, _, err = self._cli("--session", A, "send", "--to", X, "--kind", "query",
                                  "--subject", "s", "--body", "b", "--project", PROJ)
        self.assertEqual(code, 2)
        self.assertIn("RECIPIENT_BLOCKED", err)
        self.assertEqual(self._count(), 0)

    def test_fanout_direct_blocked_by_recipient(self) -> None:
        self._block(A)
        before = self._count()
        with self.assertRaises(FirewallError) as ctx:
            fanout_tasks(self.conn, from_session=A, to_target=X, subject="s", slices=["a"], project=PROJ, root=self.root)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")
        self.assertEqual(self._count(), before)

    def test_spool_direct_wake_skips_blocked_sender(self) -> None:
        res = self._send()
        self._block(A)
        row = dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (res["id"],)).fetchone())
        notified = emit_spool_notifications(self.conn, row, "direct", {}, self.root)
        self.assertEqual(notified, [])

    def test_cli_trust_list_requires_caller(self) -> None:
        code, _, err = self._cli("--session", "pi:ghost-404", "trust", "list")
        self.assertEqual(code, 2)
        self.assertIn("CALLER_UNVERIFIED", err)
        code, _, _ = self._cli("--session", X, "trust", "list")
        self.assertEqual(code, 0)

    def test_cli_allowlist_mute_stderr_notice(self) -> None:
        code, _, _ = self._cli("--session", X, "allowlist", "set", "@worker-w", "--mode", "mute")
        self.assertEqual(code, 0)
        code, _, err = self._cli("--session", A, "send", "--to", X, "--kind", "query",
                                  "--subject", "s", "--body", "b", "--project", PROJ)
        self.assertEqual(code, 0)
        self.assertIn("mute mode", err)
        row = self.conn.execute("SELECT priority FROM messages").fetchone()
        self.assertEqual(row[0], "low")

    def test_trust_deny_block_synergy(self) -> None:
        code, _, _ = self._cli(
            "--session", X, "trust", "deny", "--from", A, "--block",
        )
        self.assertEqual(code, 0)
        rows = filters.block_list(self.conn, actor_session=X, recipient_session=X)
        self.assertEqual([r["pattern"] for r in rows], [A])
        with self.assertRaises(FirewallError) as ctx:
            self._send(frm=A)
        self.assertEqual(ctx.exception.code, "RECIPIENT_BLOCKED")

    def test_cli_post_attested_allowlisted_wakes_recipient(self) -> None:
        filters.allowlist_set(
            self.conn, actor_session=X, recipient_session=X, patterns=["@sender-a"], mode="reject",
        )
        code, _, err = self._cli(
            "--session", A, "post", "--subject", "CLI-WAKE-1",
            "--body", "hi @recipient-x", "--project", PROJ,
        )
        self.assertEqual(code, 0, err)
        self.assertIn("CLI-WAKE-1", self._spool(X))

    def test_cli_human_for_override(self) -> None:
        with mock.patch.dict(os.environ):
            for key in trust.HUMAN_ONLY_ENV_KEYS:
                os.environ.pop(key, None)
            code, _, _ = self._cli("--session", "human:alice", "block", "add", A, "--for", X)
        self.assertEqual(code, 0)
        rows = filters.block_list(self.conn, actor_session=X, recipient_session=X)
        self.assertEqual([r["pattern"] for r in rows], [A])


class SchemaMigrationTests(unittest.TestCase):
    def test_fresh_db_is_v9_with_filter_schema(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            conn = open_db(Path(tmp) / "bus")
            ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
            cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            has_table = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_filters'"
            ).fetchone() is not None
            conn.close()
        self.assertEqual(SCHEMA_VERSION, 14)
        self.assertEqual(ver, 14)
        self.assertIn("filter_mode", cols)
        self.assertTrue(has_table)

    def test_v7_db_gains_filter_schema(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "bus"
            conn = open_db(root)
            conn.execute("ALTER TABLE sessions DROP COLUMN filter_mode")
            conn.execute("DROP TABLE session_filters")
            conn.execute("PRAGMA user_version = 7")
            conn.close()
            conn = open_db(root)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
            has_table = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_filters'"
            ).fetchone() is not None
            conn.close()
        self.assertIn("filter_mode", cols)
        self.assertTrue(has_table)
        self.assertEqual(ver, SCHEMA_VERSION)


if __name__ == "__main__":
    unittest.main()
