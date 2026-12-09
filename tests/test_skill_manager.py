"""Integration tests for selection, preview planning, and safe application."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager import manager as manager_module  # noqa: E402
from agent_bus.skill_manager.catalog import parse_definition  # noqa: E402
from agent_bus.skill_manager.manager import apply_plan, build_plan, discover_pairs  # noqa: E402
from agent_bus.skill_manager.sources import SourceError, tree_sha256  # noqa: E402
from agent_bus.skill_manager.state import StateStore  # noqa: E402
from agent_bus.skill_manager.targets import InstallResult  # noqa: E402


class SkillManagerTests(unittest.TestCase):
    def make_skill(self, path: Path, content: str) -> Path:
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(content, encoding="utf-8")
        return path

    def definition(self, skill_id: str, source_path: Path, targets=None):
        return parse_definition(
            {
                "schema_version": 1,
                "id": skill_id,
                "name": skill_id,
                "description": f"Definition for {skill_id}",
                "source": {"type": "local", "path": str(source_path)},
                "targets": targets or ["pi"],
            }
        )

    def apply(self, plan, home: Path, state: StateStore, *, conflict=True, write=True):
        return apply_plan(
            plan,
            home=home,
            state_store=state,
            confirm_command=lambda _: True,
            confirm_write=lambda *_: write,
            confirm_conflict=lambda *_: conflict,
        )

    def test_installed_pairs_start_checked_and_missing_pairs_unchecked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "content\n")
            (home / ".pi/agent/skills").mkdir(parents=True)
            self.make_skill(home / ".pi/agent/skills/sample", "old content\n")
            definitions = [self.definition("sample", source, ["pi", "claude"])]
            pairs = discover_pairs(definitions, home=home)
        self.assertEqual([(pair.target, pair.selected) for pair in pairs], [("claude", False), ("pi", True)])

    def test_apply_installs_and_records_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "version one\n")
            definition = self.definition("sample", source)
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            state = StateStore(home, home / "state").load()
            plan = build_plan(pairs, home=home)
            results = self.apply(plan, home, state)
            destination = home / ".pi/agent/skills/sample"
            content = (destination / "SKILL.md").read_text(encoding="utf-8")
            record = StateStore(home, home / "state").load().get("pi", "sample", destination)
        self.assertEqual(results[0].action, "install")
        self.assertEqual(content, "version one\n")
        self.assertIsNotNone(record)

    def test_managed_update_is_safe_but_untracked_conflict_requires_approval(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "version one\n")
            definition = self.definition("sample", source)
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            state = StateStore(home, home / "state").load()
            self.apply(build_plan(pairs, home=home), home, state)

            (source / "SKILL.md").write_text("version two\n", encoding="utf-8")
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            safe_update = self.apply(build_plan(pairs, home=home), home, StateStore(home, home / "state"), conflict=False)
            destination = home / ".pi/agent/skills/sample"
            content = (destination / "SKILL.md").read_text(encoding="utf-8")

            (destination / "SKILL.md").write_text("user edit\n", encoding="utf-8")
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            declined = self.apply(build_plan(pairs, home=home), home, StateStore(home, home / "state"), conflict=False)
            preserved = (destination / "SKILL.md").read_text(encoding="utf-8")
            accepted = self.apply(build_plan(pairs, home=home), home, StateStore(home, home / "state"), conflict=True)
            final = (destination / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(safe_update[0].action, "update")
        self.assertEqual(content, "version two\n")
        self.assertEqual(declined[0].action, "conflict")
        self.assertEqual(preserved, "user edit\n")
        self.assertEqual(accepted[0].action, "update")
        self.assertEqual(final, "version two\n")

    def test_shared_destination_with_harness_specific_sources_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            pi_source = self.make_skill(home / "source/pi", "pi variant\n")
            oc_source = self.make_skill(home / "source/opencode", "opencode variant\n")
            shared = self.make_skill(home / ".agents/skills/sample", "pi variant\n")
            definition = parse_definition(
                {
                    "schema_version": 1, "id": "sample", "name": "sample", "description": "test",
                    "source": {"type": "local", "path": str(pi_source)}, "targets": ["pi", "opencode"],
                    "target_sources": {"opencode": {"type": "local", "path": str(oc_source)}},
                }
            )
            pairs = discover_pairs([definition], home=home)
            self.assertEqual(len(pairs), 2)
            plan = build_plan(pairs, home=home)
            self.assertEqual([entry.action for entry in plan], ["conflict", "conflict"])
            results = self.apply(plan, home, StateStore(home, home / "state"))
            content = (shared / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual([result.action for result in results], ["conflict", "conflict"])
        self.assertEqual(content, "pi variant\n")

    def test_backup_cleanup_warning_reaches_apply_result(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "new\n")
            destination = self.make_skill(home / ".pi/agent/skills/sample", "old\n")
            definition = self.definition("sample", source)
            plan = build_plan(discover_pairs([definition], home=home), home=home)
            with mock.patch(
                "agent_bus.skill_manager.manager.install_skill",
                return_value=InstallResult("update", destination, "a" * 64, "backup retained"),
            ):
                results = self.apply(plan, home, StateStore(home, home / "state"))
        self.assertEqual(results[0].action, "update")
        self.assertIn("warning: backup retained", results[0].message)

    def test_read_only_plugin_and_full_plugin_are_not_mutated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/rust-patterns", "skill\n")
            plugin_skill = self.make_skill(home / ".gemini/config/plugins/ecc/skills/rust-patterns", "plugin copy\n")
            definition = self.definition("rust-patterns", source, ["agy"])
            pairs = discover_pairs([definition], home=home)
            self.assertTrue(pairs[0].selected)
            plan = build_plan(pairs, home=home)
            results = self.apply(plan, home, StateStore(home, home / "state"))
            content = (plugin_skill / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(results[0].action, "read-only")
        self.assertEqual(content, "plugin copy\n")

    def test_project_scope_uses_project_destination_only_when_requested(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / "repo"
            project.mkdir()
            source = self.make_skill(home / "source/sample", "project skill\n")
            definition = self.definition("sample", source)
            user_pair = discover_pairs([definition], home=home)[0]
            user_pair.selected = True
            project_pair = discover_pairs([definition], home=home, project_root=project)[0]
            project_pair.selected = True
            self.assertNotEqual(build_plan([user_pair], home=home)[0].destinations[0], build_plan([project_pair], home=home, project_root=project)[0].destinations[0])
            state = StateStore(home, home / "state").load()
            results = apply_plan(
                build_plan([project_pair], home=home, project_root=project),
                home=home, state_store=state, project_root=project,
                confirm_command=lambda _: True, confirm_write=lambda *_: True, confirm_conflict=lambda *_: True,
            )
            content = (project / ".agents/skills/sample/SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(results[0].action, "install")
        self.assertEqual(content, "project skill\n")

    def test_apply_rejects_a_destination_reached_through_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            outside = home / "outside"
            outside.mkdir()
            (home / ".pi").mkdir()
            (home / ".pi/agent").symlink_to(outside, target_is_directory=True)
            source = self.make_skill(home / "source/sample", "do not write outside\n")
            definition = self.definition("sample", source)
            pair = discover_pairs([definition], home=home)[0]
            pair.selected = True
            results = self.apply(build_plan([pair], home=home), home, StateStore(home, home / "state"))
        self.assertEqual(results[0].action, "failed")
        self.assertFalse((outside / "skills/sample").exists())

    def test_unreadable_shared_destination_fails_closed_without_replacement(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "source\n")
            shared = self.make_skill(home / ".agents/skills/sample", "existing\n")
            definition = self.definition("sample", source, ["pi", "opencode"])
            plan = build_plan(discover_pairs([definition], home=home), home=home)
            prompts = []
            with (
                mock.patch(
                    "agent_bus.skill_manager.manager._path_hash", side_effect=SourceError("destination unreadable")
                ),
                mock.patch("agent_bus.skill_manager.manager.materialize_source") as materialize,
            ):
                results = apply_plan(
                    plan, home=home, state_store=StateStore(home, home / "state"),
                    confirm_command=lambda _: True, confirm_write=lambda *_: True,
                    confirm_conflict=lambda *args: prompts.append(args) or True,
                )
            content = (shared / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual([result.action for result in results], ["failed", "failed"])
        self.assertFalse(materialize.called)
        self.assertEqual(prompts, [])
        self.assertEqual(content, "existing\n")

    @unittest.skipUnless(
        os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() != 0,
        "requires non-root POSIX directory permissions",
    )
    def test_unreadable_nested_destination_fails_before_prompt_or_acquisition(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "replacement\n")
            destination = self.make_skill(home / ".pi/agent/skills/sample", "existing\n")
            private = destination / "private"
            private.mkdir()
            (private / "notes.txt").write_text("private\n", encoding="utf-8")
            private.chmod(0)
            definition = self.definition("sample", source)
            plan = build_plan(discover_pairs([definition], home=home), home=home)
            prompts = []
            try:
                with mock.patch("agent_bus.skill_manager.manager.materialize_source") as materialize:
                    results = apply_plan(
                        plan, home=home, state_store=StateStore(home, home / "state"),
                        confirm_command=lambda _: True, confirm_write=lambda *_: True,
                        confirm_conflict=lambda *args: prompts.append(args) or True,
                    )
                self.assertEqual([result.action for result in results], ["failed"])
                self.assertFalse(materialize.called)
                self.assertEqual(prompts, [])
                self.assertEqual((destination / "SKILL.md").read_text(encoding="utf-8"), "existing\n")
            finally:
                private.chmod(0o700)

    def test_ignored_metadata_in_destination_requires_conflict_approval(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            state_path = home / "state"
            source = self.make_skill(home / "source/sample", "source\n")
            definition = self.definition("sample", source)
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            first = self.apply(build_plan(pairs, home=home), home, StateStore(home, state_path))
            destination = home / ".pi/agent/skills/sample"
            git_dir = destination / ".git"
            git_dir.mkdir()
            (git_dir / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            private = git_dir / "private"
            private.mkdir()
            (private / "notes.txt").write_text("unreadable metadata\n", encoding="utf-8")
            private.chmod(0)
            (destination / ".DS_Store").write_bytes(b"metadata")

            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            prompts = []
            try:
                results = apply_plan(
                    build_plan(pairs, home=home), home=home,
                    state_store=StateStore(home, state_path),
                    confirm_command=lambda _: True, confirm_write=lambda *_: True,
                    confirm_conflict=lambda *args: prompts.append(args) or False,
                )
            finally:
                private.chmod(0o700)
            git_head = (git_dir / "HEAD").read_text(encoding="utf-8")
            ds_store = (destination / ".DS_Store").read_bytes()
        self.assertEqual(first[0].action, "install")
        self.assertEqual(results[0].action, "conflict")
        self.assertEqual(len(prompts), 1)
        self.assertEqual(git_head, "ref: refs/heads/main\n")
        self.assertEqual(ds_store, b"metadata")

    def test_state_record_uses_verified_install_digest_without_rehash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "source\n")
            digest = tree_sha256(source)
            definition = self.definition("sample", source)
            pairs = discover_pairs([definition], home=home)
            pairs[0].selected = True
            destination = home / ".pi/agent/skills/sample"
            state = StateStore(home, home / "state")
            installed_digest = "b" * 64
            installed = InstallResult("install", destination, installed_digest)
            with (
                mock.patch(
                    "agent_bus.skill_manager.manager.tree_sha256",
                    side_effect=[digest, SourceError("unavailable after install")],
                ) as hash_source,
                mock.patch("agent_bus.skill_manager.manager.install_skill", return_value=installed),
            ):
                results = self.apply(build_plan(pairs, home=home), home, state)
            record = state.load().get("pi", "sample", destination)
        self.assertEqual(results[0].action, "install")
        self.assertEqual(hash_source.call_count, 1)
        self.assertEqual(record.content_sha256, installed_digest)

    def test_destination_change_during_source_acquisition_is_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "source\n")
            destination = self.make_skill(home / ".pi/agent/skills/sample", "before acquisition\n")
            definition = self.definition("sample", source)
            plan = build_plan(discover_pairs([definition], home=home), home=home)
            real_materialize = manager_module.materialize_source
            prompts = []

            def change_destination(*args, **kwargs):
                artifact = real_materialize(*args, **kwargs)
                (destination / "SKILL.md").write_text("concurrent edit\n", encoding="utf-8")
                return artifact

            with mock.patch(
                "agent_bus.skill_manager.manager.materialize_source", side_effect=change_destination
            ):
                results = apply_plan(
                    plan, home=home, state_store=StateStore(home, home / "state"),
                    confirm_command=lambda _: True, confirm_write=lambda *_: True,
                    confirm_conflict=lambda *args: prompts.append(args) or True,
                )
            content = (destination / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(results[0].action, "conflict")
        self.assertIn("changed while source was staged", results[0].message)
        self.assertEqual(content, "concurrent edit\n")
        self.assertEqual(prompts, [])

    def test_full_plugin_pair_displays_installed_and_available_versions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            for version in ("2.2.2", "2.2.3"):
                plugin = home / f".claude/plugins/cache/ecc/ecc/{version}"
                (plugin / ".claude-plugin").mkdir(parents=True)
                (plugin / ".claude-plugin/plugin.json").write_text(
                    f'{{"name":"ecc","version":"{version}"}}', encoding="utf-8"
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
            pair = discover_pairs([definition], home=home)[0]
            plan = build_plan([pair], home=home)
        self.assertTrue(pair.selected)
        self.assertEqual(pair.status, "plugin 2.2.2, 2.2.3 (current)")
        self.assertEqual(plan[0].action, "current")

    def test_declined_filesystem_write_does_not_create_destination(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            source = self.make_skill(home / "source/sample", "content\n")
            definition = self.definition("sample", source)
            pair = discover_pairs([definition], home=home)[0]
            pair.selected = True
            destination = home / ".pi/agent/skills/sample"
            results = self.apply(build_plan([pair], home=home), home, StateStore(home, home / "state"), write=False)
        self.assertEqual(results[0].action, "declined")
        self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main()
