"""Pi child usage logging (swarm-finding-03): v13 migration, idempotent
usage reports, reporter authorisation, dual-metric summary, unknown spawns."""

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

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.ledger import usage_summary  # noqa: E402
from agent_bus.messaging import record_usage, register_session  # noqa: E402

PROJ = "proj-usage"
PARENT = "pi:parent1"
OTHER_PARENT = "pi:otherparent"
CHILD = "pi:child1"
CHILD2 = "pi:child2"  # registered under PARENT, never reported
STRANGER = "pi:stranger1"


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.t0 = int(time.time())

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _register(self, sid: str, **kw) -> dict:
        kw.setdefault("project", PROJ)
        kw.setdefault("cwd", str(self.root))
        kw.setdefault("pid", os.getpid())
        kw.setdefault("now", self.t0)
        kw.setdefault("root", self.root)
        return register_session(self.conn, session_id=sid, **kw)

    def _seed(self) -> None:
        self._register(PARENT, role="orchestrator")
        self._register(OTHER_PARENT, role="orchestrator")
        self._register(CHILD, role="subagent", listen_mode="off", parent_session_id=PARENT)
        self._register(CHILD2, role="subagent", listen_mode="off", parent_session_id=PARENT)
        self._register(STRANGER)

    def _row(self, sid: str) -> dict:
        return dict(self.conn.execute("SELECT * FROM sessions WHERE session_id = ?", (sid,)).fetchone())

    def _report(self, **kw) -> dict:
        kw.setdefault("reporter_session", CHILD)
        kw.setdefault("parent_session_id", PARENT)
        kw.setdefault("spawn_id", "sp1")
        kw.setdefault("now", self.t0 + 5)
        return record_usage(self.conn, **kw)

    def _cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()


class RegistrationTests(_Case):
    def test_parent_linkage_and_unset_default(self) -> None:
        self._seed()
        self.assertEqual(self._row(CHILD)["parent_session_id"], PARENT)
        self.assertEqual(self._row(CHILD)["role"], "subagent")
        self.assertEqual(self._row(CHILD)["listen_mode"], "off")
        self.assertIsNone(self._row(PARENT)["parent_session_id"])

    def test_reregister_without_parent_preserves_link(self) -> None:
        self._seed()
        self._register(CHILD, role="subagent", listen_mode="off")
        self.assertEqual(self._row(CHILD)["parent_session_id"], PARENT)


class MigrationTests(unittest.TestCase):
    def test_v12_to_v13_preserves_rows_and_rerun_noop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "bus"
            conn = open_db(root)
            self.assertEqual(SCHEMA_VERSION, 14)
            register_session(
                conn, session_id=PARENT, project=PROJ, cwd=tmp,
                pid=os.getpid(), root=root,
            )
            # Downgrade to a v12-shaped db: no parent column, no usage_events.
            conn.execute("DROP INDEX IF EXISTS idx_sessions_project_parent")
            conn.execute("ALTER TABLE sessions DROP COLUMN parent_session_id")
            conn.execute("DROP TABLE usage_events")
            conn.execute("PRAGMA user_version = 12")
            conn.close()

            conn = open_db(root)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            self.assertIn("parent_session_id", cols)
            row = conn.execute("SELECT session_id FROM sessions WHERE session_id = ?", (PARENT,)).fetchone()
            self.assertIsNotNone(row)
            self.assertIsNotNone(
                conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'").fetchone()
            )
            self.assertEqual(int(conn.execute("PRAGMA user_version").fetchone()[0]), 14)
            conn.close()

            # Re-run is a no-op: rows still intact, summary works.
            conn = open_db(root)
            self.assertIsNotNone(
                conn.execute("SELECT 1 FROM sessions WHERE session_id = ?", (PARENT,)).fetchone()
            )
            self.assertEqual(usage_summary(conn, parent_session_id=PARENT)["reports"], 0)
            conn.close()


class ReportTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def test_self_report_and_duplicate_no_double_count(self) -> None:
        first = self._report(input_tokens=100, output_tokens=40, cache_read=30,
                               cache_write=10, cost_usd=0.25, turns=3, context_tokens=500)
        self.assertEqual(first["source"], "self")
        self.assertEqual(first["session_id"], CHILD)
        self.assertNotIn("idempotent_replay", first)
        # Parent-spawn re-report of the same spawn returns the first row.
        again = self._report(reporter_session=PARENT, session_id=CHILD, source="parent",
                               input_tokens=999, output_tokens=999)
        self.assertTrue(again["idempotent_replay"])
        self.assertEqual(again["id"], first["id"])
        self.assertEqual(again["input"], 100)
        summary = usage_summary(self.conn, parent_session_id=PARENT)
        self.assertEqual(summary["reports"], 1)

    def test_parent_report_acceptance_fixture(self) -> None:
        # Parent reports for its spawned child after the child closes.
        rec = self._report(reporter_session=PARENT, session_id=CHILD, source="parent",
                             spawn_id="sp-parent", input_tokens=10, output_tokens=5,
                             cost_usd=0.1, turns=1)
        self.assertEqual(rec["source"], "parent")
        self.assertEqual(rec["parent_session_id"], PARENT)
        summary = usage_summary(self.conn, parent_session_id=PARENT)
        self.assertEqual(summary["reports"], 1)
        self.assertEqual(summary["input"], 10)

    def test_unrelated_reporter_rejected(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._report(reporter_session=STRANGER, session_id=CHILD, source="self")
        self.assertEqual(ctx.exception.code, "USAGE_REPORTER_UNAUTHORISED")
        n = self.conn.execute("SELECT COUNT(*) FROM usage_events").fetchone()[0]
        self.assertEqual(n, 0)

    def test_descendant_shell_reporter_rejected(self) -> None:
        # Child owned by a foreign (sleeper) pid: this process is neither the
        # owner nor its direct adapter child, so self-report must fail closed.
        sleeper = subprocess.Popen(["sleep", "30"])
        self.addCleanup(lambda: (sleeper.kill(), sleeper.wait()))
        self._register("pi:foreignchild", role="subagent", listen_mode="off",
                       parent_session_id=PARENT, pid=sleeper.pid)
        with self.assertRaises(FirewallError) as ctx:
            record_usage(self.conn, reporter_session="pi:foreignchild",
                         parent_session_id=PARENT, spawn_id="sp-foreign",
                         input_tokens=1, now=self.t0 + 5)
        self.assertEqual(ctx.exception.code, "USAGE_REPORTER_UNAUTHORISED")

    def test_other_parent_cannot_report_under_foreign_parent(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            self._report(reporter_session=OTHER_PARENT, session_id=CHILD, source="parent")
        self.assertEqual(ctx.exception.code, "USAGE_REPORTER_UNAUTHORISED")
        # Even naming itself as parent: child's recorded parent wins.
        with self.assertRaises(FirewallError) as ctx:
            record_usage(self.conn, reporter_session=OTHER_PARENT,
                         parent_session_id=OTHER_PARENT, session_id=CHILD,
                         spawn_id="sp-other", source="parent", input_tokens=1, now=self.t0 + 5)
        self.assertEqual(ctx.exception.code, "USAGE_REPORTER_UNAUTHORISED")

    def test_negative_and_noninteger_counts_rejected(self) -> None:
        for kw in ({"input_tokens": -1}, {"output_tokens": -5}, {"cache_read": 1.5},
                   {"turns": True}, {"cost_usd": -0.5}):
            with self.assertRaises(FirewallError) as ctx:
                self._report(**kw)
            self.assertEqual(ctx.exception.code, "USAGE_INVALID", kw)
        n = self.conn.execute("SELECT COUNT(*) FROM usage_events").fetchone()[0]
        self.assertEqual(n, 0)

    def test_summary_dual_metric_math_and_unknown_spawns(self) -> None:
        self._report(input_tokens=100, output_tokens=40, cache_read=30,
                       cache_write=10, cost_usd=0.25, turns=3)
        summary = usage_summary(self.conn, parent_session_id=PARENT)
        self.assertEqual(summary["events"], 180)        # 100+30+10+40
        self.assertEqual(summary["fresh_output"], 140)  # 100+40
        self.assertEqual(summary["cost_usd"], 0.25)
        self.assertEqual(summary["turns"], 3)
        self.assertEqual([u["session_id"] for u in summary["unknown_spawns"]], [CHILD2])

    def test_session_and_project_filters(self) -> None:
        self._report(input_tokens=7, output_tokens=3)
        by_session = usage_summary(self.conn, session_id=CHILD)
        self.assertEqual(by_session["reports"], 1)
        self.assertEqual(by_session["events"], 10)
        by_project = usage_summary(self.conn, project=PROJ)
        self.assertEqual(by_project["reports"], 1)
        self.assertEqual([u["session_id"] for u in by_project["unknown_spawns"]], [CHILD2])


class CliTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def test_cli_report_summary_and_replay(self) -> None:
        code, out, _ = self._cli(
            "--session", PARENT, "--json", "usage", "report",
            "--spawn-id", "sp-cli", "--parent", PARENT, "--source", "parent",
            "--child", CHILD, "--input", "100", "--output", "40",
            "--cache-read", "30", "--cache-write", "10", "--cost", "0.25", "--turns", "3",
        )
        self.assertEqual(code, 0)
        first = json.loads(out)
        self.assertEqual(first["source"], "parent")

        code, out, _ = self._cli(
            "--session", PARENT, "--json", "usage", "report",
            "--spawn-id", "sp-cli", "--parent", PARENT, "--source", "parent",
            "--child", CHILD, "--input", "999",
        )
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)["idempotent_replay"])

        code, out, _ = self._cli("--json", "usage", "summary", "--parent", PARENT)
        self.assertEqual(code, 0)
        summary = json.loads(out)
        self.assertEqual(summary["reports"], 1)
        self.assertEqual(summary["events"], 180)
        self.assertEqual(summary["fresh_output"], 140)
        self.assertEqual([u["session_id"] for u in summary["unknown_spawns"]], [CHILD2])

    def test_cli_negative_count_exit_nonzero_no_row(self) -> None:
        code, _, err = self._cli(
            "--session", CHILD, "--json", "usage", "report",
            "--spawn-id", "sp-neg", "--parent", PARENT, "--input", "-5",
        )
        self.assertEqual(code, 2)
        self.assertIn("USAGE_INVALID", err)
        n = self.conn.execute("SELECT COUNT(*) FROM usage_events").fetchone()[0]
        self.assertEqual(n, 0)

    def test_cli_register_parent_flag(self) -> None:
        code, out, _ = self._cli(
            "--session", "pi:newchild", "--json", "register",
            "--project", PROJ, "--cwd", str(self.root), "--role", "subagent",
            "--listen", "off", "--parent", PARENT,
        )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["parent_session_id"], PARENT)


if __name__ == "__main__":
    unittest.main()
