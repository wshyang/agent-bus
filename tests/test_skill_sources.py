"""Temporary-tree tests for the skill-manager source adapters."""

from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager.catalog import parse_definition  # noqa: E402
from agent_bus.skill_manager.sources import (
    SourceError, UnsupportedSource, _extract_tar_subpath, materialize_source, prepare_staging, tree_sha256,
)  # noqa: E402


class SkillSourceTests(unittest.TestCase):
    def make_stage(self, parent: Path, name: str = "skill-manager-test") -> Path:
        root = parent / name
        root.mkdir()
        return prepare_staging(root)

    def make_skill(self, path: Path, text: str = "---\nname: sample\n---\n") -> Path:
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(text, encoding="utf-8")
        return path

    def definition(self, source: dict[str, str], *, install_mode: str = "skill", targets=None):
        data = {
            "schema_version": 1,
            "id": "sample-skill",
            "name": "Sample Skill",
            "description": "A sample skill.",
            "source": source,
            "targets": targets or ["pi"],
            "install_mode": install_mode,
        }
        return parse_definition(data)

    def add_tar_file(self, tar: tarfile.TarFile, name: str, data: bytes) -> None:
        info = tarfile.TarInfo(name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))

    def test_local_source_is_copied_to_normalized_stage(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            source = self.make_skill(parent / "source", "local content\n")
            root = self.make_stage(parent)
            definition = self.definition({"type": "local", "path": str(source)})
            artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
            content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
            revision = artifact.revision
            actual_revision = tree_sha256(artifact.path)
        self.assertEqual(content, "local content\n")
        self.assertEqual(revision, actual_revision)

    def test_local_single_markdown_file_is_normalized(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            file = parent / "sample-skill.md"
            file.write_text("file skill\n", encoding="utf-8")
            root = self.make_stage(parent)
            definition = self.definition({"type": "local", "path": str(file)})
            artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
            content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "file skill\n")

    def test_home_override_resolves_tilde_sources_inside_selected_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            home = parent / "home"
            source = self.make_skill(home / "source/sample-skill", "custom home\n")
            root = self.make_stage(parent)
            definition = self.definition({"type": "local", "path": "~/source/sample-skill"})
            artifact = materialize_source(definition, "pi", root, confirm=lambda _: True, home=home)
            content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "custom home\n")

    def test_tree_digest_uses_unambiguous_file_records_and_actual_byte_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            one = self.make_skill(parent / "one")
            (one / "SKILL.md").write_bytes(b"abc\0extra.txt\0xyz")
            two = self.make_skill(parent / "two")
            (two / "SKILL.md").write_bytes(b"abc")
            (two / "extra.txt").write_bytes(b"xyz")
            self.assertNotEqual(tree_sha256(one), tree_sha256(two))
            with mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_BYTES", 3):
                with self.assertRaisesRegex(SourceError, "exceeds"):
                    tree_sha256(one)

    def test_destination_digest_marks_ignored_metadata_without_hashing_its_contents(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            source_digest = tree_sha256(skill)
            git_dir = skill / ".git"
            (git_dir / "objects").mkdir(parents=True)
            (git_dir / "HEAD").write_text("x" * 4096, encoding="utf-8")
            (git_dir / "objects/pack").write_bytes(b"x" * 4096)
            (skill / ".DS_Store").write_bytes(b"y" * 4096)
            with (
                mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_FILES", 3),
                mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_BYTES", 128),
            ):
                destination_digest = tree_sha256(skill, include_ignored=True)
        self.assertNotEqual(source_digest, destination_digest)

    def test_destination_digest_excludes_metadata_from_skill_caps(self) -> None:
        # A destination exactly at the file/byte caps must prompt on conflict
        # when metadata appears, not fail closed as unreadable.
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            (skill / ".git").mkdir()
            (skill / ".DS_Store").write_bytes(b"metadata")
            size = len((skill / "SKILL.md").read_bytes())
            with (
                mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_FILES", 1),
                mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_BYTES", size),
            ):
                digest = tree_sha256(skill, include_ignored=True)
        self.assertTrue(digest)

    def test_destination_digest_rejects_excess_metadata_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            for index in range(3):
                sub = skill / f"sub{index}"
                sub.mkdir()
                (sub / ".DS_Store").write_bytes(b"x")
            with mock.patch("agent_bus.skill_manager.sources.MAX_METADATA_ENTRIES", 2):
                with self.assertRaisesRegex(SourceError, "metadata entries"):
                    tree_sha256(skill, include_ignored=True)

    def test_source_digest_omits_ds_store_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            expected = tree_sha256(skill)
            store = skill / ".DS_Store"
            store.mkdir()
            (store / "junk").write_bytes(b"junk")
            self.assertEqual(tree_sha256(skill), expected)
            self.assertNotEqual(tree_sha256(skill, include_ignored=True), expected)

    @unittest.skipUnless(hasattr(os, "symlink"), "requires symlink support")
    def test_destination_digest_rejects_symlinked_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            real_file = skill / "real-file"
            real_file.write_text("x\n", encoding="utf-8")
            (skill / ".DS_Store").symlink_to(real_file)
            with self.assertRaisesRegex(SourceError, "non-regular file or symlink"):
                tree_sha256(skill, include_ignored=True)
            real_dir = skill / "real-dir"
            real_dir.mkdir()
            (skill / ".git").symlink_to(real_dir, target_is_directory=True)
            with self.assertRaisesRegex(SourceError, "skill tree contains a symlink"):
                tree_sha256(skill, include_ignored=True)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "requires FIFO support")
    def test_destination_digest_rejects_non_regular_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            os.mkfifo(skill / ".DS_Store")
            with self.assertRaisesRegex(SourceError, "non-regular file or symlink"):
                tree_sha256(skill, include_ignored=True)

    @unittest.skipUnless(
        os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() != 0,
        "requires non-root POSIX directory permissions",
    )
    def test_tree_digest_rejects_unreadable_nested_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            skill = self.make_skill(Path(tmp) / "skill")
            private = skill / "private"
            private.mkdir()
            (private / "notes.txt").write_text("private\n", encoding="utf-8")
            private.chmod(0)
            try:
                with self.assertRaisesRegex(SourceError, "tree cannot be read safely"):
                    tree_sha256(skill)
            finally:
                private.chmod(0o700)

    def test_git_source_uses_target_variant_and_pinned_commands(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = self.make_stage(parent)
            data = self.definition(
                {
                    "type": "git", "repo": "https://example.invalid/repo.git", "ref": "a" * 40,
                    "subpath": "skills/sample-skill",
                },
                targets=["pi", "claude"],
            )
            claude_dir = self.make_skill(parent / "claude-source")
            definition = parse_definition(
                {
                    "schema_version": 1, "id": "sample-skill", "name": "Sample", "description": "Test",
                    "source": data.source,
                    "targets": ["pi", "claude"],
                    "target_sources": {"claude": {"type": "local", "path": str(claude_dir)}},
                }
            )
            calls = []

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                calls.append(command_id)
                if command_id == "git-init":
                    (root / "git").mkdir()
                if command_id == "git-checkout":
                    self.make_skill(root / "git" / "skills" / "sample-skill")
                return SimpleNamespace(stdout="", returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
                revision = artifact.revision
                claude_root = self.make_stage(parent, "skill-manager-claude")
                claude_artifact = materialize_source(definition, "claude", claude_root, confirm=lambda _: True)
                claude_has_skill = (claude_artifact.path / "SKILL.md").is_file()
        self.assertEqual(calls, ["git-init", "git-remote", "git-fetch", "git-checkout"])
        self.assertEqual(revision, "a" * 40)
        self.assertTrue(claude_has_skill)

    def test_npm_source_extracts_only_declared_skill_subpath(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = self.make_stage(parent)
            definition = self.definition(
                {"type": "npm", "package": "skill-pack", "version": "1.2.3", "subpath": "skills/demo"}
            )

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                self.assertEqual(command_id, "npm-pack")
                archive = root / "npm" / "skill-pack-1.2.3.tgz"
                with tarfile.open(archive, "w:gz") as tar:
                    self.add_tar_file(tar, "package/skills/demo/SKILL.md", b"demo skill\n")
                    self.add_tar_file(tar, "package/unrelated/secret.txt", b"not copied")
                return SimpleNamespace(stdout=json.dumps([{"filename": archive.name}]), returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
                content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
                copied_secret = (artifact.path / "secret.txt").exists()
        self.assertEqual(content, "demo skill\n")
        self.assertFalse(copied_secret)

    def test_npm_source_supports_single_skill_markdown_subpath(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = self.make_stage(parent)
            definition = self.definition(
                {"type": "npm", "package": "skill-pack", "version": "1.2.3", "subpath": "skills/demo.md"}
            )

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                archive = root / "npm" / "skill-pack-1.2.3.tgz"
                with tarfile.open(archive, "w:gz") as tar:
                    self.add_tar_file(tar, "package/skills/demo.md", b"one-file skill\n")
                return SimpleNamespace(stdout=json.dumps([{"filename": archive.name}]), returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
                content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "one-file skill\n")

    def test_invalid_npm_archive_and_excess_selected_entries_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            invalid = parent / "invalid.tgz"
            invalid.write_bytes(b"not a tarball")
            with self.assertRaisesRegex(SourceError, "archive is invalid"):
                _extract_tar_subpath(invalid, "skills/demo", parent / "invalid-stage")

            archive = parent / "many.tgz"
            with tarfile.open(archive, "w:gz") as tar:
                self.add_tar_file(tar, "package/skills/demo/SKILL.md", b"skill")
                self.add_tar_file(tar, "package/skills/demo/a.txt", b"a")
                self.add_tar_file(tar, "package/skills/demo/b.txt", b"b")
            with mock.patch("agent_bus.skill_manager.sources.MAX_SKILL_FILES", 2):
                with self.assertRaisesRegex(SourceError, "files and directories"):
                    _extract_tar_subpath(archive, "skills/demo", parent / "many-stage")

    def test_npm_archive_actual_expansion_cannot_exceed_declared_size(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            archive = parent / "mismatch.tgz"
            with tarfile.open(archive, "w:gz") as tar:
                self.add_tar_file(tar, "package/skills/demo/SKILL.md", b"x")
            with mock.patch.object(tarfile.TarFile, "extractfile", return_value=io.BytesIO(b"larger than declared")):
                with self.assertRaisesRegex(SourceError, "expanded beyond its declared size"):
                    _extract_tar_subpath(archive, "skills/demo", parent / "mismatch-stage")

    def test_npm_source_rejects_archive_traversal_and_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = self.make_stage(parent)
            definition = self.definition(
                {"type": "npm", "package": "skill-pack", "version": "1.2.3", "subpath": "skills/demo"}
            )

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                archive = root / "npm" / "skill-pack-1.2.3.tgz"
                with tarfile.open(archive, "w:gz") as tar:
                    link = tarfile.TarInfo("package/skills/demo/SKILL.md")
                    link.type = tarfile.SYMTYPE
                    link.linkname = "../../outside"
                    tar.addfile(link)
                return SimpleNamespace(stdout=json.dumps([{"filename": archive.name}]), returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                with self.assertRaisesRegex(SourceError, "unsupported archive entry"):
                    materialize_source(definition, "pi", root, confirm=lambda _: True)

    def test_skills_cli_source_verifies_content_hash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            expected = self.make_skill(parent / "expected", "pinned content\n")
            digest = tree_sha256(expected)
            definition = self.definition(
                {
                    "type": "skills-cli", "repository": "https://example.invalid/repo.git",
                    "skill": "sample-skill", "content_sha256": digest,
                }
            )
            root = self.make_stage(parent)

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                self.assertEqual(command_id, "skills-add")
                destination = root / "home" / ".agents" / "skills" / "sample-skill"
                destination.parent.mkdir(parents=True)
                shutil.copytree(expected, destination)
                return SimpleNamespace(stdout="", returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                artifact = materialize_source(definition, "pi", root, confirm=lambda _: True)
        self.assertEqual(artifact.revision, digest)

    def test_skills_cli_accepts_multiple_identical_copies(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            expected = self.make_skill(parent / "expected", "pinned content\n")
            definition = self.definition(
                {
                    "type": "skills-cli", "repository": "https://example.invalid/repo.git",
                    "skill": "sample-skill", "content_sha256": tree_sha256(expected),
                }
            )
            root = self.make_stage(parent)

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                for target in (".agents/skills", ".claude/skills"):
                    destination = root / "home" / target / "sample-skill"
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(expected, destination)
                return SimpleNamespace(stdout="", returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                artifact = materialize_source(definition, "claude", root, confirm=lambda _: True)
                content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "pinned content\n")

    def test_skills_cli_source_rejects_content_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            expected = self.make_skill(parent / "expected", "expected content\n")
            definition = self.definition(
                {
                    "type": "skills-cli", "repository": "https://example.invalid/repo.git",
                    "skill": "sample-skill", "content_sha256": tree_sha256(expected),
                }
            )
            root = self.make_stage(parent)

            def fake_run(command_id, arguments, *, confirm, timeout_s=60):
                destination = root / "home" / ".agents" / "skills" / "sample-skill"
                self.make_skill(destination, "drifted content\n")
                return SimpleNamespace(stdout="", returncode=0)

            with mock.patch("agent_bus.skill_manager.sources.run_command", side_effect=fake_run):
                with self.assertRaisesRegex(SourceError, "does not match the pinned content_sha256"):
                    materialize_source(definition, "pi", root, confirm=lambda _: True)

    def test_antigravity_marketplace_skill_requires_exact_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            plugin = home / ".gemini/config/plugins/sample-plugin"
            (plugin / "skills/sample-skill").mkdir(parents=True)
            (plugin / "plugin.json").write_text(
                json.dumps({"name": "sample-plugin", "version": "1.2.3"}), encoding="utf-8"
            )
            (plugin / "skills/sample-skill/SKILL.md").write_text("antigravity skill\n", encoding="utf-8")
            definition = self.definition(
                {
                    "type": "marketplace", "provider": "antigravity", "marketplace": "sample-market",
                    "plugin": "sample-plugin", "skill": "sample-skill", "version": "1.2.3",
                },
                targets=["agy"],
            )
            root = self.make_stage(home)
            with mock.patch("agent_bus.skill_manager.sources.Path.home", return_value=home):
                artifact = materialize_source(definition, "agy", root, confirm=lambda _: True)
                content = (artifact.path / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(content, "antigravity skill\n")

    def test_marketplace_skill_requires_exact_local_plugin_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            plugin = home / ".claude" / "plugins" / "cache" / "ecc" / "ecc" / "2.2.3"
            (plugin / ".claude-plugin").mkdir(parents=True)
            (plugin / ".claude-plugin" / "plugin.json").write_text(
                json.dumps({"name": "ecc", "version": "2.2.3"}), encoding="utf-8"
            )
            self.make_skill(plugin / "skills" / "rust-patterns")
            definition = self.definition(
                {
                    "type": "marketplace", "provider": "claude-code", "marketplace": "ecc",
                    "plugin": "ecc", "skill": "rust-patterns", "version": "2.2.3",
                },
                targets=["claude"],
            )
            root = self.make_stage(home)
            with mock.patch("agent_bus.skill_manager.sources.Path.home", return_value=home):
                artifact = materialize_source(definition, "claude", root, confirm=lambda _: True)
                has_skill = (artifact.path / "SKILL.md").is_file()
                revision = artifact.revision
        self.assertTrue(has_skill)
        self.assertEqual(revision, "2.2.3")

    def test_marketplace_rejects_non_object_and_mismatched_manifests(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            plugin = home / ".claude/plugins/cache/sample-market/sample-plugin/1.2.3"
            plugin.mkdir(parents=True)
            manifest = plugin / "plugin.json"
            manifest.write_text("[]", encoding="utf-8")
            definition = self.definition(
                {
                    "type": "marketplace", "provider": "claude-code", "marketplace": "sample-market",
                    "plugin": "sample-plugin", "skill": "sample-skill", "version": "1.2.3",
                },
                targets=["claude"],
            )
            root = self.make_stage(home)
            with self.assertRaisesRegex(UnsupportedSource, "not cached locally"):
                materialize_source(definition, "claude", root, confirm=lambda _: True, home=home)
            manifest.write_text('{"name":"sample-plugin","version":' + "9" * 5000 + "}", encoding="utf-8")
            bad_number_root = self.make_stage(home, "skill-manager-bad-manifest-number")
            with self.assertRaisesRegex(UnsupportedSource, "not cached locally"):
                materialize_source(definition, "claude", bad_number_root, confirm=lambda _: True, home=home)

            agy_plugin = home / ".gemini/config/plugins/sample-plugin"
            (agy_plugin / "skills/sample-skill").mkdir(parents=True)
            (agy_plugin / "plugin.json").write_text(
                json.dumps({"name": "different-plugin", "version": "1.2.3"}), encoding="utf-8"
            )
            agy_definition = self.definition(
                {
                    "type": "marketplace", "provider": "antigravity", "marketplace": "sample-market",
                    "plugin": "sample-plugin", "skill": "sample-skill", "version": "1.2.3",
                },
                targets=["agy"],
            )
            agy_root = self.make_stage(home, "skill-manager-agy")
            with self.assertRaisesRegex(UnsupportedSource, "manifest does not match"):
                materialize_source(agy_definition, "agy", agy_root, confirm=lambda _: True, home=home)
            (agy_plugin / "plugin.json").write_text(
                '{"name":"sample-plugin","version":' + "9" * 5000 + "}", encoding="utf-8"
            )
            with self.assertRaisesRegex(UnsupportedSource, "manifest does not match"):
                materialize_source(agy_definition, "agy", agy_root, confirm=lambda _: True, home=home)

    def test_full_plugin_source_is_explicitly_tagged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            plugin = home / ".claude" / "plugins" / "cache" / "ecc" / "ecc" / "2.2.3"
            (plugin / ".claude-plugin").mkdir(parents=True)
            (plugin / ".claude-plugin" / "plugin.json").write_text(
                json.dumps({"name": "ecc", "version": "2.2.3"}), encoding="utf-8"
            )
            definition = self.definition(
                {
                    "type": "marketplace", "provider": "claude-code", "marketplace": "ecc",
                    "plugin": "ecc", "skill": "rust-reviewer", "version": "2.2.3",
                },
                install_mode="full-plugin",
                targets=["claude"],
            )
            root = self.make_stage(home)
            with mock.patch("agent_bus.skill_manager.sources.Path.home", return_value=home):
                artifact = materialize_source(definition, "claude", root, confirm=lambda _: True)
                is_plugin = artifact.full_plugin
                plugin_path_matches = artifact.path == plugin.resolve()
        self.assertTrue(is_plugin)
        self.assertTrue(plugin_path_matches)


if __name__ == "__main__":
    unittest.main()

