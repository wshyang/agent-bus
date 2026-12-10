"""Handoff discipline: .agent-bus/handoff/ staging + auto-.gitignore hygiene."""

from __future__ import annotations

import contextlib
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli  # noqa: E402
from agent_bus.firewall import stage_handoff  # noqa: E402
from agent_bus.paths import (  # noqa: E402
    detect_toplevel,
    detect_work_root,
    ensure_agent_bus_gitignored,
    handoff_dir,
)


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True,
    )


def _init_repo(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    (path / "seed.txt").write_text("seed\n", encoding="utf-8")
    _git(path, "add", ".")
    _git(path, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "seed")
    return path.resolve()


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self._cwd = os.getcwd()
        self.addCleanup(os.chdir, self._cwd)
        self.addCleanup(self.tmp.cleanup)


class GitignoreEnsureTests(_Case):
    def test_creates_file_and_is_idempotent(self) -> None:
        root = self.base / "repo"
        root.mkdir()
        self.assertTrue(ensure_agent_bus_gitignored(root))
        self.assertEqual((root / ".gitignore").read_text(encoding="utf-8"), ".agent-bus/\n")
        self.assertFalse(ensure_agent_bus_gitignored(root))
        self.assertEqual((root / ".gitignore").read_text(encoding="utf-8"), ".agent-bus/\n")

    def test_appends_preserving_existing_content(self) -> None:
        root = self.base / "repo2"
        root.mkdir()
        (root / ".gitignore").write_text("*.pyc", encoding="utf-8")  # no trailing newline
        self.assertTrue(ensure_agent_bus_gitignored(root))
        self.assertEqual(
            (root / ".gitignore").read_text(encoding="utf-8"), "*.pyc\n.agent-bus/\n",
        )

    def test_existing_entry_variants_untouched(self) -> None:
        for i, entry in enumerate((".agent-bus\n", ".agent-bus/\n", "  .agent-bus/  \n")):
            root = self.base / f"r{i}"
            root.mkdir()
            (root / ".gitignore").write_text(entry, encoding="utf-8")
            self.assertFalse(ensure_agent_bus_gitignored(root), entry)
            self.assertEqual((root / ".gitignore").read_text(encoding="utf-8"), entry)


class RootResolutionTests(_Case):
    def test_toplevel_from_subdir_and_non_repo(self) -> None:
        repo = _init_repo(self.base / "main")
        deep = repo / "src" / "deep"
        deep.mkdir(parents=True)
        self.assertEqual(detect_toplevel(deep), repo)
        self.assertEqual(detect_work_root(deep), repo)

        plain = self.base / "plain"
        plain.mkdir()
        self.assertIsNone(detect_toplevel(plain))
        self.assertEqual(detect_work_root(plain), plain.resolve())

    def test_linked_worktree_roots_at_its_own_toplevel(self) -> None:
        repo = _init_repo(self.base / "main2")
        wt = self.base / "lane-wt"
        _git(repo, "worktree", "add", "-q", str(wt))
        self.assertEqual(detect_toplevel(wt), wt.resolve())
        # toplevel .gitignore is the tracked main-repo-root file
        self.assertTrue(ensure_agent_bus_gitignored(wt))
        self.assertIn(".agent-bus/", (wt / ".gitignore").read_text(encoding="utf-8"))


class StageHandoffTests(_Case):
    def test_writes_exact_name_under_handoff_dir(self) -> None:
        root = self.base / "repo3"
        root.mkdir()
        dest = stage_handoff("review.md", b"report", root)
        self.assertEqual(dest, (root / ".agent-bus" / "handoff" / "review.md").resolve())
        self.assertEqual(dest.read_bytes(), b"report")
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o600)
        # overwrite in place (deterministic path is the point)
        self.assertEqual(stage_handoff("review.md", b"v2", root), dest)
        self.assertEqual(dest.read_bytes(), b"v2")
        self.assertEqual(handoff_dir(root), root / ".agent-bus" / "handoff")


class CliHandoffTests(_Case):
    def _cli(self, *argv: str) -> tuple[int, str, str]:
        import contextlib as _cl
        import io

        out, err = io.StringIO(), io.StringIO()
        with _cl.redirect_stdout(out), _cl.redirect_stderr(err):
            code = cli.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_stage_handoff_from_subdir_and_register_gitignores(self) -> None:
        repo = _init_repo(self.base / "cli-repo")
        deep = repo / "src" / "deep"
        deep.mkdir(parents=True)
        src = self.base / "in.md"
        src.write_text("payload\n", encoding="utf-8")
        bus = self.base / "bus"
        os.chdir(deep)
        code, out, err = self._cli(
            "--bus-dir", str(bus), "stage-artifact", "--handoff", "--from-file", str(src),
        )
        self.assertEqual(code, 0, err)
        dest = repo / ".agent-bus" / "handoff" / "in.md"
        self.assertEqual(Path(out.strip()), dest.resolve())
        self.assertEqual(dest.read_text(encoding="utf-8"), "payload\n")
        self.assertIn(".agent-bus/", (repo / ".gitignore").read_text(encoding="utf-8"))

        repo2 = _init_repo(self.base / "reg-repo")
        code, out, err = self._cli(
            "--bus-dir", str(bus), "--session", "pi:reg1", "register",
            "--project", "hp", "--cwd", str(repo2),
        )
        self.assertEqual(code, 0, err)
        self.assertIn(".agent-bus/", (repo2 / ".gitignore").read_text(encoding="utf-8"))

    def test_stage_handoff_outside_git_touches_no_gitignore(self) -> None:
        plain = self.base / "plain2"
        plain.mkdir()
        src = self.base / "x.txt"
        src.write_text("x", encoding="utf-8")
        os.chdir(plain)
        code, out, err = self._cli(
            "--bus-dir", str(self.base / "bus2"), "stage-artifact", "--handoff",
            "--from-file", str(src),
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(
            Path(out.strip()), (plain / ".agent-bus" / "handoff" / "x.txt").resolve(),
        )
        self.assertFalse((plain / ".gitignore").exists())


if __name__ == "__main__":
    unittest.main()
