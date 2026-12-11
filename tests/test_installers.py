"""Tests for install.sh / uninstall.sh and the per-harness adapters/<harness>/{install,uninstall}.sh.

Runs against a temp HOME, a temp bus dir, and fake harness CLIs that only log their argv.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
HARNESSES = ("pi", "claude", "agy", "opencode")


class InstallerTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        self.home = tmp / "home"
        self.home.mkdir()
        self.fakebin = tmp / "fakebin"
        self.fakebin.mkdir()
        self.log = tmp / "calls.log"
        (self.fakebin / "python3").symlink_to(sys.executable)
        # Shipped bins are Node launchers (TS port); the scrubbed PATH needs node.
        _node = shutil.which("node")
        if _node:
            (self.fakebin / "node").symlink_to(_node)
        self.env = {
            "HOME": str(self.home),
            "PATH": f"{self.fakebin}:/usr/bin:/bin",
            "AGENT_BUS_DIR": str(tmp / "bus"),
        }
        self.runtime = self.home / ".local/lib/agent-bus"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def fake_cli(self, name: str, fail_on: str = "") -> None:
        script = self.fakebin / name
        fail = f'[[ "$*" == *"{fail_on}"* ]] && exit 1\n' if fail_on else ""
        script.write_text(f'#!/bin/bash\necho "{name} $*" >> "{self.log}"\n{fail}exit 0\n')
        script.chmod(0o755)

    def run_script(self, script: str, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["/bin/bash", str(REPO_ROOT / script), *args],
            env=self.env, capture_output=True, text=True, timeout=60,
        )

    def calls(self) -> str:
        return self.log.read_text() if self.log.exists() else ""

    def test_installs_every_harness_and_is_idempotent(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name)
        for _ in range(2):
            proc = self.run_script("install.sh", "--harnesses", "all")
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("Harnesses installed: agy claude opencode pi", proc.stdout)
        self.assertEqual((self.home / ".local/bin/agent-bus").resolve(), (self.runtime / "bin/agent-bus").resolve())
        self.assertEqual((self.home / ".local/bin/skill-manager").resolve(), (self.runtime / "bin/skill-manager").resolve())
        self.assertTrue((self.runtime / "skill-definitions/agent-bus.json").is_file())
        manager_smoke = subprocess.run(
            [str(self.home / ".local/bin/skill-manager"), "--validate-catalog"],
            env=self.env, text=True, capture_output=True, timeout=10,
        )
        self.assertEqual(manager_smoke.returncode, 0, manager_smoke.stderr)
        self.assertIn("agent-bus\tAgent Bus", manager_smoke.stdout)
        self.assertIn(f"pi install {self.runtime}", self.calls())
        self.assertIn(f"claude plugin marketplace add {self.runtime}/adapters/claude", self.calls())
        self.assertIn("claude plugin install agent-bus@agent-bus-local", self.calls())
        self.assertTrue((self.runtime / "adapters/claude/skills/agent-bus/SKILL.md").is_file())
        agy = self.home / ".gemini/config/plugins/agent-bus"
        self.assertTrue((agy / "hooks.json").is_file())
        self.assertTrue((agy / "skills/agent-bus/SKILL.md").is_file())
        self.assertFalse((agy / "install.sh").exists())
        oc = self.home / ".config/opencode"
        self.assertTrue((oc / "plugins/agent-bus.js").resolve().is_file())
        self.assertTrue((oc / "skills/agent-bus/SKILL.md").is_file())
        self.assertFalse(list(self.runtime.parent.glob("agent-bus.new.*")))

    def test_agy_hooks_json_absolute_rewrite_idempotent_and_repo_untouched(self) -> None:
        import json as _json

        for name in HARNESSES:
            self.fake_cli(name)
        agy = self.home / ".gemini/config/plugins/agent-bus"
        target = f"python3 {agy}/hooks/bus-hook.py"
        for _ in range(2):
            proc = self.run_script("install.sh", "--harnesses", "all")
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            data = _json.loads((agy / "hooks.json").read_text())
            commands = [h["command"] for ev in data["agent-bus"].values() for h in ev]
            self.assertEqual(commands, [target] * 3)
        repo_data = _json.loads((REPO_ROOT / "adapters/agy/hooks.json").read_text())
        self.assertEqual(
            repo_data["agent-bus"]["SessionStart"][0]["command"],
            "python3 ./hooks/bus-hook.py",
        )

    def test_agy_install_refuses_whitespace_plugin_dir(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name)
        proc = self.run_script("install.sh", "--harnesses", "all")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        target = self.home / "with space" / "agent-bus"
        target.mkdir(parents=True)
        (target / "sentinel.txt").write_text("keep me")
        env = dict(self.env, AGY_PLUGIN_DIR=str(target))
        proc = subprocess.run(
            ["/bin/bash", str(REPO_ROOT / "adapters/agy/install.sh")],
            env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("whitespace", proc.stderr)
        # Validation runs BEFORE rm -rf: a refused install must not wipe the target.
        self.assertEqual((target / "sentinel.txt").read_text(), "keep me")

    def test_agy_install_refuses_relative_plugin_dir_without_wiping(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name)
        proc = self.run_script("install.sh", "--harnesses", "all")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        target = self.home / "relative" / "agent-bus"
        target.mkdir(parents=True)
        (target / "sentinel.txt").write_text("keep me")
        env = dict(self.env, AGY_PLUGIN_DIR="relative/agent-bus")
        proc = subprocess.run(
            ["/bin/bash", str(REPO_ROOT / "adapters/agy/install.sh")],
            env=env, cwd=str(self.home), capture_output=True, text=True, timeout=60,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("absolute", proc.stderr)
        self.assertEqual((target / "sentinel.txt").read_text(), "keep me")

    def test_agy_install_refuses_metachar_plugin_dir_without_wiping(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name)
        proc = self.run_script("install.sh", "--harnesses", "all")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        target = self.home / "a;b" / "agent-bus"
        target.mkdir(parents=True)
        (target / "sentinel.txt").write_text("keep me")
        env = dict(self.env, AGY_PLUGIN_DIR=str(target))
        proc = subprocess.run(
            ["/bin/bash", str(REPO_ROOT / "adapters/agy/install.sh")],
            env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("metacharacters", proc.stderr)
        self.assertEqual((target / "sentinel.txt").read_text(), "keep me")

    def test_auto_mode_only_installs_harnesses_on_path(self) -> None:
        self.fake_cli("opencode")
        proc = self.run_script("install.sh")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("Harnesses installed: opencode", proc.stdout)
        self.assertFalse((self.home / ".gemini").exists())
        self.assertTrue((self.home / ".config/opencode/plugins/agent-bus.js").exists())

    def test_rejects_unknown_harness(self) -> None:
        proc = self.run_script("install.sh", "--harnesses", "claude,bogus")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("Unsupported harness: bogus", proc.stderr)
        self.assertFalse(self.runtime.exists())

    def test_install_and_uninstall_reject_traversal_and_glob_harnesses(self) -> None:
        for script in ("install.sh", "uninstall.sh"):
            for harness in ("..", "*"):
                proc = self.run_script(script, "--harnesses", harness)
                self.assertEqual(proc.returncode, 2, proc.stderr + proc.stdout)
                self.assertIn("Unsupported harness", proc.stderr)
        self.assertFalse(self.runtime.exists())
        self.assertEqual(self.calls(), "")

    def test_one_failing_harness_does_not_block_others(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name, fail_on="validate" if name == "claude" else "")
        proc = self.run_script("install.sh", "--harnesses", "all")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("Harnesses FAILED: claude", proc.stderr)
        self.assertIn("Harnesses installed: agy opencode pi", proc.stdout)

    def test_partial_then_full_uninstall(self) -> None:
        for name in HARNESSES:
            self.fake_cli(name)
        self.assertEqual(self.run_script("install.sh", "--harnesses", "all").returncode, 0)

        proc = self.run_script("uninstall.sh", "--harnesses", "opencode")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse((self.home / ".config/opencode/plugins/agent-bus.js").exists())
        self.assertTrue(self.runtime.exists())
        self.assertTrue((self.home / ".gemini/config/plugins/agent-bus").exists())

        user_skill = self.home / ".agents/skills/user-skill/SKILL.md"
        user_skill.parent.mkdir(parents=True)
        user_skill.write_text("keep me\n", encoding="utf-8")
        manager_state = self.home / ".local/state/agent-bus/skill-manager/state.json"
        manager_state.parent.mkdir(parents=True)
        manager_state.write_text("preserve manager state\n", encoding="utf-8")
        proc = self.run_script("uninstall.sh")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(self.runtime.exists())
        self.assertFalse(os.path.lexists(self.home / ".local/bin/agent-bus"))
        self.assertFalse(os.path.lexists(self.home / ".local/bin/skill-manager"))
        self.assertFalse((self.home / ".gemini/config/plugins/agent-bus").exists())
        self.assertEqual(user_skill.read_text(encoding="utf-8"), "keep me\n")
        self.assertEqual(manager_state.read_text(encoding="utf-8"), "preserve manager state\n")
        self.assertIn("claude plugin uninstall agent-bus@agent-bus-local", self.calls())
        self.assertIn(f"pi remove {self.runtime}", self.calls())

    def test_adapter_installer_refuses_without_runtime(self) -> None:
        self.fake_cli("claude")
        proc = self.run_script("adapters/claude/install.sh")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("runtime missing", proc.stderr)


if __name__ == "__main__":
    unittest.main()
