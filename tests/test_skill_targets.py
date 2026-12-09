"""Temporary-home tests for skill-manager target discovery and updates."""

from __future__ import annotations

import errno
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager.catalog import parse_definition  # noqa: E402
from agent_bus.skill_manager.targets import TargetConflict, TargetError, discover_installations, install_skill, target_adapters  # noqa: E402


class SkillTargetTests(unittest.TestCase):
    def make_skill(self, path: Path, text: str) -> Path:
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(text, encoding="utf-8")
        return path

    def definition(self, skill_id: str = "sample-skill", targets=None):
        return parse_definition(
            {
                "schema_version": 1,
                "id": skill_id,
                "name": skill_id,
                "description": "A test skill.",
                "source": {"type": "local", "path": "~/source"},
                "targets": targets or ["agy", "claude", "opencode", "pi"],
            }
        )

    def test_user_roots_match_harness_conventions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            adapters = target_adapters(home)
        self.assertEqual(adapters["agy"].primary_root, home / ".gemini/config/skills")
        self.assertEqual(adapters["claude"].primary_root, home / ".claude/skills")
        self.assertEqual(adapters["pi"].primary_root, home / ".pi/agent/skills")
        self.assertEqual(adapters["opencode"].primary_root, home / ".config/opencode/skills")

    def test_project_scope_is_opt_in_and_confined_to_real_home_projects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            home = base / "home"
            home.mkdir()
            project = home / "repo"
            project.mkdir()
            source = self.make_skill(home / "source/sample-skill", "project skill\n")
            definition = self.definition(targets=["agy", "claude", "opencode", "pi"])
            user_adapters = target_adapters(home)
            project_adapters = target_adapters(home, project)
            self.assertEqual(user_adapters["pi"].primary_root, home / ".pi/agent/skills")
            self.assertEqual(project_adapters["pi"].primary_root, project / ".agents/skills")
            self.assertEqual(project_adapters["claude"].primary_root, project / ".claude/skills")
            installed = install_skill("pi", "sample-skill", source, home=home, project_root=project)
            default_discovery = discover_installations(definition, "pi", home=home)
            explicit_discovery = discover_installations(definition, "pi", home=home, project_root=project)
            outside = base / "outside"
            outside.mkdir()
            link = home / "linked-project"
            link.symlink_to(project, target_is_directory=True)
            linked_parent = home / "linked-parent"
            linked_parent.symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(TargetError, "under the user's home"):
                target_adapters(home, outside)
            with self.assertRaisesRegex(TargetError, "below the user's home"):
                target_adapters(home, home)
            with self.assertRaisesRegex(TargetError, "symlink"):
                target_adapters(home, link)
            with self.assertRaisesRegex(TargetError, "symlink"):
                target_adapters(home, linked_parent / "repo")
        self.assertEqual(installed.path, project / ".agents/skills/sample-skill")
        self.assertEqual(default_discovery, [])
        self.assertEqual([item.path for item in explicit_discovery], [installed.path])

    def test_discovers_preinstalled_shared_skill_for_pi_and_opencode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            shared = self.make_skill(home / ".agents/skills/sample-skill", "existing\n")
            definition = self.definition()
            pi = discover_installations(definition, "pi", home=home)
            opencode = discover_installations(definition, "opencode", home=home)
            claude = discover_installations(definition, "claude", home=home)
        self.assertEqual(pi[0].path, shared)
        self.assertEqual(opencode[0].path, shared)
        self.assertEqual(pi[0].origin, "shared")
        self.assertEqual(claude, [])

    def test_opencode_does_not_write_through_claude_skill_roots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            claude_skill = self.make_skill(home / ".claude/skills/sample-skill", "claude copy\n")
            found = discover_installations(self.definition(targets=["opencode"]), "opencode", home=home)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0].path, claude_skill)
        self.assertEqual(found[0].origin, "claude-skills-dir")
        self.assertFalse(found[0].writable)

    def test_discovers_plugin_owned_and_symlinked_skills_as_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            plugin_skill = self.make_skill(home / ".gemini/config/plugins/sample-plugin/skills/sample-skill", "plugin\n")
            definition = self.definition(targets=["agy"])
            installed = discover_installations(definition, "agy", home=home)

            source = self.make_skill(home / "canonical/sample-skill", "linked\n")
            link = home / ".pi/agent/skills/sample-skill"
            link.parent.mkdir(parents=True)
            link.symlink_to(source, target_is_directory=True)
            pi = discover_installations(self.definition(targets=["pi"]), "pi", home=home)
        self.assertTrue(any(item.path == plugin_skill and not item.writable for item in installed))
        self.assertEqual(len(pi), 1)
        self.assertTrue(pi[0].linked)
        self.assertFalse(pi[0].writable)

    def test_installs_then_detects_current_and_updates_only_after_approval(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "version one\n")
            first = install_skill("pi", "sample-skill", source, home=home)
            current = install_skill("pi", "sample-skill", source, home=home)
            (source / "SKILL.md").write_text("version two\n", encoding="utf-8")
            with self.assertRaises(TargetConflict):
                install_skill("pi", "sample-skill", source, home=home)
            updated = install_skill("pi", "sample-skill", source, home=home, replace_conflicts=True)
            content = (updated.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(first.action, "install")
        self.assertEqual(current.action, "current")
        self.assertEqual(updated.action, "update")
        self.assertEqual(content, "version two\n")

    def test_installed_source_omits_git_and_ds_store_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "source\n")
            (source / ".git").mkdir()
            (source / ".git/HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            (source / ".DS_Store").write_bytes(b"metadata")
            result = install_skill("pi", "sample-skill", source, home=home)
            git_exists = (result.path / ".git").exists()
            ds_store_exists = (result.path / ".DS_Store").exists()
        self.assertFalse(git_exists)
        self.assertFalse(ds_store_exists)

    def test_destination_race_after_staging_prevents_atomic_swap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = home / ".pi/agent/skills/sample-skill"
            with mock.patch(
                "agent_bus.skill_manager.targets._current_hash", side_effect=[None, "changed"]
            ):
                with self.assertRaisesRegex(TargetConflict, "destination changed after approval"):
                    install_skill("pi", "sample-skill", source, home=home, expected_hash=None)
            leftovers = list(target.parent.glob(".sample-skill.*"))
        self.assertFalse(target.exists())
        self.assertEqual(leftovers, [])

    def test_parent_symlink_swap_during_staging_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            home = base / "home"
            home.mkdir()
            outside = base / "outside"
            outside.mkdir()
            source = self.make_skill(home / "source/sample-skill", "source\n")
            target = home / ".pi/agent/skills/sample-skill"
            parent = target.parent
            original_copytree = shutil.copytree

            def swap_parent(src, dst, **kwargs):
                result = original_copytree(src, dst, **kwargs)
                moved = outside / "skills"
                parent.rename(moved)
                parent.symlink_to(moved, target_is_directory=True)
                return result

            with mock.patch("agent_bus.skill_manager.targets.shutil.copytree", side_effect=swap_parent):
                with self.assertRaisesRegex(TargetError, "symlink"):
                    install_skill("pi", "sample-skill", source, home=home, expected_hash=None)
        self.assertFalse((outside / "skills/sample-skill").exists())

    def test_refuses_symlink_destinations_and_unrecognized_roots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "source\n")
            target_root = home / ".pi/agent/skills"
            target_root.mkdir(parents=True)
            outside = self.make_skill(home / "outside/sample-skill", "outside\n")
            (target_root / "sample-skill").symlink_to(outside, target_is_directory=True)
            with self.assertRaises(TargetError):
                install_skill("pi", "sample-skill", source, home=home)
            custom_root = home / "custom"
            custom_root.mkdir()
            with self.assertRaisesRegex(TargetError, "supported skill root"):
                install_skill("pi", "sample-skill", source, home=home, destination=custom_root / "sample-skill")
            outside_content = (outside / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(outside_content, "outside\n")

    def test_discovers_outdated_full_plugin_as_installed_and_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            plugin = home / ".claude/plugins/cache/ecc/ecc/2.2.2"
            (plugin / ".claude-plugin").mkdir(parents=True)
            (plugin / ".claude-plugin/plugin.json").write_text(
                '{"name":"ecc","version":"2.2.2"}', encoding="utf-8"
            )
            definition = parse_definition(
                {
                    "schema_version": 1, "id": "ecc-rust-reviewer-plugin", "name": "ECC bundle",
                    "description": "Full plugin", "source": {
                        "type": "marketplace", "provider": "claude-code", "marketplace": "ecc",
                        "plugin": "ecc", "skill": "rust-reviewer", "version": "2.2.3",
                    }, "targets": ["claude"], "install_mode": "full-plugin",
                }
            )
            installed = discover_installations(definition, "claude", home=home)
        self.assertEqual(len(installed), 1)
        self.assertTrue(installed[0].full_plugin)
        self.assertFalse(installed[0].writable)
        self.assertEqual(installed[0].revision, "2.2.2")

    def test_unreadable_destination_cannot_be_replaced_even_with_approval(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = home / ".claude/skills/sample-skill"
            self.make_skill(target, "old\n")
            with mock.patch("agent_bus.skill_manager.targets._current_hash", return_value="unreadable"):
                with self.assertRaisesRegex(TargetConflict, "cannot be safely compared"):
                    install_skill(
                        "claude", "sample-skill", source, home=home, replace_conflicts=True,
                        expected_hash="unreadable",
                    )
            content = (target / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "old\n")

    def test_backup_cleanup_failure_is_reported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = home / ".claude/skills/sample-skill"
            self.make_skill(target, "old\n")
            actual_rmtree = shutil.rmtree

            def fail_backup(path, *args, **kwargs):
                if ".backup-" in Path(path).name:
                    raise OSError("injected cleanup failure")
                return actual_rmtree(path, *args, **kwargs)

            with mock.patch("agent_bus.skill_manager.targets.shutil.rmtree", side_effect=fail_backup):
                result = install_skill("claude", "sample-skill", source, home=home, replace_conflicts=True)
            content = (target / "SKILL.md").read_text(encoding="utf-8")
            backups = list(target.parent.glob(".sample-skill.backup-*"))
        self.assertEqual(result.action, "update")
        self.assertIn("could not remove backup", result.warning)
        self.assertEqual(content, "new\n")
        self.assertEqual(len(backups), 1)

    def test_backup_restore_runs_even_when_staging_cleanup_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = home / ".claude/skills/sample-skill"
            self.make_skill(target, "old\n")
            actual_replace = os.replace
            actual_rmtree = shutil.rmtree
            calls = 0

            def fail_swap_and_first_restore(src, dst):
                nonlocal calls
                calls += 1
                if calls in (2, 3):
                    raise OSError(errno.EACCES, "injected rename failure", str(src))
                return actual_replace(src, dst)

            def fail_staging_cleanup(path, *args, **kwargs):
                if ".stage-" in Path(path).name:
                    raise OSError(errno.EACCES, "injected staging cleanup failure", str(path))
                return actual_rmtree(path, *args, **kwargs)

            with (
                mock.patch("agent_bus.skill_manager.targets.os.replace", side_effect=fail_swap_and_first_restore),
                mock.patch("agent_bus.skill_manager.targets.shutil.rmtree", side_effect=fail_staging_cleanup),
            ):
                with self.assertRaisesRegex(TargetError, "injected rename failure") as raised:
                    install_skill("claude", "sample-skill", source, home=home, replace_conflicts=True)
            content = (target / "SKILL.md").read_text(encoding="utf-8")
            backups = list(target.parent.glob(".sample-skill.backup-*"))
        self.assertIn("could not restore backup", str(raised.exception))
        self.assertIn("could not remove staging directory", str(raised.exception))
        self.assertEqual(content, "old\n")
        self.assertEqual(backups, [])

    def test_cleanup_warning_does_not_swallow_keyboard_interrupt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            actual_rmtree = shutil.rmtree

            def interrupt_after_staging(source_path, staging, **kwargs):
                Path(staging).mkdir()
                raise KeyboardInterrupt("user cancelled")

            def fail_staging_cleanup(path, *args, **kwargs):
                if ".stage-" in Path(path).name:
                    raise OSError(errno.EACCES, "injected staging cleanup failure", str(path))
                return actual_rmtree(path, *args, **kwargs)

            with (
                mock.patch("agent_bus.skill_manager.targets.shutil.copytree", side_effect=interrupt_after_staging),
                mock.patch("agent_bus.skill_manager.targets.shutil.rmtree", side_effect=fail_staging_cleanup),
                mock.patch("agent_bus.skill_manager.targets.warnings.warn") as warn,
            ):
                with self.assertRaisesRegex(KeyboardInterrupt, "user cancelled"):
                    install_skill("pi", "sample-skill", source, home=home)
        warn.assert_called_once()
        self.assertIn("could not remove staging directory", warn.call_args.args[0])

    def test_keyboard_interrupt_after_backup_move_restores_backup_and_adds_note(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = self.make_skill(home / ".pi/agent/skills/sample-skill", "old\n")
            actual_replace = os.replace
            actual_rmtree = shutil.rmtree

            def interrupt_after_backup(src, dst):
                if Path(dst).name == "sample-skill" and ".stage-" in Path(src).name:
                    raise KeyboardInterrupt("user cancelled")
                return actual_replace(src, dst)

            def fail_staging_cleanup(path, *args, **kwargs):
                if ".stage-" in Path(path).name:
                    raise OSError(errno.EACCES, "injected staging cleanup failure", str(path))
                return actual_rmtree(path, *args, **kwargs)

            with (
                mock.patch("agent_bus.skill_manager.targets.os.replace", side_effect=interrupt_after_backup),
                mock.patch("agent_bus.skill_manager.targets.shutil.rmtree", side_effect=fail_staging_cleanup),
                mock.patch("agent_bus.skill_manager.targets.warnings.warn") as warn,
            ):
                with self.assertRaises(KeyboardInterrupt) as raised:
                    install_skill("pi", "sample-skill", source, home=home, replace_conflicts=True)
            content = (target / "SKILL.md").read_text(encoding="utf-8")
            backups = list(target.parent.glob(".sample-skill.backup-*"))
        self.assertEqual(content, "old\n")
        self.assertEqual(backups, [])
        warn.assert_called_once()
        notes = getattr(raised.exception, "__notes__", [])
        self.assertTrue(any("could not remove staging directory" in note for note in notes))

    def test_failed_atomic_swap_restores_existing_skill(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample-skill", "new\n")
            target = home / ".claude/skills/sample-skill"
            self.make_skill(target, "old\n")
            actual_replace = os.replace
            calls = 0

            def fail_second_replace(src, dst):
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OSError("injected rename failure")
                return actual_replace(src, dst)

            with mock.patch("agent_bus.skill_manager.targets.os.replace", side_effect=fail_second_replace):
                with self.assertRaisesRegex(OSError, "injected rename failure"):
                    install_skill("claude", "sample-skill", source, home=home, replace_conflicts=True)
            content = (target / "SKILL.md").read_text(encoding="utf-8")
            leftovers = list(target.parent.glob(".sample-skill.backup-*"))
        self.assertEqual(content, "old\n")
        self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
