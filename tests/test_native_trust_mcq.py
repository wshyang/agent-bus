"""native-trust-mcq-ui core: tool-named prompt note, inbox rendered field, selective --mark-ids."""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli, trust  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import format_coalesced_digest, format_untrusted_message  # noqa: E402
from agent_bus.messaging import ack_messages,  fetch_inbox, register_session, send_message  # noqa: E402

PROJ = "proj-mcq"
A, X, C = "claude:sender-a", "agy:recipient-x", "pi:intruder-c"
PW_A = "a-passcode-0123456789"
PW_X = "x-trust-passcode-0123"
NOTE_MARK = "native Ask-User / MCQ UI"


class _McqCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid in (A, X, C):
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                alias=sid.split(":")[1], pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _send(self, frm: str = A, passcode: str | None = None, subject: str = "s") -> dict:
        return send_message(
            self.conn, from_session=frm, to_target=X, kind="query", subject=subject,
            body="hello", project=PROJ, passcode=passcode, caller_verified=True,
            root=self.root,
        )

    def _grant(self, decision: str, sender: str = A) -> None:
        trust.trust_set(
            self.conn, recipient=X, sender=sender, decision=decision,
            trust_passcode=PW_X, caller_verified=True,
        )

    def _fetch(self, **kw):
        kw.setdefault("mark_delivered", False)
        return fetch_inbox(self.conn, session_id=X, project=PROJ, **kw)

    def _rendered(self, msg_id: str) -> tuple[dict, str]:
        msgs, senders = self._fetch()
        msg = next(m for m in msgs if m["id"] == msg_id)
        return msg, format_untrusted_message(msg, senders.get(msg["from_session"]))

    def _row_state(self, msg_id: str) -> str:
        return self.conn.execute(
            "SELECT state FROM messages WHERE id = ?", (msg_id,)
        ).fetchone()[0]

    def _mk(self, subject: str = "s", kind: str = "query", frm: str = A) -> str:
        return str(send_message(
            self.conn, from_session=frm, to_target=X, kind=kind, subject=subject,
            body="hello", project=PROJ, caller_verified=True, root=self.root,
        )["id"])


class PromptNoteTests(_McqCase):
    def test_unverified_state_carries_tool_named_note(self) -> None:
        # V11: snapshot-verified sender without a trust separator renders
        # "attested" (was "unverified" pre-v11); still promptable, note carried.
        mid = self._send(passcode=None)["id"]
        msg, rendered = self._rendered(mid)
        self.assertEqual(msg["trust"]["state"], "attested")
        self.assertIn("TRUST PROMPT:", rendered)
        self.assertIn(NOTE_MARK, rendered)
        self.assertIn("Never answer on the user's behalf", rendered)

    def test_first_contact_carries_note_trusted_does_not(self) -> None:
        fc = self._send(passcode=PW_A)["id"]
        msg, rendered = self._rendered(fc)
        self.assertEqual(msg["trust"]["state"], "first-contact")
        self.assertIn("TRUST PROMPT:", rendered)
        self._grant("trust")
        # Consume the first-contact message state, then a fresh trusted one.
        fetch_inbox(self.conn, session_id=X, project=PROJ)  # marks delivered
        tid = self._send(passcode=PW_A)["id"]
        msg2, rendered2 = self._rendered(tid)
        self.assertEqual(msg2["trust"]["state"], "trusted")
        self.assertNotIn("TRUST PROMPT:", rendered2)

    def test_declined_and_project_states_have_no_note(self) -> None:
        self._grant("deny")
        did = self._send(passcode=PW_A)["id"]
        msg, rendered = self._rendered(did)
        self.assertEqual(msg["trust"]["state"], "declined")
        self.assertNotIn("TRUST PROMPT:", rendered)

    def test_project_trust_has_no_note(self) -> None:
        with mock.patch.dict(os.environ, {k: "" for k in trust.HUMAN_ONLY_ENV_KEYS}):
            trust.trust_project_set(self.conn, actor_session="human:tester", project=PROJ)
        pid_ = self._send(passcode=None)["id"]
        msg, rendered = self._rendered(pid_)
        self.assertEqual(msg["trust"]["state"], "project")
        self.assertNotIn("TRUST PROMPT:", rendered)

    def test_mixed_digest_note_only_on_qualifying_messages(self) -> None:
        self._send(passcode=PW_A)  # first-contact from A
        self._grant("trust")
        self._send(passcode=PW_A)  # trusted from A
        self._send(frm=C, passcode=None)  # unverified from C
        msgs, senders = self._fetch()
        digest = format_coalesced_digest(msgs, senders)
        self.assertEqual(digest.count("TRUST PROMPT:"), 1)  # only the unverified one
        states = {m["id"]: m["trust"]["state"] for m in msgs}
        self.assertEqual(sorted(states.values()), ["attested", "trusted", "trusted"])  # states are computed at fetch time; unverified-from-C is attested under v11


class RenderedAndMarkTests(_McqCase):
    def test_cli_inbox_rendered_field_matches_digest_block(self) -> None:
        self._send(passcode=None)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(
                ["--bus-dir", str(self.root), "--session", X, "--json", "inbox", "--no-mark"]
            )
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["count"], 1)
        rendered = payload["messages"][0]["rendered"]
        self.assertIn(rendered, payload["digest"])
        self.assertEqual(payload["messages"][0]["trust"]["state"], "attested")  # v11 snapshot ceiling, promptable like unverified

    def test_mark_ids_transitions_only_listed(self) -> None:
        id1 = self._send(passcode=None, subject="s1")["id"]
        id2 = self._send(passcode=None, subject="s2")["id"]
        self._fetch(mark_message_ids={id1})
        self.assertEqual(self._row_state(id1), "delivered")
        self.assertEqual(self._row_state(id2), "queued")

    def test_no_mark_transitions_nothing(self) -> None:
        id1 = self._send(passcode=None)["id"]
        self._fetch()
        self.assertEqual(self._row_state(id1), "queued")

    def test_cli_mark_ids_end_to_end(self) -> None:
        id1 = self._send(passcode=None, subject="s1")["id"]
        id2 = self._send(passcode=None, subject="s2")["id"]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(
                ["--bus-dir", str(self.root), "--session", X, "--json", "inbox",
                 "--no-mark", "--mark-ids", id1]
            )
        self.assertEqual(code, 0)
        self.assertEqual(self._row_state(id1), "delivered")
        self.assertEqual(self._row_state(id2), "queued")



    def test_mark_ids_cross_session_isolation(self) -> None:
        mid = self._mk()
        fetch_inbox(self.conn, session_id=C, mark_message_ids=[mid], now=1000)
        row = self.conn.execute("SELECT state FROM messages WHERE id = ?", (mid,)).fetchone()
        self.assertEqual(row["state"], "queued")

    def test_cli_mark_ids_empty_string_marks_nothing(self) -> None:
        mid = self._mk()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(
                ["--bus-dir", str(self.root), "--session", X, "--json", "inbox",
                 "--no-mark", "--mark-ids", ""]
            )
        self.assertEqual(code, 0)
        self.assertEqual(self._row_state(mid), "queued")

    def test_mark_ids_direct_update_beyond_fetch_cap(self) -> None:
        ids = [self._mk(subject=f"bulk-{i}") for i in range(55)]
        fetch_inbox(self.conn, session_id=X, mark_message_ids=ids, mark_delivered=False, now=1000)
        delivered = self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE state = 'delivered'"
        ).fetchone()[0]
        self.assertEqual(int(delivered), 55)

    def test_auto_ack_scoped_to_mark_ids(self) -> None:
        n1 = self._mk(subject="notice-marked", kind="notice")
        n2 = self._mk(subject="notice-unmarked", kind="notice")
        q1 = self._mk(subject="query-unmarked", kind="query")
        fetch_inbox(
            self.conn, session_id=X, mark_message_ids=[n1], auto_ack_info=True,
            mark_delivered=False, now=1000,
        )
        states = {
            r["id"]: r["state"]
            for r in self.conn.execute("SELECT id, state FROM messages").fetchall()
        }
        self.assertEqual(states[n1], "acked")
        self.assertEqual(states[n2], "queued")
        self.assertEqual(states[q1], "queued")

    def test_mark_ids_never_regresses_acked_mention(self) -> None:
        # F1 regression: selective --mark-ids must not regress an already-acked
        # board_mentions row back to delivered.
        res = send_message(
            self.conn, from_session=A, to_target=f"board:{PROJ}", kind="query",
            subject="ACK-REGRESS-1", body="hi @recipient-x", project=PROJ,
            caller_verified=True, root=self.root,
        )
        mid = res["id"]
        acked = ack_messages(self.conn, session_id=X, message_ids=[mid], now=1000)
        self.assertGreaterEqual(int(acked), 1)
        before = self.conn.execute(
            "SELECT state FROM board_mentions WHERE message_id = ? AND session_id = ?",
            (mid, X),
        ).fetchone()[0]
        self.assertEqual(before, "acked")
        fetch_inbox(self.conn, session_id=X, mark_message_ids=[mid], mark_delivered=False, now=1001)
        after = self.conn.execute(
            "SELECT state FROM board_mentions WHERE message_id = ? AND session_id = ?",
            (mid, X),
        ).fetchone()[0]
        self.assertEqual(after, "acked")


if __name__ == "__main__":
    unittest.main()
