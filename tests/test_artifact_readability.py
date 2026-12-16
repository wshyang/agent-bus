"""Tests for artifact-readability-guard: read_outside_cwd capability + guard."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.context_packs import create_context_pack  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import (  # noqa: E402
    FirewallError,
    read_outside_cwd_of,
    stage_artifact,
)
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    fanout_tasks,
    handoff_task,
    post_board_message,
    register_session,
    reply_message,
    send_message,
)

PROJ = "proj-artguard"
NOW = 1_700_000_000
AGY = "agy:worker1"
PI = "pi:sender1"
PI2 = "pi:worker2"
LEADER = "pi:leader1"


class ArtifactReadabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "bus"
        self.proj_a = base / "proj-a"  # agy cwd
        self.proj_b = base / "proj-b"  # pi cwd (foreign to agy)
        self.proj_a.mkdir(parents=True)
        self.proj_b.mkdir(parents=True)
        self.in_a = self.proj_a / "inside-a.md"
        self.in_a.write_text("a\n")
        self.in_b = self.proj_b / "inside-b.md"
        self.in_b.write_text("b\n")
        self.conn = open_db(self.root)
        self._reg(AGY, cwd=self.proj_a, alias="agyworker")
        self._reg(PI, cwd=self.proj_b, alias="pisender")

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _reg(self, sid, cwd, alias=None, read_outside_cwd=None):
        return register_session(
            self.conn, session_id=sid, project=PROJ, cwd=str(cwd),
            alias=alias, pid=os.getpid(), read_outside_cwd=read_outside_cwd,
            now=NOW, root=self.root,
        )

    def _meta(self, sid):
        row = self.conn.execute(
            "SELECT meta_json FROM sessions WHERE session_id = ?", (sid,)
        ).fetchone()
        return json.loads(row["meta_json"] or "{}")

    def _send(self, frm, target, artifacts=None, **kw):
        return send_message(
            self.conn, from_session=frm, to_target=target, kind="notice",
            subject="hi", body="body", project=PROJ,
            artifacts=artifacts, now=NOW, root=self.root, **kw,
        )

    def _count(self):
        return self.conn.execute("SELECT COUNT(*) AS n FROM messages").fetchone()["n"]

    def _set_status(self, sid, status):
        self.conn.execute(
            "UPDATE sessions SET status = ? WHERE session_id = ?", (status, sid)
        )

    # -- 3.1 registration --------------------------------------------------------
    def test_helper_defaults_and_legacy(self):
        self.assertFalse(read_outside_cwd_of("{}", "agy"))
        self.assertTrue(read_outside_cwd_of("{}", "pi"))
        self.assertTrue(read_outside_cwd_of('{"read_outside_cwd": true}', "agy"))
        self.assertFalse(read_outside_cwd_of("not json", "agy"))
        self.assertTrue(read_outside_cwd_of(None, "pi"))
        self.assertFalse(read_outside_cwd_of({"read_outside_cwd": False}, "pi"))

    def test_agy_default_restricted_stored(self):
        self.assertIs(self._meta(AGY)["read_outside_cwd"], False)

    def test_pi_default_unrestricted_stored(self):
        self.assertIs(self._meta(PI)["read_outside_cwd"], True)

    def test_explicit_true_on_agy_survives_bare_reregister(self):
        self._reg(AGY, cwd=self.proj_a, alias="agyworker", read_outside_cwd=True)
        self.assertIs(self._meta(AGY)["read_outside_cwd"], True)
        self._reg(AGY, cwd=self.proj_a, alias="agyworker")
        self.assertIs(self._meta(AGY)["read_outside_cwd"], True)

    def test_explicit_false_on_pi_survives_bare_reregister(self):
        self._reg(PI2, cwd=self.proj_b, read_outside_cwd=False)
        self._reg(PI2, cwd=self.proj_b)
        self.assertIs(self._meta(PI2)["read_outside_cwd"], False)

    def test_whoami_surfaces_read_outside_cwd(self):
        env = dict(os.environ, AGENT_BUS_DIR=str(self.root))
        proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "bin" / "agent-bus"),
             "--session", AGY, "whoami", "--json"],
            capture_output=True, text=True, env=env, timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertIs(payload["session"]["read_outside_cwd"], False)

    # -- 3.2 direct guard ---------------------------------------------------------
    def test_restricted_outside_rejected_nothing_stored(self):
        with self.assertRaises(FirewallError) as cm:
            self._send(PI, AGY, artifacts=[str(self.in_b)])
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")
        msg = str(cm.exception)
        self.assertIn(AGY, msg)
        self.assertIn(str(self.proj_a.resolve()), msg)
        self.assertIn(str(self.in_b.resolve()), msg)
        self.assertIn(".agent-bus/handoff/", msg)
        self.assertIn("stage-artifact", msg)
        self.assertEqual(self._count(), 0)

    def test_inside_cwd_allowed(self):
        res = self._send(PI, AGY, artifacts=[str(self.in_a)])
        self.assertEqual(res["resolved_to"], AGY)

    def test_staged_artifact_allowed(self):
        staged = stage_artifact("h1.md", b"x", self.root)
        res = self._send(PI, AGY, artifacts=[str(staged)])
        self.assertEqual(res["resolved_to"], AGY)

    def test_unrestricted_recipient_never_blocked(self):
        self._reg(PI2, cwd=self.proj_b)
        res = self._send(PI, PI2, artifacts=[str(self.in_a)])
        self.assertEqual(res["resolved_to"], PI2)

    def test_self_send_not_blocked(self):
        res = self._send(AGY, AGY, artifacts=[str(self.in_b)], allow_self=True)
        self.assertEqual(res["resolved_to"], AGY)

    def test_symlinked_artifact_path_allowed(self):
        link = Path(self.tmp.name) / "link-a"
        link.symlink_to(self.proj_a, target_is_directory=True)
        res = self._send(PI, AGY, artifacts=[str(link / "inside-a.md")])
        self.assertEqual(res["resolved_to"], AGY)

    def test_direct_reply_gated(self):
        parent = self._send(AGY, PI)
        with self.assertRaises(FirewallError) as cm:
            reply_message(
                self.conn, from_session=PI, parent_msg_id=parent["id"],
                body="reply", artifacts=[str(self.in_b)], now=NOW, root=self.root,
            )
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")

    def test_rerouted_task_result_checked_against_leader(self):
        self._reg(LEADER, cwd=self.proj_b)
        claim_leader(
            self.conn, session_id=LEADER, project=PROJ, now=NOW, root=self.root
        )
        parent = send_message(
            self.conn, from_session=AGY, to_target=PI, kind="task.assign",
            subject="work", body="do it", project=PROJ, now=NOW, root=self.root,
        )
        self._set_status(AGY, "offline")
        res = reply_message(
            self.conn, from_session=PI, parent_msg_id=parent["id"],
            kind="task.result", body="done",
            artifacts=[str(self.in_b)], now=NOW, root=self.root,
        )
        self.assertEqual(res["resolved_to"], LEADER)

    def test_project_broadcast_not_gated(self):
        res = send_message(
            self.conn, from_session=PI, to_target=f"project:{PROJ}",
            kind="notice", subject="all", body="b",
            artifacts=[str(self.in_b)], project=PROJ, now=NOW, root=self.root,
        )
        self.assertTrue(res.get("broadcast"))
        self.assertNotIn("artifact_guard_bypassed", res)

    # -- 3.3 board guard ----------------------------------------------------------
    def _post(self, frm, body, artifacts=None, **kw):
        return post_board_message(
            self.conn, from_session=frm, subject="post", body=body,
            project=PROJ, artifacts=artifacts, now=NOW, root=self.root, **kw,
        )

    def test_mentioned_restricted_blocks_post(self):
        with self.assertRaises(FirewallError) as cm:
            self._post(PI, "hi @agyworker", artifacts=[str(self.in_b)])
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")
        self.assertEqual(self._count(), 0)

    def test_unmentioned_post_with_artifacts_allowed(self):
        res = self._post(PI, "no mentions", artifacts=[str(self.in_b)])
        self.assertIn("id", res)

    def test_board_reply_to_restricted_parent_author_gated(self):
        parent = self._post(AGY, "agy announcement")
        with self.assertRaises(FirewallError) as cm:
            reply_message(
                self.conn, from_session=PI, parent_msg_id=parent["id"],
                body="reply", artifacts=[str(self.in_b)], now=NOW, root=self.root,
            )
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")

    def test_stopped_mentioned_restricted_blocks(self):
        self._set_status(AGY, "stopped")
        with self.assertRaises(FirewallError) as cm:
            self._post(PI, "hi @agyworker", artifacts=[str(self.in_b)])
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")

    def test_offline_mentioned_restricted_skipped(self):
        self._set_status(AGY, "offline")
        res = self._post(
            PI, "hi @agyworker", artifacts=[str(self.in_b)],
            allow_unregistered_mentions=True,
        )
        self.assertIn("id", res)

    # -- 3.4 fanout / handoff ------------------------------------------------------
    def test_fanout_staged_brief_passes(self):
        res = fanout_tasks(
            self.conn, from_session=PI, to_target="@agyworker",
            subject="fan", slices=["s1"], brief="brief text",
            project=PROJ, now=NOW, root=self.root,
        )
        self.assertTrue(res["fanout_id"])
        self.assertEqual(len(res["slice_message_ids"]), 1)

    def test_fanout_fork_outside_blocked_nothing_stored(self):
        pack = create_context_pack(
            self.conn, creator_session=PI, name="p1", summary="s",
            project=PROJ, artifacts=[str(self.in_b)], now=NOW, root=self.root,
        )
        with self.assertRaises(FirewallError) as cm:
            fanout_tasks(
                self.conn, from_session=PI, to_target="@agyworker",
                subject="fan", slices=["s1"], fork_ref=pack["id"],
                project=PROJ, now=NOW, root=self.root,
            )
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")
        self.assertIn("re-register from its workspace", str(cm.exception))
        self.assertEqual(self._count(), 0)

    def test_handoff_to_restricted_blocked(self):
        self._reg(PI2, cwd=self.proj_b)
        msg = self._send(PI, PI2, artifacts=[str(self.in_b)])
        with self.assertRaises(FirewallError) as cm:
            handoff_task(
                self.conn, session_id=PI, message_id=msg["id"],
                to_target=AGY, now=NOW, root=self.root,
            )
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")
        self.assertIn("re-register from its workspace", str(cm.exception))
        row = self.conn.execute(
            "SELECT resolved_to FROM messages WHERE id = ?", (msg["id"],)
        ).fetchone()
        self.assertEqual(row["resolved_to"], PI2)

    # -- 3.5 contract -----------------------------------------------------------
    def test_bypass_flag_allows_and_records(self):
        res = self._send(
            PI, AGY, artifacts=[str(self.in_b)], allow_unreadable_artifacts=True
        )
        self.assertEqual(res.get("artifact_guard_bypassed"), [AGY])

    def test_missing_artifact_keeps_not_found(self):
        with self.assertRaises(FirewallError) as cm:
            self._send(PI, AGY, artifacts=[str(self.proj_b / "nope.md")])
        self.assertEqual(cm.exception.code, "ARTIFACT_NOT_FOUND")

    def test_blank_cwd_fails_closed_but_staged_allowed(self):
        self.conn.execute(
            "UPDATE sessions SET cwd = '' WHERE session_id = ?", (AGY,)
        )
        with self.assertRaises(FirewallError) as cm:
            self._send(PI, AGY, artifacts=[str(self.in_a)])
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_RECIPIENT_CWD")
        self.assertIn("<unset>", str(cm.exception))
        staged = stage_artifact("h2.md", b"y", self.root)
        res = self._send(PI, AGY, artifacts=[str(staged)])
        self.assertEqual(res["resolved_to"], AGY)


if __name__ == "__main__":
    unittest.main()
