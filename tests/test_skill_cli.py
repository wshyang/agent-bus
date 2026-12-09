"""CLI behavior tests for catalog validation and interactive entry."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager.cli import main  # noqa: E402
from agent_bus.skill_manager.state import StateError  # noqa: E402


VALID = {
    "schema_version": 1, "id": "sample-skill", "name": "Sample", "description": "Test",
    "source": {"type": "local", "path": "~/sample"}, "targets": ["pi"],
}


class SkillCliTests(unittest.TestCase):
    def test_catalog_validation_lists_definitions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sample.json").write_text(json.dumps(VALID), encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = main(["--catalog", str(root), "--validate-catalog"])
        self.assertEqual(result, 0)
        self.assertIn("sample-skill\tSample\tpi", output.getvalue())

    def test_non_tty_requires_interactive_mode(self) -> None:
        errors = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, mock.patch("sys.stdin", io.StringIO()), mock.patch("sys.stdout", io.StringIO()), contextlib.redirect_stderr(errors):
            result = main(["--catalog", tmp])
        self.assertEqual(result, 2)
        self.assertIn("requires an interactive terminal", errors.getvalue())

    def test_interactive_mode_delegates_to_tui(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sample.json").write_text(json.dumps(VALID), encoding="utf-8")
            with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("sys.stdout.isatty", return_value=True), mock.patch(
                "agent_bus.skill_manager.cli.run_skill_manager_tui", return_value=0
            ) as run_tui:
                result = main(["--catalog", str(root)])
        self.assertEqual(result, 0)
        run_tui.assert_called_once()

    def test_project_scope_is_explicit_and_forwarded_to_tui(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            catalog = base / "catalog"
            catalog.mkdir()
            project = base / "repo"
            project.mkdir()
            (catalog / "sample.json").write_text(json.dumps(VALID), encoding="utf-8")
            with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("sys.stdout.isatty", return_value=True), mock.patch(
                "agent_bus.skill_manager.cli.run_skill_manager_tui", return_value=0
            ) as run_tui:
                result = main(["--catalog", str(catalog), "--project", str(project)])
        self.assertEqual(result, 0)
        self.assertEqual(run_tui.call_args.kwargs["project_root"], project)

    def test_state_error_is_reported_without_traceback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sample.json").write_text(json.dumps(VALID), encoding="utf-8")
            errors = io.StringIO()
            with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("sys.stdout.isatty", return_value=True), contextlib.redirect_stderr(errors), mock.patch(
                "agent_bus.skill_manager.ui.StateStore.load", side_effect=StateError("state path is unsafe")
            ):
                result = main(["--catalog", str(root)])
        self.assertEqual(result, 1)
        self.assertEqual(errors.getvalue().strip(), "skill-manager: state path is unsafe")

    def test_empty_project_argument_does_not_fall_back_to_user_scope(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sample.json").write_text(json.dumps(VALID), encoding="utf-8")
            with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("sys.stdout.isatty", return_value=True), mock.patch(
                "agent_bus.skill_manager.cli.run_skill_manager_tui", return_value=0
            ) as run_tui:
                result = main(["--catalog", str(root), "--project", ""])
        self.assertEqual(result, 0)
        self.assertEqual(run_tui.call_args.kwargs["project_root"], Path("."))

    def test_invalid_catalog_fails_without_silently_launching_tui(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "bad.json").write_text("{", encoding="utf-8")
            errors = io.StringIO()
            with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("sys.stdout.isatty", return_value=True), contextlib.redirect_stderr(errors), mock.patch(
                "agent_bus.skill_manager.cli.run_skill_manager_tui"
            ) as run_tui:
                result = main(["--catalog", str(root)])
        self.assertEqual(result, 1)
        self.assertIn("invalid JSON", errors.getvalue())
        run_tui.assert_not_called()


if __name__ == "__main__":
    unittest.main()
