"""Tests for adapters/agy/hooks/bus-hook.py (fix-agy-auto-registration).

A stub `agent-bus` binary (installed under a temp HOME) records argv and serves canned
whoami/register/heartbeat/inbox responses from a scenario JSON file. The hook is driven
with protojson payloads on stdin; the outcome log under a temp AGENT_BUS_DIR is asserted.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
HOOK = REPO_ROOT / "adapters/agy/hooks/bus-hook.py"

STUB_SCRIPT = '''#!/usr/bin/env python3
import json
import os
import sys
import time

scenario = {}
_scenario_path = os.environ.get("AGY_STUB_SCENARIO", "")
if _scenario_path and os.path.exists(_scenario_path):
    with open(_scenario_path) as fh:
        scenario = json.load(fh)
calls_path = os.environ["AGY_STUB_CALLS"]
prior = ""
if os.path.exists(calls_path):
    with open(calls_path) as fh:
        prior = fh.read()
argv = sys.argv[1:]
with open(calls_path, "a") as fh:
    fh.write(" ".join(argv) + "\\n")
cmd = next((a for a in argv if a in ("whoami", "register", "heartbeat", "inbox")), "")
if cmd == "whoami":
    if scenario.get("whoami_sleep"):
        time.sleep(float(scenario["whoami_sleep"]))
    rc = int(scenario.get("whoami_rc", 0))
    if rc:
        print(scenario.get("whoami_stderr", "stub whoami fail"), file=sys.stderr)
    elif " register " in (" " + prior) and "whoami_after_register" in scenario:
        print(json.dumps(scenario["whoami_after_register"]))
    elif " register " in (" " + prior):
        print(json.dumps({"registered": True, "session": {"status": "busy", "listen_mode": "normal"}, "waiter_active": False}))
    else:
        print(json.dumps(scenario.get("whoami", {"registered": False, "session": None, "waiter_active": False})))
    sys.exit(rc)
if cmd == "register":
    rc = int(scenario.get("register_rc", 0))
    if rc:
        print("stub register fail", file=sys.stderr)
    sys.exit(rc)
if cmd == "heartbeat":
    rc = int(scenario.get("heartbeat_rc", 0))
    if rc:
        print("stub heartbeat fail", file=sys.stderr)
    sys.exit(rc)
if cmd == "inbox":
    print(json.dumps(scenario.get("inbox", {"count": 0})))
    sys.exit(0)
sys.exit(0)
'''


def _row(status: str, listen: str) -> dict:
    return {
        "registered": True,
        "session": {"status": status, "listen_mode": listen, "mode": "peer", "role": "peer"},
        "waiter_active": False,
    }


class AgyHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.home = self.tmp / "home"
        self.bus_dir = self.tmp / "bus"
        self.calls = self.tmp / "calls.log"
        self.scenario = self.tmp / "scenario.json"
        bindir = self.home / ".local/bin"
        bindir.mkdir(parents=True)
        self.local_bin = bindir / "agent-bus"
        self.local_bin.write_text(STUB_SCRIPT)
        self.local_bin.chmod(0o755)
        self.env = {
            "HOME": str(self.home),
            "PATH": "/usr/bin:/bin",
            "AGENT_BUS_DIR": str(self.bus_dir),
            "AGY_STUB_CALLS": str(self.calls),
            "AGY_STUB_SCENARIO": str(self.scenario),
        }

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_hook(self, payload: dict, scenario: dict, extra_env: dict | None = None, timeout: float = 15.0):
        self.scenario.write_text(json.dumps(scenario))
        env = dict(self.env)
        if extra_env:
            env.update(extra_env)
        start = time.monotonic()
        proc = subprocess.run(
            [sys.executable, str(HOOK)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
        )
        elapsed = time.monotonic() - start
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout), self.call_text(), elapsed

    def call_text(self) -> str:
        return self.calls.read_text() if self.calls.exists() else ""

    def log_path(self) -> Path:
        return self.bus_dir / "agy-hook.log"

    def log_text(self) -> str:
        return self.log_path().read_text() if self.log_path().exists() else ""

    @staticmethod
    def payload(event: str, conv: str = "c1", cwd: str = "/work/proj", **extra) -> dict:
        data = {"hookEventName": event, "conversationId": conv, "cwd": cwd}
        data.update(extra)
        return data

    def test_session_start_registers_and_logs(self) -> None:
        out, calls, _ = self.run_hook(self.payload("SessionStart"), {})
        self.assertEqual(out, {})
        self.assertIn("register", calls)
        self.assertIn("--cwd /work/proj", calls)
        self.assertIn("outcome=registered", self.log_text())

    def test_missing_conversation_id_bails_logged(self) -> None:
        out, calls, _ = self.run_hook({"hookEventName": "SessionStart", "cwd": "/work"}, {})
        self.assertEqual(out, {})
        self.assertEqual(calls, "")
        self.assertIn("bail:no-conversation-id", self.log_text())

    def test_bus_bin_skips_non_executable(self) -> None:
        runtime_bin = self.home / ".local/lib/agent-bus/bin/agent-bus"
        runtime_bin.parent.mkdir(parents=True)
        runtime_bin.write_text(STUB_SCRIPT)
        runtime_bin.chmod(0o755)
        self.local_bin.chmod(0o644)
        _out, calls, _ = self.run_hook(self.payload("SessionStart"), {})
        self.assertIn("register", calls)

    def test_preinv_missing_registers_then_proceeds(self) -> None:
        scenario = {"whoami": {"registered": False, "session": None}, "inbox": {"count": 0}}
        _out, calls, _ = self.run_hook(self.payload("PreInvocation", invocationNum=1), scenario)
        self.assertIn("register", calls)
        self.assertIn("heartbeat --status busy", calls)
        self.assertIn("inbox", calls)

    def test_preinv_live_off_heartbeats_stays_deaf(self) -> None:
        scenario = {"whoami": _row("busy", "off")}
        out, calls, _ = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertEqual(out, {})
        self.assertIn("heartbeat --status busy", calls)
        self.assertNotIn("inbox", calls)
        self.assertNotIn("register", calls)
        self.assertIn("outcome=deaf-live", self.log_text())

    def test_preinv_offline_off_no_heartbeat_no_resurrect(self) -> None:
        scenario = {"whoami": _row("offline", "off")}
        out, calls, _ = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertEqual(out, {})
        self.assertNotIn("heartbeat", calls)
        self.assertNotIn("register", calls)
        self.assertIn("bail:offline-off", self.log_text())

    def test_preinv_offline_normal_reregisters(self) -> None:
        scenario = {"whoami": _row("offline", "normal"), "inbox": {"count": 0}}
        _out, calls, _ = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertIn("register", calls)
        self.assertIn("heartbeat --status busy", calls)
        self.assertIn("inbox", calls)

    def test_preinv_error_bails_without_mutation(self) -> None:
        scenario = {"whoami_rc": 1, "whoami_stderr": "boom"}
        out, calls, _ = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertEqual(out, {})
        self.assertNotIn("register", calls)
        self.assertNotIn("heartbeat", calls)
        self.assertNotIn("inbox", calls)
        self.assertIn("error:state", self.log_text())

    def test_preinv_listening_injects_inbox_digest(self) -> None:
        scenario = {"whoami": _row("busy", "normal"), "inbox": {"count": 1, "digest": "hello mail"}}
        out, calls, _ = self.run_hook(self.payload("PreInvocation", invocationNum=1), scenario)
        self.assertIn("inbox", calls)
        steps = out.get("injectSteps") or []
        self.assertEqual(steps[0]["systemMessage"]["systemMessage"], "hello mail")

    def test_log_one_line_per_invocation_and_mode_0600(self) -> None:
        self.run_hook(self.payload("SessionStart"), {})
        self.run_hook(self.payload("SessionStart"), {})
        lines = [ln for ln in self.log_text().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 2)
        mode = stat.S_IMODE(self.log_path().stat().st_mode)
        self.assertEqual(mode, 0o600)

    def test_log_excludes_message_bodies_and_full_cwd(self) -> None:
        scenario = {"whoami": _row("busy", "normal"), "inbox": {"count": 1, "digest": "SECRET-BODY"}}
        self.run_hook(
            self.payload("PreInvocation", cwd="/tmp/secretproj", invocationNum=1),
            scenario,
        )
        log = self.log_text()
        self.assertNotIn("SECRET-BODY", log)
        self.assertNotIn("/tmp/secretproj", log)

    def test_log_symlink_refused(self) -> None:
        self.bus_dir.mkdir(parents=True)
        target = self.tmp / "target.txt"
        target.write_text("ORIGINAL\n")
        self.log_path().symlink_to(target)
        out, _calls, _ = self.run_hook(self.payload("SessionStart"), {})
        self.assertEqual(out, {})
        self.assertEqual(target.read_text(), "ORIGINAL\n")

    def test_log_fifo_does_not_stall(self) -> None:
        self.bus_dir.mkdir(parents=True)
        os.mkfifo(self.log_path())
        out, _calls, elapsed = self.run_hook(self.payload("SessionStart"), {}, timeout=10.0)
        self.assertEqual(out, {})
        self.assertLess(elapsed, 10.0)

    def test_log_rotation(self) -> None:
        self.bus_dir.mkdir(parents=True)
        self.log_path().write_text("x" * (300 * 1024) + "\n")
        self.run_hook(self.payload("SessionStart"), {})
        self.assertTrue((self.bus_dir / "agy-hook.log.1").is_file())
        self.assertLess(self.log_path().stat().st_size, 300 * 1024)
        self.assertIn("outcome=registered", self.log_text())

    def test_log_env_off_writes_nothing(self) -> None:
        self.run_hook(
            self.payload("SessionStart"), {},
            extra_env={"AGENT_BUS_AGY_HOOK_LOG": "off"},
        )
        self.assertFalse(self.log_path().exists())

    def test_shared_deadline_bounds_slow_bus(self) -> None:
        scenario = {"whoami_sleep": 3}
        out, calls, elapsed = self.run_hook(
            self.payload("PreInvocation"),
            scenario,
            extra_env={"AGENT_BUS_AGY_HOOK_DEADLINE": "1"},
            timeout=10.0,
        )
        self.assertEqual(out, {})
        self.assertLess(elapsed, 3.0)
        self.assertNotIn("heartbeat", calls)


if __name__ == "__main__":
    unittest.main()
