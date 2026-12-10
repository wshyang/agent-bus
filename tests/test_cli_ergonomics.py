"""CLI ergonomics: global-flag hoisting, stage-artifact default name, SKILL_DRIFT, auto-ack-info."""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.messaging import fetch_inbox, register_session, reply_message, send_message  # noqa: E402
from agent_bus.watch import build_status, find_skill_drift, format_status_text  # noqa: E402

PROJ = "p1"
SENDER, DEP = "pi:sender", "pi:dep1"
DRIFT_PATH = "/fake/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md"


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        for sid in (SENDER, DEP):
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    def _send(self, **kw) -> dict:
        kw.setdefault("project", PROJ)
        kw.setdefault("root", self.root)
        return send_message(self.conn, from_session=SENDER, to_target=DEP, **kw)

    def _row(self, msg_id: str) -> dict:
        return dict(self.conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())


class HoistTests(_Case):
    def test_trailing_json_and_session_match_leading(self) -> None:
        code, out, err = self._cli("--session", DEP, "--json", "whoami")
        self.assertEqual(code, 0, err)
        leading = json.loads(out)
        code, out, err = self._cli("whoami", "--session", DEP, "--json")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), leading)

    def test_trailing_equals_form_and_bus_dir(self) -> None:
        code, out, err = self._cli("whoami", f"--session={DEP}", "--json")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["session_id"], DEP)
        out2, err2 = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out2), contextlib.redirect_stderr(err2):
            code = cli.main(["peers", "--json", "--bus-dir", str(self.root)])
        self.assertEqual(code, 0, err2.getvalue())
        self.assertIsInstance(json.loads(out2.getvalue()), list)

    def test_hoist_helper_stops_at_double_dash(self) -> None:
        h = cli._hoist_global_flags
        self.assertEqual(
            h(["peers", "--project", "AAI3", "--json"]),
            ["--json", "peers", "--project", "AAI3"],
        )
        self.assertEqual(
            h(["inbox", "--session", "pi:x", "--unread-only"]),
            ["--session", "pi:x", "inbox", "--unread-only"],
        )
        tail = ["headless", "claude", "--", "--json", "--session", "pi:x"]
        self.assertEqual(h(tail), tail)
        self.assertEqual(
            h(["--json", "headless", "claude", "--", "--json"]),
            ["--json", "headless", "claude", "--", "--json"],
        )
        untouched = ["headless", "claude", "--session-uuid", "abc"]
        self.assertEqual(h(untouched), untouched)


class StageArtifactTests(_Case):
    def test_from_file_defaults_name_to_basename(self) -> None:
        src = Path(self.tmp.name) / "review-report.md"
        src.write_text("# report\n", encoding="utf-8")
        code, out, err = self._cli("stage-artifact", "--tmp", "--from-file", str(src))
        self.assertEqual(code, 0, err)
        dest = Path(out.strip())
        self.assertTrue(dest.exists(), out)
        self.assertTrue(dest.name.endswith("_review-report.md"), dest.name)
        self.assertEqual(dest.read_text(encoding="utf-8"), "# report\n")

    def test_stdin_without_name_is_usage_error(self) -> None:
        with self.assertRaises(SystemExit) as cm:
            self._cli("stage-artifact", "--tmp")
        self.assertEqual(cm.exception.code, 2)

    def test_stdin_with_name_still_works(self) -> None:
        fake_stdin = types.SimpleNamespace(buffer=io.BytesIO(b"payload"))
        with mock.patch.object(sys, "stdin", fake_stdin):
            code, out, err = self._cli("stage-artifact", "--tmp", "--name", "note.txt")
        self.assertEqual(code, 0, err)
        self.assertEqual(Path(out.strip()).read_bytes(), b"payload")


class SkillDriftTests(_Case):
    def _runtime(self, home: Path) -> Path:
        rt = home / "runtime" / "SKILL.md"
        rt.parent.mkdir(parents=True)
        rt.write_text("v2\n", encoding="utf-8")
        return rt

    def test_missing_fresh_and_stale(self) -> None:
        home = Path(self.tmp.name) / "home"
        home.mkdir()
        rt = self._runtime(home)
        self.assertEqual(find_skill_drift(runtime_skill=rt, home=home), [])

        installed = home / ".gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md"
        installed.parent.mkdir(parents=True)
        installed.write_text("v2\n", encoding="utf-8")
        self.assertEqual(find_skill_drift(runtime_skill=rt, home=home), [])

        installed.write_text("v1-stale\n", encoding="utf-8")
        self.assertEqual(find_skill_drift(runtime_skill=rt, home=home), [str(installed)])

    def test_all_known_locations_and_env_override(self) -> None:
        home = Path(self.tmp.name) / "home2"
        home.mkdir()
        rt = self._runtime(home)
        spots = [
            home / ".pi/agent/skills/agent-bus/SKILL.md",
            home / ".claude/plugins/market-x/skills/agent-bus/SKILL.md",
            home / ".local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md",
        ]
        for spot in spots:
            spot.parent.mkdir(parents=True, exist_ok=True)
            spot.write_text("stale\n", encoding="utf-8")
        self.assertEqual(
            sorted(find_skill_drift(runtime_skill=rt, home=home)),
            sorted(str(s) for s in spots),
        )
        custom = Path(self.tmp.name) / "agy-custom"
        (custom / "skills/agent-bus").mkdir(parents=True)
        (custom / "skills/agent-bus/SKILL.md").write_text("stale\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"AGY_PLUGIN_DIR": str(custom)}):
            drift = find_skill_drift(runtime_skill=rt, home=home)
        self.assertIn(str(custom / "skills/agent-bus/SKILL.md"), drift)

    def test_status_surfaces_drift_text_and_json(self) -> None:
        with mock.patch("agent_bus.watch.find_skill_drift", return_value=[DRIFT_PATH]):
            st = build_status(self.conn, project=PROJ)
            self.assertEqual(st["skill_drift"], [DRIFT_PATH])
            text = format_status_text(st)
            self.assertIn("SKILL_DRIFT", text)
            self.assertIn(DRIFT_PATH, text)
            self.assertIn("./install.sh", text)
            code, out, err = self._cli("--json", "status", "--project", PROJ)
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out)["skill_drift"], [DRIFT_PATH])
            code, out, err = self._cli("status", "--project", PROJ)
            self.assertEqual(code, 0, err)
            self.assertIn("SKILL_DRIFT", out)


class AutoAckInfoTests(_Case):
    def _seed_dep(self) -> tuple[dict, dict]:
        task = self._send(kind="task.assign", subject="T1", body="do it")
        notice = self._send(kind="notice", subject="FYI", body="note", priority="normal")
        return task, notice

    def _seed_reply(self) -> dict:
        # reply_message acks its parent, so seed the reply only after any
        # assertion that the parent task is still sitting in dep's inbox.
        task = self._send(kind="task.assign", subject="T2", body="do it too")
        return reply_message(
            self.conn, from_session=DEP, parent_msg_id=task["id"], body="done", root=self.root,
        )

    def test_fetch_auto_ack_info_acks_reply_and_notice_only(self) -> None:
        task, notice = self._seed_dep()
        msgs, _ = fetch_inbox(
            self.conn, session_id=DEP, project=PROJ, auto_ack_info=True,
        )
        by_id = {m["id"]: m for m in msgs}
        self.assertEqual(by_id[task["id"]]["state"], "delivered")
        self.assertEqual(by_id[notice["id"]]["state"], "acked")
        self.assertEqual(self._row(notice["id"])["state"], "acked")
        self.assertIsNotNone(self._row(notice["id"])["acked_at"])
        self.assertEqual(self._row(task["id"])["state"], "delivered")

        reply = self._seed_reply()
        msgs, _ = fetch_inbox(
            self.conn, session_id=SENDER, project=PROJ, auto_ack_info=True,
        )
        self.assertEqual(msgs[0]["id"], reply["id"])
        self.assertEqual(msgs[0]["state"], "acked")
        self.assertEqual(self._row(reply["id"])["state"], "acked")

    def test_fetch_without_flag_leaves_reply_delivered(self) -> None:
        _task, notice = self._seed_dep()
        fetch_inbox(self.conn, session_id=DEP, project=PROJ)
        self.assertEqual(self._row(notice["id"])["state"], "delivered")
        reply = self._seed_reply()
        fetch_inbox(self.conn, session_id=SENDER, project=PROJ)
        self.assertEqual(self._row(reply["id"])["state"], "delivered")
        self.assertIsNone(self._row(reply["id"])["acked_at"])

    def test_cli_inbox_auto_ack_info_drain(self) -> None:
        task, notice = self._seed_dep()
        code, out, err = self._cli(
            "--session", DEP, "--json", "inbox", "--unread-only",
            "--auto-ack-info", "--project", PROJ,
        )
        self.assertEqual(code, 0, err)
        by_id = {m["id"]: m for m in json.loads(out)["messages"]}
        self.assertEqual(by_id[notice["id"]]["state"], "acked")
        self.assertEqual(by_id[task["id"]]["state"], "delivered")


if __name__ == "__main__":
    unittest.main()
