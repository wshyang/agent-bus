"""Repo-rooted .agent-bus/handoff discipline (agy proposal repo-handoff-artifact-discipline).

Covers: main-repo staging, linked-worktree -> main root, already-ignored no-op,
--local-exclude, non-Git fallback, symlink refusal, handoff-path, --tmp fallback,
/tmp rejection by default vs AGENT_BUS_STRICT_HANDOFF=0 opt-out, Context Pack bundling.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli  # noqa: E402
from agent_bus.context_packs import create_context_pack  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import FirewallError, check_artifact_discipline  # noqa: E402
from agent_bus.messaging import register_session  # noqa: E402
from agent_bus.paths import artifacts_dir, bus_root, context_packs_dir, ensure_gitignored  # noqa: E402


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
        self.bus = self.base / "bus"
        self._cwd = os.getcwd()
        self.addCleanup(os.chdir, self._cwd)
        self.addCleanup(self.tmp.cleanup)

    def _cli(self, *argv: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(["--bus-dir", str(self.bus), *argv])
        return code, out.getvalue(), err.getvalue()

    def _src(self, name: str = "report.md", text: str = "payload\n") -> Path:
        src = self.base / name
        src.write_text(text, encoding="utf-8")
        return src


class StagingTests(_Case):
    def test_main_repo_staging_and_gitignore(self) -> None:
        repo = _init_repo(self.base / "main")
        os.chdir(repo)
        code, out, err = self._cli(
            "--json", "stage-artifact", "--from-file", str(self._src()),
        )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        dest = Path(payload["path"])
        self.assertEqual(dest.parent, repo / ".agent-bus" / "handoff")
        self.assertTrue(dest.name.endswith("_report.md"), dest.name)
        self.assertEqual(dest.read_text(encoding="utf-8"), "payload\n")
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o600)
        self.assertTrue(payload["gitignore_updated"])
        self.assertIn(".agent-bus/", (repo / ".gitignore").read_text(encoding="utf-8"))
        self.assertIn("gitignore_updated", err)  # notice on stderr too

    def test_linked_worktree_resolves_to_main_root(self) -> None:
        repo = _init_repo(self.base / "main2")
        wt = self.base / "lane-wt"
        _git(repo, "worktree", "add", "-q", str(wt))
        os.chdir(wt)
        code, out, err = self._cli("stage-artifact", "--from-file", str(self._src("r.md")))
        self.assertEqual(code, 0, err)
        dest = Path(out.strip())
        self.assertEqual(dest.parent, repo / ".agent-bus" / "handoff")
        self.assertTrue(dest.exists())
        self.assertFalse((wt / ".agent-bus").exists())
        self.assertIn(".agent-bus/", (repo / ".gitignore").read_text(encoding="utf-8"))

    def test_already_ignored_is_noop(self) -> None:
        repo = _init_repo(self.base / "main3")
        (repo / ".gitignore").write_text(".agent-bus/\n", encoding="utf-8")
        os.chdir(repo)
        code, out, err = self._cli(
            "--json", "stage-artifact", "--from-file", str(self._src("x.md")),
        )
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["gitignore_updated"])
        self.assertEqual((repo / ".gitignore").read_text(encoding="utf-8"), ".agent-bus/\n")
        self.assertNotIn("gitignore_updated", err)

    def test_local_exclude_writes_info_exclude(self) -> None:
        repo = _init_repo(self.base / "main4")
        os.chdir(repo)
        code, out, err = self._cli(
            "--json", "stage-artifact", "--local-exclude", "--from-file", str(self._src("y.md")),
        )
        self.assertEqual(code, 0, err)
        self.assertTrue(json.loads(out)["gitignore_updated"])
        self.assertFalse((repo / ".gitignore").exists())
        self.assertIn(".agent-bus/", (repo / ".git" / "info" / "exclude").read_text(encoding="utf-8"))
        # second run: check-ignore now sees it -> no-op
        self.assertFalse(ensure_gitignored(repo, ".agent-bus/", local_exclude=True))

    def test_non_git_fallback_to_cwd(self) -> None:
        plain = self.base / "plain"
        plain.mkdir()
        os.chdir(plain)
        code, out, err = self._cli("stage-artifact", "--from-file", str(self._src("z.md")))
        self.assertEqual(code, 0, err)
        dest = Path(out.strip())
        self.assertEqual(dest.parent, plain / ".agent-bus" / "handoff")
        self.assertFalse((plain / ".gitignore").exists())

    def test_tmp_fallback_uses_bus_artifacts(self) -> None:
        repo = _init_repo(self.base / "main5")
        os.chdir(repo)
        code, out, err = self._cli("--tmp", "stage-artifact", "--from-file", str(self._src("t.md"))) \
            if False else self._cli("stage-artifact", "--tmp", "--from-file", str(self._src("t.md")))
        self.assertEqual(code, 0, err)
        dest = Path(out.strip())
        self.assertEqual(dest.parent, artifacts_dir(self.bus).resolve())
        self.assertFalse((repo / ".agent-bus").exists())

    def test_symlinked_handoff_dir_refused(self) -> None:
        repo = _init_repo(self.base / "main6")
        evil = self.base / "evil"
        evil.mkdir()
        (repo / ".agent-bus").symlink_to(evil, target_is_directory=True)
        os.chdir(repo)
        code, out, err = self._cli("stage-artifact", "--from-file", str(self._src("s.md")))
        self.assertNotEqual(code, 0)
        self.assertEqual(list(evil.iterdir()), [])

    def test_symlinked_gitignore_refused(self) -> None:
        repo = _init_repo(self.base / "main7")
        target = self.base / "elsewhere-ignore"
        target.write_text("", encoding="utf-8")
        (repo / ".gitignore").symlink_to(target)
        os.chdir(repo)
        code, out, err = self._cli("stage-artifact", "--from-file", str(self._src("g.md")))
        self.assertNotEqual(code, 0)
        self.assertEqual(target.read_text(encoding="utf-8"), "")


class HandoffPathTests(_Case):
    def test_reserves_path_and_ensures_gitignore(self) -> None:
        repo = _init_repo(self.base / "hp")
        os.chdir(repo)
        code, out, err = self._cli("--json", "handoff-path", "review-findings.md")
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        dest = Path(payload["path"])
        self.assertEqual(dest.parent, repo / ".agent-bus" / "handoff")
        self.assertTrue(dest.name.endswith("_review-findings.md"), dest.name)
        self.assertTrue(payload["gitignore_updated"])
        dest.write_text("direct write\n", encoding="utf-8")  # agent writes directly
        self.assertEqual(dest.read_text(encoding="utf-8"), "direct write\n")


class DisciplineTests(_Case):
    def test_check_artifact_discipline_unit(self) -> None:
        self.assertEqual(check_artifact_discipline(["/repo/.agent-bus/handoff/x.md"]), [])
        self.assertEqual(check_artifact_discipline(["/repo/docs/openapi.json"]), [])
        # bus-staged --tmp fallback artifacts stay attachable
        self.assertEqual(
            check_artifact_discipline([str(bus_root() / "artifacts" / "1_a.log")]), [],
        )
        # enforcement is the DEFAULT: /tmp outside handoff raises without any env
        with self.assertRaises(FirewallError) as cm:
            check_artifact_discipline(["/tmp/raw.log"])
        self.assertEqual(cm.exception.code, "ARTIFACT_OUTSIDE_HANDOFF")
        with self.assertRaises(FirewallError):
            check_artifact_discipline(["/private/tmp/raw.log"], strict=True)
        # opt-out: AGENT_BUS_STRICT_HANDOFF=0 (or strict=False) warns instead
        with mock.patch.dict(os.environ, {"AGENT_BUS_STRICT_HANDOFF": "0"}):
            warns = check_artifact_discipline(["/tmp/raw.log"])
        self.assertEqual(len(warns), 1)
        self.assertIn(".agent-bus/handoff", warns[0])
        self.assertEqual(len(check_artifact_discipline(["/tmp/raw.log"], strict=False)), 1)

    def _register_pair(self) -> None:
        conn = open_db(self.bus)
        try:
            for sid in ("pi:sender1", "pi:dep1"):
                register_session(
                    conn, session_id=sid, project="hd", cwd=str(self.base),
                    pid=os.getpid(), root=self.bus,
                )
        finally:
            conn.close()

    def test_cli_send_rejects_tmp_by_default_and_warns_when_opted_out(self) -> None:
        self._register_pair()
        raw = Path("/tmp/agent-bus-hd-raw.log")
        raw.write_text("raw\n", encoding="utf-8")
        self.addCleanup(raw.unlink, missing_ok=True)
        send_argv = (
            "--session", "pi:sender1", "send",
            "--to", "pi:dep1", "--kind", "query", "--subject", "Log", "--project", "hd",
            "--body", "see log", "--artifact", str(raw),
        )
        # default: enforcement on -> exit 2, nothing stored
        code, out, err = self._cli(*send_argv)
        self.assertEqual(code, 2)
        self.assertIn("ARTIFACT_OUTSIDE_HANDOFF", err)

        # opt-out: env=0 downgrades to a stderr warning and delivers
        with mock.patch.dict(os.environ, {"AGENT_BUS_STRICT_HANDOFF": "0"}):
            code, out, err = self._cli(*send_argv)
        self.assertEqual(code, 0, err)
        self.assertIn("[HANDOFF]", err)
        self.assertIn(".agent-bus/handoff", err)

    def test_cli_tmp_roundtrip_with_explicit_bus_dir(self) -> None:
        # Regression: stage-artifact --tmp stages under the explicit --bus-dir
        # root; send must exempt that root's artifacts dir (root-aware check),
        # not just the default bus_root().
        self._register_pair()
        code, out, err = self._cli("stage-artifact", "--tmp", "--from-file", str(self._src("rt.md")))
        self.assertEqual(code, 0, err)
        staged = Path(out.strip())
        self.assertEqual(staged.parent, artifacts_dir(self.bus).resolve())
        # unit level: exempt with the explicit root, rejected against the default root
        with mock.patch.dict(os.environ, {"AGENT_BUS_DIR": "", "AGENT_BUS_STRICT_HANDOFF": "1"}):
            self.assertEqual(check_artifact_discipline([str(staged)], root=self.bus), [])
            # root-specific exemption (deterministic paths under /private/tmp;
            # the staged path above may live outside /tmp on some platforms)
            fake_root = Path("/private/tmp/ab-fake-bus-root")
            fake_art = str(fake_root / "artifacts" / "x.log")
            self.assertEqual(check_artifact_discipline([fake_art], root=fake_root), [])
            with self.assertRaises(FirewallError):
                check_artifact_discipline([fake_art])
        # CLI round-trip: same explicit --bus-dir stages and sends cleanly
        code, out, err = self._cli(
            "--session", "pi:sender1", "send",
            "--to", "pi:dep1", "--kind", "query", "--subject", "RT", "--project", "hd",
            "--body", "see attached", "--artifact", str(staged),
        )
        self.assertEqual(code, 0, err)
        self.assertNotIn("ARTIFACT_OUTSIDE_HANDOFF", err)


class ContextPackTests(_Case):
    def test_handoff_file_bundles_into_context_pack(self) -> None:
        repo = _init_repo(self.base / "cp")
        os.chdir(repo)
        code, out, err = self._cli("stage-artifact", "--from-file", str(self._src("pack.md", "pack body\n")))
        self.assertEqual(code, 0, err)
        staged = Path(out.strip())

        conn = open_db(self.bus)
        try:
            register_session(
                conn, session_id="pi:cp1", project="hd", cwd=str(repo),
                pid=os.getpid(), root=self.bus,
            )
            rec = create_context_pack(
                conn, creator_session="pi:cp1", name="hd-pack", summary="s",
                project="hd", artifacts=[str(staged)], root=self.bus,
            )
        finally:
            conn.close()
        self.assertEqual(len(rec["artifacts"]), 1)
        bundled_path = Path(rec["artifacts"][0])
        self.assertTrue(bundled_path.exists())
        self.assertEqual(bundled_path.read_text(encoding="utf-8"), "pack body\n")
        self.assertTrue(str(bundled_path).startswith(str(context_packs_dir(self.bus))))


if __name__ == "__main__":
    unittest.main()
