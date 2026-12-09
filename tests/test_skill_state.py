"""Security and persistence tests for the skill-manager state store."""

from __future__ import annotations

import json
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager.state import StateError, StateStore  # noqa: E402


class SkillStateTests(unittest.TestCase):
    def test_state_is_private_atomic_and_round_trips(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            state_home = home / "state"
            install_path = home / ".pi/agent/skills/sample-skill"
            store = StateStore(home, state_home).load()
            self.assertFalse(store.path.exists())
            store.record("pi", "sample-skill", install_path, "local-sha", "a" * 64)
            store.save()
            loaded = StateStore(home, state_home).load()
            record = loaded.get("pi", "sample-skill", install_path)
            mode = stat.S_IMODE(loaded.path.stat().st_mode)
            directory_mode = stat.S_IMODE(loaded.directory.stat().st_mode)
        self.assertEqual(record.source_revision, "local-sha")
        self.assertEqual(record.content_sha256, "a" * 64)
        self.assertEqual(mode, 0o600)
        self.assertEqual(directory_mode, 0o700)

    def test_absolute_xdg_state_home_outside_home_is_supported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            home = base / "home"
            home.mkdir()
            state_home = base / "custom-state"
            destination = home / ".pi/agent/skills/sample"
            store = StateStore(home, state_home).load()
            store.record("pi", "sample", destination, "rev", "a" * 64)
            store.save()
            self.assertTrue((state_home / "agent-bus/skill-manager/state.json").exists())

    def test_rejects_relative_xdg_and_out_of_home_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            with self.assertRaisesRegex(StateError, "must be absolute"):
                StateStore(home, Path("relative-state"))
            store = StateStore(home, home / "state")
            with self.assertRaisesRegex(StateError, "under the user's home"):
                store.record("pi", "skill", Path("/tmp/elsewhere"), "rev", "b" * 64)

    def test_rejects_symlink_state_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            state_home = home / "state"
            directory = state_home / "agent-bus" / "skill-manager"
            directory.mkdir(parents=True)
            target = home / "outside.json"
            target.write_text("{}", encoding="utf-8")
            (directory / "state.json").symlink_to(target)
            with self.assertRaisesRegex(StateError, "must not be a symlink"):
                StateStore(home, state_home).load()

    def test_rejects_symlinked_state_parent_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            home.mkdir()
            outside = base / "outside"
            outside.mkdir()
            (home / ".local").symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(StateError, "state directory must not be a symlink"):
                StateStore(home).load()

    def test_shared_destination_records_keep_the_latest_content_hash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            destination = home / ".agents/skills/shared-skill"
            store = StateStore(home, home / "state").load()
            store.record("pi", "shared-skill", destination, "pi-rev", "a" * 64)
            store.record("opencode", "shared-skill", destination, "opencode-rev", "b" * 64)
            store.save()
            loaded = StateStore(home, home / "state").load()
            pi = loaded.get("pi", "shared-skill", destination)
            opencode = loaded.get("opencode", "shared-skill", destination)
        self.assertEqual(pi.content_sha256, "b" * 64)
        self.assertEqual(opencode.content_sha256, "b" * 64)

    def test_rejects_traversal_records_and_duplicate_keys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            state_home = home / "state"
            directory = state_home / "agent-bus" / "skill-manager"
            directory.mkdir(parents=True)
            path = directory / "state.json"
            bad = {
                "schema_version": 1,
                "installations": [{
                    "target": "pi", "skill_id": "skill", "path": "../outside",
                    "source_revision": "rev", "content_sha256": "c" * 64,
                }],
            }
            path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaisesRegex(StateError, "cannot traverse parents"):
                StateStore(home, state_home).load()
            path.write_text('{"schema_version":1,"schema_version":1,"installations":[]}', encoding="utf-8")
            with self.assertRaisesRegex(StateError, "duplicate state key"):
                StateStore(home, state_home).load()

    def test_save_failure_does_not_remove_existing_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            store = StateStore(home, home / "state").load()
            store.record("pi", "skill", home / ".pi/agent/skills/skill", "rev", "d" * 64)
            store.save()
            before = store.path.read_bytes()
            store.record("claude", "other", home / ".claude/skills/other", "rev", "e" * 64)
            with mock.patch("agent_bus.skill_manager.state.os.replace", side_effect=OSError("replace failed")):
                with self.assertRaises(OSError):
                    store.save()
            self.assertEqual(store.path.read_bytes(), before)
            self.assertFalse(list(store.directory.glob(".state-*.tmp")))


if __name__ == "__main__":
    unittest.main()
