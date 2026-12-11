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
    if scenario.get("whoami_sleep") and not (
        scenario.get("whoami_sleep_after_register") and " register " not in (" " + prior)
    ):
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
    rc = int(scenario.get("inbox_rc", 0))
    if rc:
        print("stub inbox fail", file=sys.stderr)
    else:
        print(json.dumps(scenario.get("inbox", {"count": 0})))
    sys.exit(rc)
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
        # Shebang the running interpreter directly: /usr/bin/env python3 is the slow
        # macOS CLT shim and would eat the shared-deadline test's timing margins.
        self.local_bin.write_text(STUB_SCRIPT.replace("#!/usr/bin/env python3", "#!" + sys.executable))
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
        runtime_bin.write_text(STUB_SCRIPT.replace("#!/usr/bin/env python3", "#!" + sys.executable))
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
        self.bus_dir.chmod(0o700)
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


    def test_timeout_logs_timeout_without_argv(self) -> None:
        scenario = {"whoami_sleep": 3}
        out, _calls, _elapsed = self.run_hook(
            self.payload("PreInvocation"),
            scenario,
            extra_env={"AGENT_BUS_AGY_HOOK_DEADLINE": "1", "AGENT_BUS_ALIAS": "SECRETALIAS"},
            timeout=10.0,
        )
        self.assertEqual(out, {})
        log = self.log_text()
        self.assertIn("err=timeout", log)
        self.assertNotIn("--cwd", log)
        self.assertNotIn("--alias", log)
        self.assertNotIn("SECRETALIAS", log)
        self.assertNotIn(str(self.home), log)

    def test_top_level_guard_nul_byte_in_cwd(self) -> None:
        out, _calls, _elapsed = self.run_hook(
            self.payload("SessionStart", cwd="/tmp/\x00proj"), {}
        )
        self.assertEqual(out, {})
        log = self.log_text()
        self.assertIn("error:exception", log)
        self.assertIn("ValueError", log)

    def test_log_symlinked_root_refused(self) -> None:
        real = self.tmp / "real-bus"
        real.mkdir()
        link = self.tmp / "bus-link"
        link.symlink_to(real, target_is_directory=True)
        out, _calls, _elapsed = self.run_hook(
            self.payload("SessionStart"), {}, extra_env={"AGENT_BUS_DIR": str(link)}
        )
        self.assertEqual(out, {})
        self.assertFalse((real / "agy-hook.log").exists())

    def test_log_group_writable_root_refused(self) -> None:
        self.bus_dir.mkdir(parents=True)
        self.bus_dir.chmod(0o777)
        out, _calls, _elapsed = self.run_hook(self.payload("SessionStart"), {})
        self.assertEqual(out, {})
        self.assertFalse(self.log_path().exists())

    def test_log_sanitizes_control_chars(self) -> None:
        scenario = {"whoami_rc": 1, "whoami_stderr": "boom\nINJECTED\r\x01line"}
        self.run_hook(self.payload("PreInvocation"), scenario)
        log = self.log_text()
        lines = [ln for ln in log.splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1)
        self.assertNotIn("\x01", log)
        self.assertIn("INJECTED", log)

    def test_stderr_tail_bounded(self) -> None:
        scenario = {"whoami_rc": 1, "whoami_stderr": "x" * 500 + "TAILEND"}
        self.run_hook(self.payload("PreInvocation"), scenario)
        log = self.log_text()
        self.assertIn("TAILEND", log)
        err = log.split("err=", 1)[1].strip()
        self.assertLessEqual(len(err), 200)

    def test_preinv_inbox_failure_logs_error(self) -> None:
        scenario = {"whoami": _row("busy", "normal"), "inbox_rc": 3}
        out, calls, _elapsed = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertEqual(out, {})
        self.assertIn("inbox", calls)
        self.assertIn("outcome=error:inbox", self.log_text())

    def test_preinv_offline_normal_reregister_honors_listen_off(self) -> None:
        scenario = {
            "whoami": _row("offline", "normal"),
            "whoami_after_register": _row("busy", "off"),
        }
        out, calls, _elapsed = self.run_hook(self.payload("PreInvocation"), scenario)
        self.assertEqual(out, {})
        self.assertIn("register", calls)
        self.assertIn("heartbeat --status busy", calls)
        self.assertNotIn("inbox", calls)
        self.assertIn("outcome=deaf-live", self.log_text())

    def test_preinv_subagent_registers_off(self) -> None:
        scenario = {
            "whoami": {"registered": False, "session": None},
            "whoami_after_register": _row("busy", "off"),
        }
        out, calls, _elapsed = self.run_hook(
            self.payload("PreInvocation", isSubagent=True, invocationNum=1), scenario
        )
        self.assertEqual(out, {})
        self.assertIn("--listen off", calls)
        self.assertIn("--role subagent", calls)
        self.assertNotIn("inbox", calls)
        self.assertIn("outcome=deaf-live", self.log_text())

    def test_stop_live_normal_heartbeats_idle(self) -> None:
        scenario = {"whoami": _row("busy", "normal"), "inbox": {"count": 0}}
        out, calls, _elapsed = self.run_hook(
            self.payload("Stop", terminationReason="ERROR"), scenario
        )
        self.assertEqual(out, {})
        self.assertIn("heartbeat --status idle", calls)
        self.assertIn("outcome=ok", self.log_text())

    def test_stop_offline_off_no_heartbeat(self) -> None:
        scenario = {"whoami": _row("offline", "off")}
        out, calls, _elapsed = self.run_hook(self.payload("Stop"), scenario)
        self.assertEqual(out, {})
        self.assertNotIn("heartbeat", calls)
        self.assertIn("bail:off-or-subagent", self.log_text())

    def test_stop_live_off_no_heartbeat(self) -> None:
        scenario = {"whoami": _row("busy", "off")}
        out, calls, _elapsed = self.run_hook(self.payload("Stop"), scenario)
        self.assertEqual(out, {})
        self.assertNotIn("heartbeat", calls)
        self.assertIn("bail:off-or-subagent", self.log_text())

    def test_stop_subagent_payload_bails_without_calls(self) -> None:
        out, calls, _elapsed = self.run_hook(
            self.payload("Stop", isSubagent=True), {}
        )
        self.assertEqual(out, {})
        self.assertEqual(calls, "")
        self.assertIn("bail:continuation-or-subagent", self.log_text())

    def test_shared_deadline_across_calls(self) -> None:
        # First whoami is fast (missing) and register is fast, but the SECOND whoami
        # (after register) sleeps 5s. With ONE shared 3.5s deadline for the whole
        # invocation it is cut at ~3.5s total; a fresh per-call deadline would let it
        # run the full 3.5s on its own (~5.8s total). Process-spawn overhead varies
        # widely on this machine, so the design relies on the absolute deadline, not
        # on sleep arithmetic: fast calls have seconds of margin either way.
        scenario = {
            "whoami_sleep": 5,
            "whoami_sleep_after_register": True,
            "whoami": {"registered": False, "session": None},
        }
        out, calls, elapsed = self.run_hook(
            self.payload("PreInvocation"),
            scenario,
            extra_env={"AGENT_BUS_AGY_HOOK_DEADLINE": "3.5"},
            timeout=15.0,
        )
        self.assertEqual(out, {})
        self.assertIn("register", calls)
        self.assertLess(elapsed, 4.4)
        log = self.log_text()
        self.assertIn("error:state", log)
        self.assertIn("timeout", log)

    def test_bus_bin_skips_directory(self) -> None:
        runtime_bin = self.home / ".local/lib/agent-bus/bin/agent-bus"
        runtime_bin.parent.mkdir(parents=True)
        runtime_bin.write_text(STUB_SCRIPT.replace("#!/usr/bin/env python3", "#!" + sys.executable))
        runtime_bin.chmod(0o755)
        self.local_bin.unlink()
        self.local_bin.mkdir()
        self.local_bin.chmod(0o755)
        _out, calls, _elapsed = self.run_hook(self.payload("SessionStart"), {})
        self.assertIn("register", calls)


if __name__ == "__main__":
    unittest.main()
