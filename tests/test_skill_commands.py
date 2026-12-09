"""Fake-command tests for the skill-manager subprocess boundary."""

from __future__ import annotations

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

from agent_bus.skill_manager import commands  # noqa: E402


class SkillCommandTests(unittest.TestCase):
    def make_stage(self, parent: Path) -> Path:
        root = parent / "skill-manager-test"
        root.mkdir()
        for name in ("home", "tmp", "empty-template", "npm"):
            (root / name).mkdir()
        return root.resolve(strict=True)

    def make_executable(self, path: Path, body: str) -> Path:
        path.write_text(f"#!{sys.executable}\n{body}\n", encoding="utf-8")
        path.chmod(0o700)
        return path

    def test_git_fetch_uses_exact_commit_and_blocks_redirects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            (root / "git").mkdir()
            spec = commands._build_git_fetch(("a" * 40, str(root)))
        self.assertIn("http.followRedirects=false", spec.arguments)
        self.assertIn("--depth=1", spec.arguments)
        self.assertIn("a" * 40, spec.arguments)
        self.assertEqual(spec.environment["GIT_ALLOW_PROTOCOL"], "https")
        self.assertTrue(commands._COMMANDS["git-fetch"].network)

    def test_git_commands_reject_mutable_refs_and_non_https_sources(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            (root / "git").mkdir()
            with self.assertRaisesRegex(ValueError, "full 40- or 64-character commit SHA"):
                commands._build_git_fetch(("main", str(root)))
            with self.assertRaisesRegex(ValueError, "HTTPS URL"):
                commands._build_git_remote(("git@github.com:owner/repo.git", str(root)))

    def test_npm_pack_is_pinned_and_disables_lifecycle_scripts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            spec = commands._build_npm_pack(("@scope/skill-pack", "1.2.3", str(root)))
        self.assertIn("--ignore-scripts", spec.arguments)
        self.assertIn("@scope/skill-pack@1.2.3", spec.arguments)
        self.assertEqual(spec.environment["npm_config_ignore_scripts"], "true")
        self.assertEqual(spec.environment["HOME"], str(root / "home"))
        self.assertTrue(commands._COMMANDS["npm-pack"].network)

    def test_skills_cli_is_copied_into_isolated_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            spec = commands._build_skills_add(("https://example.invalid/repo.git", "sample-skill", "claude", str(root)))
        self.assertIn("--copy", spec.arguments)
        self.assertIn("--yes", spec.arguments)
        self.assertEqual(spec.environment["HOME"], str(root / "home"))
        self.assertEqual(spec.environment["CLAUDE_CONFIG_DIR"], str(root / "home" / ".claude"))
        self.assertEqual(spec.environment["DISABLE_TELEMETRY"], "1")

    def test_preview_is_confirmed_and_fake_command_gets_isolated_environment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            fake = self.make_executable(
                Path(tmp) / "fake-npm",
                "import json, os, sys; print(json.dumps({'argv': sys.argv[1:], 'home': os.environ['HOME'], 'cwd': os.getcwd()}))",
            )
            previews = []
            with mock.patch.object(commands.shutil, "which", return_value=str(fake)):
                result = commands.run_command(
                    "npm-pack",
                    ("sample-pack", "1.2.3", str(root)),
                    confirm=lambda preview: previews.append(preview) or True,
                )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["home"], str(root / "home"))
        self.assertEqual(result.cwd, str(root))
        preview = previews[0]
        self.assertEqual(preview.cwd, str(root))
        self.assertIn(("HOME", str(root / "home")), preview.environment)
        effective_path = dict(preview.environment)["PATH"]
        self.assertEqual(effective_path.split(os.pathsep)[0], str(Path(preview.argv[0]).parent))
        rendered = commands.format_preview(preview)
        self.assertIn(f"env PATH={effective_path}", rendered)
        self.assertIn("cwd: ", rendered)
        self.assertIn("network: yes", rendered)

    def test_declined_operation_never_starts_process(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            fake = self.make_executable(Path(tmp) / "fake-npm", "raise SystemExit('ran')")
            with mock.patch.object(commands.shutil, "which", return_value=str(fake)), mock.patch.object(
                commands, "_capture_process", side_effect=AssertionError("process started after decline")
            ):
                with self.assertRaises(commands.OperationDeclined):
                    commands.run_command("npm-pack", ("sample-pack", "1.2.3", str(root)), confirm=lambda _: False)

    def test_symlinked_npm_shebang_finds_node_outside_default_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            npm_bin = Path(tmp) / "npm-bin"
            npm_source = Path(tmp) / "npm-source"
            node_bin = Path(tmp) / "node-bin"
            for directory in (npm_bin, npm_source, node_bin):
                directory.mkdir()
            npm_real = npm_source / "npm-cli.js"
            npm_real.write_text(
                "#!/usr/bin/env node\nimport json, os; print(json.dumps({'home': os.environ['HOME']}))\n",
                encoding="utf-8",
            )
            npm_real.chmod(0o700)
            npm_shim = npm_bin / "npm"
            npm_shim.symlink_to(npm_real)
            node = self.make_executable(
                node_bin / "node", "import runpy, sys; runpy.run_path(sys.argv[1], run_name='__main__')"
            )
            located = {"npm": str(npm_shim), "node": str(node)}
            with mock.patch.object(
                commands.shutil, "which", side_effect=lambda name, path=None: located.get(name)
            ):
                result = commands.run_command(
                    "npm-pack", ("sample-pack", "1.2.3", str(root)), confirm=lambda _: True
                )
        self.assertEqual(json.loads(result.stdout)["home"], str(root / "home"))

    def test_child_path_keeps_symlinked_shims_and_runtime_dependencies(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skills_bin = root / "skills-bin"
            node_shim_bin = root / "node-shims"
            node_real_bin = root / "node-real-bin"
            git_bin = root / "git-real-bin"
            for directory in (skills_bin, node_shim_bin, node_real_bin, git_bin):
                directory.mkdir()
            skills = self.make_executable(skills_bin / "skills", "pass")
            node = self.make_executable(node_real_bin / "node", "pass")
            git = self.make_executable(git_bin / "git", "pass")
            node_shim = node_shim_bin / "node"
            node_shim.symlink_to(node)
            located = {"node": str(node_shim), "git": str(git)}
            with mock.patch.object(
                commands.shutil, "which", side_effect=lambda name, path=None: located.get(name)
            ):
                env = commands._child_environment({}, str(skills), "skills-add")
            paths = env["PATH"].split(os.pathsep)
            self.assertTrue(node_shim.is_symlink())
        self.assertEqual(paths[0], str(skills_bin))
        self.assertIn(str(node_shim_bin), paths)
        self.assertNotIn(str(node_real_bin), paths)
        self.assertIn(str(git_bin), paths)
        self.assertTrue(set(os.defpath.split(os.pathsep)).issubset(paths))

    def test_absolute_path_entry_resolves_the_previewed_executable(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            caller = Path(tmp) / "caller"
            caller.mkdir()
            root = self.make_stage(Path(tmp))
            fake = self.make_executable(caller / "npm", "print('absolute PATH binary')")
            previews = []
            with mock.patch.dict(os.environ, {"PATH": str(caller)}):
                result = commands.run_command(
                    "npm-pack", ("sample-pack", "1.2.3", str(root)),
                    confirm=lambda preview: previews.append(preview) or True,
                )
            preview = previews[0]
        self.assertEqual(result.stdout.strip(), "absolute PATH binary")
        self.assertEqual(result.argv[0], str(fake))
        self.assertEqual(dict(preview.environment)["PATH"].split(os.pathsep)[0], str(caller))

    def test_relative_path_entries_are_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            caller = Path(tmp) / "caller"
            caller.mkdir()
            root = self.make_stage(Path(tmp))
            self.make_executable(caller / "npm", "raise SystemExit('must not run')")
            fallback = Path(tmp) / "empty-path"
            fallback.mkdir()
            original_cwd = Path.cwd()
            os.chdir(caller)
            try:
                with mock.patch.dict(os.environ, {"PATH": "."}), mock.patch.object(
                    commands.os, "defpath", str(fallback)
                ):
                    with self.assertRaisesRegex(commands.CommandUnavailable, "not found"):
                        commands.run_command(
                            "npm-pack", ("sample-pack", "1.2.3", str(root)), confirm=lambda _: True
                        )
            finally:
                os.chdir(original_cwd)

    def test_timeout_and_output_limit_are_bounded(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            sleeper = self.make_executable(Path(tmp) / "fake-sleep", "import time; time.sleep(5)")
            with mock.patch.object(commands.shutil, "which", return_value=str(sleeper)):
                started = time.monotonic()
                with self.assertRaises(commands.CommandTimedOut):
                    commands.run_command(
                        "npm-pack", ("sample-pack", "1.2.3", str(root)), confirm=lambda _: True, timeout_s=1
                    )
                self.assertLess(time.monotonic() - started, 3)

            noisy = self.make_executable(Path(tmp) / "fake-noisy", "print('x' * 100000)")
            with mock.patch.object(commands.shutil, "which", return_value=str(noisy)), mock.patch.object(
                commands, "_MAX_OUTPUT_BYTES", 1024
            ):
                with self.assertRaises(commands.CommandOutputTooLarge):
                    commands.run_command("npm-pack", ("sample-pack", "1.2.3", str(root)), confirm=lambda _: True)

    def test_unallowlisted_command_and_bad_timeout_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "unknown skill-manager command"):
            commands.run_command("shell", (), confirm=lambda _: True)
        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_stage(Path(tmp))
            with self.assertRaisesRegex(ValueError, "timeout_s"):
                commands.run_command("npm-pack", ("pkg", "1.2.3", str(root)), confirm=lambda _: True, timeout_s=301)


if __name__ == "__main__":
    unittest.main()
