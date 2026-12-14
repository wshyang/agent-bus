"""Swarm task dependencies (swarm-plan-dispatch-builder core): schema v14
migration, ledger.add_task depends_on validation/cycle check, and the
`tasks add --depends-on` / `tasks list` CLI surface.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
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

from agent_bus import cli, ledger  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.ledger import (  # noqa: E402
    add_task,
    close_swarm,
    get_swarm_status,
    init_swarm,
    list_tasks,
)
from agent_bus.messaging import register_session  # noqa: E402

PROJ = "proj-dep"
ORCH = "pi:orch"


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        self.now = int(time.time())
        register_session(
            self.conn, session_id=ORCH, project=PROJ, cwd=str(self.root),
            alias="orch", role="orchestrator", mode="orchestrator",
            listen_mode="normal", pid=os.getpid(), now=self.now, root=self.root,
        )
        init_swarm(
            self.conn, project=PROJ, title="Dep Plan", created_by=ORCH, now=self.now,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _add(self, title: str, **kw) -> dict:
        kw.setdefault("now", self.now)
        return add_task(self.conn, project=PROJ, title=title, **kw)

    def _count(self) -> int:
        return int(self.conn.execute("SELECT COUNT(*) FROM swarm_tasks").fetchone()[0])

    def _raw(self, task_id: str) -> str:
        return self.conn.execute(
            "SELECT depends_on_json FROM swarm_tasks WHERE id = ?", (task_id,)
        ).fetchone()[0]


class MigrationTests(_Case):
    def test_fresh_db_is_v14_with_depends_on_json(self) -> None:
        self.assertEqual(SCHEMA_VERSION, 14)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(swarm_tasks)")}
        self.assertIn("depends_on_json", cols)
        self.assertEqual(
            int(self.conn.execute("PRAGMA user_version").fetchone()[0]), 14
        )

    def test_v13_to_v14_preserves_rows_and_rerun_noop(self) -> None:
        task = self._add("keep me")
        self.conn.execute("ALTER TABLE swarm_tasks DROP COLUMN depends_on_json")
        self.conn.execute("PRAGMA user_version = 13")
        self.conn.close()

        self.conn = open_db(self.root)
        row = self.conn.execute(
            "SELECT title, depends_on_json FROM swarm_tasks WHERE id = ?", (task["id"],)
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["title"], "keep me")
        self.assertEqual(row["depends_on_json"], "[]")
        self.assertEqual(
            int(self.conn.execute("PRAGMA user_version").fetchone()[0]), 14
        )
        self.conn.close()

        self.conn = open_db(self.root)
        self.assertEqual(self._count(), 1)
        self.assertEqual(self._raw(task["id"]), "[]")


class AddTaskDependsOnTests(_Case):
    def test_valid_dep_stored_and_returned_parsed(self) -> None:
        a = self._add("A")
        b = self._add("B", depends_on=[a["id"]])
        self.assertEqual(b["depends_on"], [a["id"]])
        self.assertEqual(json.loads(self._raw(b["id"])), [a["id"]])
        listed = {t["id"]: t for t in list_tasks(self.conn, project=PROJ)}
        self.assertEqual(listed[b["id"]]["depends_on"], [a["id"]])
        self.assertEqual(listed[a["id"]]["depends_on"], [])
        status = get_swarm_status(self.conn, project=PROJ)
        embedded = {t["id"]: t for t in status["tasks"]}
        self.assertEqual(embedded[b["id"]]["depends_on"], [a["id"]])

    def test_no_depends_on_defaults_to_empty(self) -> None:
        a = self._add("A")
        self.assertEqual(a["depends_on"], [])
        self.assertEqual(self._raw(a["id"]), "[]")

    def test_duplicate_and_blank_deps_normalized(self) -> None:
        a = self._add("A")
        b = self._add("B", depends_on=[f"  {a['id']}  ", a["id"], "", "   "])
        self.assertEqual(b["depends_on"], [a["id"]])
        self.assertEqual(json.loads(self._raw(b["id"])), [a["id"]])

    def test_unknown_dep_rejected_no_row(self) -> None:
        self._add("A")
        before = self._count()
        with self.assertRaises(ValueError) as cm:
            self._add("B", depends_on=["tsk_missing"])
        self.assertIn("tsk_missing", str(cm.exception))
        self.assertEqual(self._count(), before)

    def test_cross_run_dep_rejected(self) -> None:
        a = self._add("old run A")
        close_swarm(self.conn, project=PROJ, actor_session=ORCH, now=self.now + 1)
        init_swarm(
            self.conn, project=PROJ, title="New Plan", created_by=ORCH, now=self.now + 2,
        )
        with self.assertRaises(ValueError) as cm:
            self._add("B", depends_on=[a["id"]])
        self.assertIn(a["id"], str(cm.exception))
        self.assertEqual(self._count(), 1)

    def test_self_dep_rejected(self) -> None:
        with mock.patch.object(ledger, "gen_id", return_value="tsk_self01"):
            with self.assertRaises(ValueError):
                self._add("B", depends_on=["tsk_self01"])
        self.assertEqual(self._count(), 0)

    def test_sql_seeded_cycle_rejected(self) -> None:
        a = self._add("A")
        b = self._add("B", depends_on=[a["id"]])
        # Corrupt A<->B cycle written directly in SQL, bypassing the ledger.
        self.conn.execute(
            "UPDATE swarm_tasks SET depends_on_json = ? WHERE id = ?",
            (json.dumps([b["id"]]), a["id"]),
        )
        before = self._count()
        with self.assertRaises(ValueError) as cm:
            self._add("C", depends_on=[a["id"]])
        self.assertIn(a["id"], str(cm.exception))
        self.assertEqual(self._count(), before)

    def test_malformed_stored_json_reads_leniently(self) -> None:
        a = self._add("A")
        b = self._add("B", depends_on=[a["id"]])
        self.conn.execute(
            "UPDATE swarm_tasks SET depends_on_json = 'not-json' WHERE id = ?", (b["id"],)
        )
        listed = {t["id"]: t for t in list_tasks(self.conn, project=PROJ)}
        self.assertEqual(listed[b["id"]]["depends_on"], [])
        self.assertEqual(listed[b["id"]]["depends_on_error"], b["id"])


class CliDependsOnTests(_Case):
    def _cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(
                ["--bus-dir", str(self.root), "--session", ORCH, *argv]
            )
        return code, out.getvalue(), err.getvalue()

    def _cli_add(self, title: str, *extra: str) -> dict:
        code, out, err = self._cli(
            "--json", "tasks", "add", "--title", title, "--project", PROJ, *extra
        )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_cli_comma_and_repeated_depends_on(self) -> None:
        a = self._cli_add("A")
        c = self._cli_add("C")
        b = self._cli_add("B", "--depends-on", f"{a['id']},{c['id']}")
        d = self._cli_add(
            "D", "--depends-on", a["id"], "--depends-on", c["id"]
        )
        self.assertEqual(b["depends_on"], [a["id"], c["id"]])
        self.assertEqual(d["depends_on"], [a["id"], c["id"]])

    def test_cli_unknown_dep_exits_nonzero_and_writes_no_row(self) -> None:
        before = self._count()
        code, out, err = self._cli(
            "tasks", "add", "--title", "B", "--project", PROJ,
            "--depends-on", "tsk_missing",
        )
        self.assertNotEqual(code, 0)
        self.assertIn("tsk_missing", out + err)
        self.assertEqual(self._count(), before)

    def test_cli_list_text_and_json_show_deps(self) -> None:
        a = self._cli_add("A")
        c = self._cli_add("C")
        b = self._cli_add("B", "--depends-on", f"{a['id']},{c['id']}")
        code, out, err = self._cli("tasks", "list", "--project", PROJ)
        self.assertEqual(code, 0, err)
        self.assertIn(f"depends={a['id']},{c['id']}", out)
        self.assertIn("depends=-", out)
        self.assertIn(b["id"], out)
        code, out, err = self._cli("--json", "tasks", "list", "--project", PROJ)
        self.assertEqual(code, 0, err)
        rows = {r["id"]: r for r in json.loads(out)}
        self.assertEqual(rows[b["id"]]["depends_on"], [a["id"], c["id"]])
        self.assertEqual(rows[a["id"]]["depends_on"], [])


if __name__ == "__main__":
    unittest.main()
