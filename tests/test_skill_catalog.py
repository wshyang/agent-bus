"""Tests for skill-manager's data-only JSON catalog."""

from __future__ import annotations

import json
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

from agent_bus.skill_manager.catalog import load_catalog, parse_definition  # noqa: E402


VALID = {
    "schema_version": 1,
    "id": "sample-skill",
    "name": "Sample Skill",
    "description": "A test skill.",
    "source": {"type": "git", "repo": "https://example.invalid/skills.git", "ref": "a" * 40},
    "targets": ["claude", "pi"],
}


class SkillCatalogTests(unittest.TestCase):
    def test_parses_valid_definition(self) -> None:
        definition = parse_definition(VALID)
        self.assertEqual(definition.id, "sample-skill")
        self.assertEqual(definition.source["ref"], "a" * 40)
        self.assertEqual(definition.targets, ("claude", "pi"))
        self.assertEqual(definition.install_mode, "skill")

    def test_rejects_unknown_adapter_and_harness(self) -> None:
        data = {**VALID, "source": {"type": "shell", "command": "whoami"}}
        with self.assertRaisesRegex(ValueError, "unknown source adapter"):
            parse_definition(data)
        data = {**VALID, "targets": ["unsupported"]}
        with self.assertRaisesRegex(ValueError, "unknown harness targets"):
            parse_definition(data)

    def test_rejects_command_fields_and_unsafe_subpaths(self) -> None:
        data = {**VALID, "source": {**VALID["source"], "command": "echo unsafe"}}
        with self.assertRaisesRegex(ValueError, "unsupported fields: command"):
            parse_definition(data)
        data = {**VALID, "source": {"type": "local", "path": "./skills", "subpath": "../../outside"}}
        with self.assertRaisesRegex(ValueError, "cannot escape"):
            parse_definition(data)

    def test_rejects_full_plugin_for_non_marketplace_source(self) -> None:
        with self.assertRaisesRegex(ValueError, "only valid for marketplace"):
            parse_definition({**VALID, "install_mode": "full-plugin"})

    def test_validates_source_pins_and_provider_values(self) -> None:
        with self.assertRaisesRegex(ValueError, "full 40- or 64-character commit SHA"):
            parse_definition({**VALID, "source": {**VALID["source"], "ref": "main"}})
        npm = {**VALID, "source": {"type": "npm", "package": "skill-pack", "version": "1.2.3"}}
        self.assertEqual(parse_definition(npm).source["version"], "1.2.3")
        with self.assertRaisesRegex(ValueError, "exact semantic version"):
            parse_definition({**npm, "source": {**npm["source"], "version": "latest"}})
        market = {
            **VALID,
            "source": {
                "type": "marketplace", "provider": "claude-code", "marketplace": "ecc",
                "plugin": "ecc", "skill": "rust-reviewer", "version": "2.2.3",
            },
            "install_mode": "full-plugin",
        }
        self.assertEqual(parse_definition(market).source["version"], "2.2.3")
        with self.assertRaisesRegex(ValueError, "unsupported marketplace provider"):
            parse_definition({**market, "source": {**market["source"], "provider": "unknown"}})
        cli_source = {
            "type": "skills-cli", "repository": "https://example.invalid/skills.git",
            "skill": "sample-skill", "content_sha256": "b" * 64,
        }
        self.assertEqual(parse_definition({**VALID, "source": cli_source}).source["content_sha256"], "b" * 64)
        with self.assertRaisesRegex(ValueError, "content_sha256"):
            parse_definition({**VALID, "source": {**cli_source, "content_sha256": "mutable-ref"}})

    def test_resolves_harness_specific_source_overrides(self) -> None:
        local = {"type": "local", "path": "~/Downloads/agent-harness-config/.claude/skills/agent-team-protocol"}
        definition = parse_definition({**VALID, "target_sources": {"claude": local}})
        self.assertEqual(definition.source_for("claude"), local)
        self.assertEqual(definition.source_for("pi"), definition.source)
        with self.assertRaisesRegex(ValueError, "unsupported target"):
            parse_definition({**VALID, "target_sources": {"agy": local}})
        unsafe = {**VALID, "target_sources": {"claude": {**local, "command": "unsafe"}}}
        with self.assertRaisesRegex(ValueError, "unsupported fields: command"):
            parse_definition(unsafe)

    def test_rejects_terminal_controls_and_local_path_traversal(self) -> None:
        with self.assertRaisesRegex(ValueError, "printable string"):
            parse_definition({**VALID, "description": "unsafe\u202e name"})
        local = {**VALID, "source": {"type": "local", "path": "../outside"}}
        with self.assertRaisesRegex(ValueError, "without parent traversal"):
            parse_definition(local)

    def test_load_reports_bad_files_and_duplicate_ids_without_hiding_other_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "one.json").write_text(json.dumps(VALID), encoding="utf-8")
            (root / "two.json").write_text(json.dumps(VALID), encoding="utf-8")
            (root / "bad.json").write_text("{bad json", encoding="utf-8")
            other = {**VALID, "id": "other-skill"}
            (root / "other.json").write_text(json.dumps(other), encoding="utf-8")

            definitions, issues = load_catalog(root)

        self.assertEqual([item.id for item in definitions], ["other-skill"])
        self.assertEqual(sum("duplicate skill id" in item.message for item in issues), 2)
        self.assertTrue(any("invalid JSON" in item.message for item in issues))

    def test_rejects_duplicate_json_keys_and_symlink_definitions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "catalog"
            root.mkdir()
            (root / "duplicate.json").write_text('{"id":"a","id":"b"}', encoding="utf-8")
            target = base / "target.json"
            target.write_text(json.dumps(VALID), encoding="utf-8")
            (root / "linked.json").symlink_to(target)
            definitions, issues = load_catalog(root)

        self.assertEqual(definitions, [])
        self.assertTrue(any("duplicate JSON key" in item.message for item in issues))
        self.assertTrue(any("must not be symlinks" in item.message for item in issues))

    def test_reports_deep_json_and_fifo_without_hanging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "deep.json").write_text('{"nested":' * 2000 + "0" + "}" * 2000, encoding="utf-8")
            if hasattr(os, "mkfifo"):
                os.mkfifo(root / "fifo.json")
            with mock.patch("agent_bus.skill_manager.catalog.json.loads", side_effect=RecursionError):
                definitions, issues = load_catalog(root)
        self.assertEqual(definitions, [])
        self.assertTrue(any("nesting is too deep" in item.message for item in issues))
        if hasattr(os, "mkfifo"):
            self.assertTrue(any("regular file" in item.message for item in issues))

    def test_reports_oversized_definitions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "large.json").write_bytes(b" " * (1024 * 1024 + 1))
            definitions, issues = load_catalog(root)
        self.assertEqual(definitions, [])
        self.assertTrue(any("exceeds" in item.message for item in issues))

    def test_seeded_catalog_covers_common_and_audit_skills(self) -> None:
        definitions, issues = load_catalog(REPO_ROOT / "skill-definitions")
        by_id = {item.id: item for item in definitions}
        expected = {
            "agent-bus", "agent-team-protocol", "ponytail", "openspec-propose", "openspec-apply-change",
            "gitnexus-cli", "gitnexus-debugging", "gitnexus-review", "greenfield-verify", "greenfield-implement",
            "rust-patterns", "rust-testing", "security-review", "modularity-review", "balanced-coupling",
            "modularity-document", "improve-codebase-architecture", "adversarial-review", "ecc-rust-reviewer-plugin", "wayfinder",
        }
        self.assertEqual(issues, [])
        self.assertEqual(set(by_id), expected)
        self.assertEqual(
            by_id["openspec-propose"].source,
            {
                "type": "skills-cli", "repository": "https://github.com/Fission-AI/OpenSpec",
                "skill": "openspec-propose",
                "content_sha256": "285fc9bc0d24b02354d8cd4a26c71484c32bac696c4761984423ff00fac452e3",
            },
        )
        self.assertEqual(
            by_id["openspec-apply-change"].source,
            {
                "type": "skills-cli", "repository": "https://github.com/Fission-AI/OpenSpec",
                "skill": "openspec-apply-change",
                "content_sha256": "807c86b9dd30944103ce7bbaaeb426241540fc465fd890c9ada3e8d6cbc384ff",
            },
        )
        plugin = by_id["ecc-rust-reviewer-plugin"]
        self.assertEqual(plugin.install_mode, "full-plugin")
        self.assertEqual(plugin.targets, ("claude",))
        self.assertIn("agent", plugin.description)
        self.assertNotIn("rust-reviewer", by_id)


if __name__ == "__main__":
    unittest.main()
