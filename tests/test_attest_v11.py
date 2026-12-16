"""Tests for schema-v11 structured attestation: adapter-minted single-use tokens,
send-time sender snapshots, incarnation-bound grants, stale-confirmation refusal."""

from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli, trust  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.messaging import deregister_session, register_session, send_message  # noqa: E402

PROJ = "proj-attest"
A, X = "claude:sender-a", "agy:recipient-x"
BODY = "hello"


class _AttestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid in (A, X):
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                alias=sid.split(":")[1], pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _mint_send(self, body: str = BODY, frm: str = A, to: str = X, kind: str = "query", **kw) -> str:
        digest = trust.attest_op_digest_send(frm, to, kind, body)
        return trust.attest_mint(self.conn, session_id=frm, op_digest=digest, minter_pid=os.getpid(), **kw)

    def _send(self, token: str | None = None, body: str = BODY, **kw) -> dict:
        # Unique subject per send: wave2 keyless dedupe collapses identical sends.
        subject = kw.pop("subject", f"s-{uuid.uuid4().hex[:12]}")
        return send_message(
            self.conn, from_session=A, to_target=X, kind="query", subject=subject, body=body,
            project=PROJ, caller_verified=True, attest_token=token,
            root=self.root, **kw,
        )

    def _row(self, msg_id: str) -> dict:
        return dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())

    def _grant_via_token(self, decision: str = "trust", confirm: str | None = None) -> dict:
        digest = trust.attest_op_digest_trust(X, A, decision)
        token = trust.attest_mint(self.conn, session_id=X, op_digest=digest, minter_pid=os.getpid())
        return trust.trust_set(
            self.conn, recipient=X, sender=A, decision=None if decision == "revoke" else decision,
            caller_verified=True, attest_token=token, confirm_message_id=confirm,
        )


class MintTests(_AttestCase):
    def test_mint_refuses_foreign_minter_pid(self) -> None:
        digest = trust.attest_op_digest_send(A, X, "query", BODY)
        with self.assertRaises(FirewallError):
            trust.attest_mint(self.conn, session_id=A, op_digest=digest, minter_pid=os.getpid() + 999_999)

    def test_mint_refuses_descendant_minter(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            digest = trust.attest_op_digest_send(A, X, "query", BODY)
            with self.assertRaises(FirewallError):
                trust.attest_mint(self.conn, session_id=A, op_digest=digest, minter_pid=child.pid)
        finally:
            child.terminate(); child.wait(timeout=5)

    def test_cli_mint_prints_token_for_direct_child(self) -> None:
        # In-process CLI: ppid of the (in-process) cli.main call is this test process,
        # which is also the registered owner pid -> mint succeeds like the pi adapter path.
        import sys as _sys
        old_stdin = _sys.stdin
        _sys.stdin = io.StringIO(BODY)
        out = io.StringIO()
        # In-process cli.main: mint requires ppid == registered pid, i.e. the
        # parent of this test process (the real adapter spawns a child CLI).
        register_session(
            self.conn, session_id=A, project=PROJ, cwd=str(self.root),
            alias="sender-a", pid=os.getppid(), root=self.root,
        )
        old_env = os.environ.get("AGENT_BUS_DIR")
        os.environ["AGENT_BUS_DIR"] = str(self.root)
        try:
            with contextlib.redirect_stdout(out):
                rc = cli.main([
                    "--session", A, "attest", "mint", "--op", "send", "--to", X,
                    "--kind", "query", "--body-file", "-",
                ])
        finally:
            _sys.stdin = old_stdin
            if old_env is None:
                os.environ.pop("AGENT_BUS_DIR", None)
            else:
                os.environ["AGENT_BUS_DIR"] = old_env
        self.assertEqual(rc, 0)
        token = out.getvalue().strip()
        self.assertTrue(token)
        res = self._send(token=token)
        self.assertTrue(res.get("attest_ok"))
        self.assertEqual(self._row(res["id"])["token_ok"], 1)


class SendAttestationTests(_AttestCase):
    def test_token_send_structured_with_snapshot(self) -> None:
        res = self._send(token=self._mint_send())
        self.assertTrue(res.get("attest_ok"))
        row = self._row(res["id"])
        self.assertEqual(row["token_ok"], 1)
        self.assertEqual(row["evidence_class"], "structured")
        self.assertEqual(row["sender_pid"], os.getpid())
        self.assertEqual(row["sender_project"], PROJ)
        self.assertTrue(row["sender_pid_start"])
        self.assertTrue(row["sender_role"])

    def test_token_single_use(self) -> None:
        token = self._mint_send()
        self._send(token=token)
        res2 = self._send(token=token)
        self.assertFalse(res2.get("attest_ok"))
        row = self._row(res2["id"])
        self.assertEqual(row["token_ok"], 0)
        self.assertEqual(row["evidence_class"], "attested")

    def test_token_bound_to_exact_body(self) -> None:
        token = self._mint_send(body=BODY)
        res = self._send(token=token, body="tampered")
        self.assertFalse(res.get("attest_ok"))
        self.assertEqual(self._row(res["id"])["evidence_class"], "attested")

    def test_expired_token_rejected(self) -> None:
        import time
        now = int(time.time())
        token = self._mint_send(now=now - 60)  # minted 60s ago, TTL 10s -> expired
        res = self._send(token=token, now=now)
        self.assertFalse(res.get("attest_ok"))


class GrantBindingTests(_AttestCase):
    def test_token_grant_renders_trusted(self) -> None:
        self._grant_via_token()
        plain = self._send()
        # Tuple match is the separator now (passcodes retired): a plain
        # PID-attested send to a granting recipient renders trusted.
        self.assertEqual(trust.trust_state(self.conn, self._row(plain["id"]))["state"], "trusted")
        attested = self._send(token=self._mint_send())
        self.assertEqual(trust.trust_state(self.conn, self._row(attested["id"]))["state"], "trusted")
    def test_revoke_via_token(self) -> None:
        self._grant_via_token()
        attested = self._send(token=self._mint_send())
        self.assertEqual(trust.trust_state(self.conn, self._row(attested["id"]))["state"], "trusted")
        self._grant_via_token(decision="revoke")
        attested2 = self._send(token=self._mint_send())
        self.assertNotEqual(trust.trust_state(self.conn, self._row(attested2["id"]))["state"], "trusted")

    def test_stale_confirmation_refused_after_reregister(self) -> None:
        first = self._send(token=self._mint_send())
        self._grant_via_token(confirm=first["id"])
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            deregister_session(self.conn, session_id=A, root=self.root)
            register_session(
                self.conn, session_id=A, project=PROJ, cwd=str(self.root),
                alias="sender-a", pid=child.pid, root=self.root,
            )
            with self.assertRaises(FirewallError):
                self._grant_via_token(confirm=first["id"])
        finally:
            child.terminate(); child.wait(timeout=5)

    def test_project_trust_needs_matching_tuple(self) -> None:
        self.conn.execute("INSERT INTO project_trust(project, granted_by, granted_at) VALUES (?, 'human:local', 0)", (PROJ,))  # rendering-only; human gate covered elsewhere
        plain = self._send()
        self.assertEqual(trust.trust_state(self.conn, self._row(plain["id"]))["state"], "project")
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            deregister_session(self.conn, session_id=A, root=self.root)
            register_session(
                self.conn, session_id=A, project=PROJ, cwd=str(self.root),
                alias="sender-a", pid=child.pid, root=self.root,
            )
            st = trust.trust_state(self.conn, self._row(plain["id"]))
            self.assertEqual(st["state"], "attested")
            self.assertTrue(st.get("incarnation_changed"))
        finally:
            child.terminate(); child.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
