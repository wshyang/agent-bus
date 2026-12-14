#!/usr/bin/env python3
"""Stdlib unittest suite for tools/agent-bus-ui (no server subprocess).

Boots the UI server in-process against a temp bus root + a fake
``agent-bus`` CLI stub on PATH that records argv/env and emits canned
JSON. Run: python3 -m unittest discover -s tools/agent-bus-ui/tests -v
"""

from __future__ import annotations

import http.client
import importlib.util
import json
import os
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
UI_DIR = HERE.parent
SERVER_PY = UI_DIR / "server.py"
STATIC_DIR = UI_DIR / "static"

spec = importlib.util.spec_from_file_location("ui_server", SERVER_PY)
ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)

STUB = r"""#!/usr/bin/env python3
import json, os, subprocess, sys, time
record = os.environ.get("UI_STUB_RECORD", "")
argv = sys.argv[1:]
entry = {
    "argv": argv,
    "marker": os.environ.get("UI_TEST_MARKER"),
    "harness_keys": [k for k in (
        "PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID",
        "OPENCODE_SESSION_ID", "AGENT_BUS_SESSION_ID", "AGENT_BUS_HARNESS",
        "AGENT_BUS_NATIVE_SESSION_ID") if k in os.environ],
}
if record:
    with open(record, "a") as fh:
        fh.write(json.dumps(entry) + "\n")
if os.environ.get("UI_STUB_FAIL"):
    print("stub boom", file=sys.stderr)
    sys.exit(2)
verbs = ("peers", "monitor", "board", "trust", "block", "allowlist",
         "daemon", "leader", "listen", "gc", "post", "send", "tasks")
verb = next((a for a in argv if a in verbs), "")
rest = argv[argv.index(verb):] if verb else []
fail_verb = os.environ.get("UI_STUB_FAIL_VERB", "")
if fail_verb and verb == fail_verb:
    targets = os.environ.get("UI_STUB_FAIL_VERB_N", "1").split(",")
    count = 0
    if record and os.path.exists(record):
        for line in open(record):
            try:
                seen_entry = json.loads(line)
            except Exception:
                continue
            if fail_verb in seen_entry.get("argv", []):
                count += 1
    if str(count) in targets:
        print("stub boom", file=sys.stderr)
        sys.exit(2)
if verb == "daemon" and len(rest) > 1 and rest[1] == "start":
    subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     stdin=subprocess.DEVNULL, start_new_session=True)
    print(json.dumps({"started": True}))
elif verb == "peers":
    print(json.dumps([]))
elif verb == "monitor":
    print(json.dumps({"count": 0, "findings": []}))
elif verb == "board":
    print(json.dumps({"posts": []}))
elif verb == "daemon":
    print(json.dumps({"running": False}))
elif verb == "leader":
    print(json.dumps({}))
elif verb in ("post", "send"):
    n = sum(1 for _ in open(record)) if record and os.path.exists(record) else 0
    print(json.dumps({"id": f"msg-{n}", "ok": True}))
else:
    print(json.dumps({"ok": True}))
"""


def make_bus_db(root: Path, omit_table: str | None = None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    db = root / "bus.db"
    conn = sqlite3.connect(db)
    conn.execute("PRAGMA user_version = 9")
    for table, columns in ui.REQUIRED_SCHEMA.items():
        if table == omit_table:
            continue
        cols = ", ".join(f"{c} TEXT" for c in sorted(columns))
        conn.execute(f"CREATE TABLE {table} ({cols})")
    conn.commit()
    conn.close()
    os.chmod(db, 0o644)
    return db


class UITestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        base = Path(cls.tmp.name)
        cls.root = base / "bus"
        make_bus_db(cls.root)
        (cls.root / "artifacts").mkdir(exist_ok=True)
        (cls.root / "artifacts" / "hello.txt").write_text("hi artifact\n")
        # outside-the-spool secret for traversal / symlink tests
        cls.outside = base / "secret.txt"
        cls.outside.write_text("secret\n")

        cls.stub_bin = base / "bin"
        cls.stub_bin.mkdir()
        stub = cls.stub_bin / "agent-bus"
        stub.write_text(STUB)
        stub.chmod(0o755)
        cls.record = base / "record.jsonl"
        cls.record.write_text("")

        cls._saved_env = {k: os.environ.get(k) for k in
                          ("PATH", "UI_STUB_RECORD", "UI_TEST_MARKER", "UI_STUB_FAIL",
                           "UI_STUB_FAIL_VERB", "UI_STUB_FAIL_VERB_N")}
        os.environ["PATH"] = str(cls.stub_bin) + os.pathsep + os.environ["PATH"]
        os.environ["UI_STUB_RECORD"] = str(cls.record)
        os.environ["UI_TEST_MARKER"] = "marker-123"
        os.environ.pop("UI_STUB_FAIL", None)

        cls.srv = ui.make_server(cls.root, port=0)
        cls.port = cls.srv.server_address[1]
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown_event.set()
        cls.srv.shutdown()
        cls.srv.server_close()
        for key, val in cls._saved_env.items():
            if val is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = val
        cls.tmp.cleanup()

    def setUp(self):
        self.record.write_text("")
        os.environ.pop("UI_STUB_FAIL", None)
        os.environ.pop("UI_STUB_FAIL_VERB", None)
        os.environ.pop("UI_STUB_FAIL_VERB_N", None)
        conn = sqlite3.connect(self.root / "bus.db")
        conn.execute("DELETE FROM swarm_tasks")
        conn.execute("DELETE FROM swarm_runs")
        conn.commit()
        conn.close()

    # -- helpers ------------------------------------------------------------
    def request(self, method, path, body=None, token="good", host=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = dict(headers or {})
        if token == "good":
            hdrs.setdefault(ui.TOKEN_HEADER, self.srv.token)
        elif token:
            hdrs[ui.TOKEN_HEADER] = token
        payload = None
        if body is not None:
            payload = body if isinstance(body, (bytes, str)) else json.dumps(body)
            hdrs.setdefault("Content-Type", "application/json")
        if host is not None:
            conn.putrequest(method, path, skip_host=True)
            conn.putheader("Host", host)
            for k, v in hdrs.items():
                conn.putheader(k, v)
            if payload is not None:
                conn.putheader("Content-Length", str(len(payload)))
            conn.endheaders(payload.encode() if isinstance(payload, str) else payload)
        else:
            conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp, data

    def records(self):
        text = self.record.read_text().strip()
        return [json.loads(line) for line in text.splitlines()] if text else []

    # -- builder seeding ------------------------------------------------------
    def seed_run(self, run_id="run_1", title="My Run", status="active"):
        conn = sqlite3.connect(self.root / "bus.db")
        conn.execute(
            "INSERT INTO swarm_runs (id, title, verifier_target, status) VALUES (?, ?, ?, ?)",
            (run_id, title, "", status),
        )
        conn.commit()
        conn.close()

    def seed_task(self, task_id, run_id="run_1", title=None, state="pending",
                  depends_on=None, verifier="", worktree="",
                  project="agent-bus", updated_at=100, depends_raw=None,
                  owner=""):
        conn = sqlite3.connect(self.root / "bus.db")
        cols = {r[1] for r in conn.execute("PRAGMA table_info(swarm_tasks)")}
        row = {
            "id": task_id, "run_id": run_id, "project": project,
            "title": title or task_id, "state": state,
            "owner_session_id": owner, "verifier_target": verifier,
            "linked_message_id": "", "worktree_name": worktree,
            "artifact_path": "", "wave_id": "", "merged_at": None,
            "depends_on_json": (depends_raw if depends_raw is not None
                                else json.dumps(depends_on or [])),
            "updated_at": updated_at,
        }
        present = {k: v for k, v in row.items() if k in cols}
        names = ", ".join(sorted(present))
        placeholders = ", ".join("?" for _ in present)
        conn.execute(f"INSERT INTO swarm_tasks ({names}) VALUES ({placeholders})",
                     tuple(present[k] for k in sorted(present)))
        conn.commit()
        conn.close()

    def suffixes(self):
        return [r["argv"][3:] for r in self.records()]

    # -- server posture -------------------------------------------------------
    def test_loopback_bind_only(self):
        self.assertEqual(self.srv.server_address[0], "127.0.0.1")

    def test_token_required_on_api(self):
        resp, _ = self.request("GET", "/api/peers", token=None)
        self.assertEqual(resp.status, 403)
        resp, _ = self.request("GET", "/api/peers", token="wrong")
        self.assertEqual(resp.status, 403)
        resp, data = self.request("GET", "/api/peers")
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(data)["exit_code"], 0)

    def test_host_header_rejected(self):
        resp, _ = self.request("GET", "/api/peers", host="evil.example:1234")
        self.assertEqual(resp.status, 403)

    def test_token_rotates_per_launch(self):
        other = ui.make_server(self.root, port=0)
        try:
            self.assertNotEqual(other.token, self.srv.token)
        finally:
            other.server_close()

    def test_headers_present(self):
        resp, _ = self.request("GET", "/api/meta")
        self.assertEqual(resp.status, 200)
        self.assertIn("frame-ancestors 'none'", resp.getheader("Content-Security-Policy"))
        self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")
        self.assertIn("application/json", resp.getheader("Content-Type"))

    def test_static_shell_served(self):
        resp, data = self.request("GET", "/", token=None)
        self.assertEqual(resp.status, 200)
        self.assertIn(b"agent-bus mission control", data)
        resp, data = self.request("GET", "/static/app.js", token=None)
        self.assertEqual(resp.status, 200)
        self.assertIn(ui.TOKEN_HEADER.encode(), data)

    # -- startup refusals -------------------------------------------------------
    def test_startup_refuses_agent_env(self):
        with self.assertRaises(SystemExit) as cm:
            ui.refuse_agent_env({"CLAUDE_CODE_SESSION_ID": "abc"}, stdin_isatty=True)
        self.assertIn("CLAUDE_CODE_SESSION_ID", str(cm.exception))

    def test_startup_refuses_non_tty(self):
        with self.assertRaises(SystemExit) as cm:
            ui.refuse_agent_env({}, stdin_isatty=False)
        self.assertIn("TTY", str(cm.exception))

    def test_schema_guard_fails_closed_naming_table(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "bus"
            make_bus_db(root, omit_table="swarm_tasks")
            with self.assertRaises(SystemExit) as cm:
                ui.make_server(root, port=0)
            self.assertIn("swarm_tasks", str(cm.exception))

    def test_symlinked_bus_db_refused(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "bus"
            db = make_bus_db(root)
            os.remove(db)
            os.symlink(self.root / "bus.db", db)
            with self.assertRaises(SystemExit) as cm:
                ui.check_fs_hardening(root)
            self.assertIn("symlink", str(cm.exception))

    # -- artifact spool -------------------------------------------------------
    def test_artifact_inside_spool_ok(self):
        resp, data = self.request("GET", "/api/artifact?path=hello.txt")
        self.assertEqual(resp.status, 200)
        self.assertEqual(data, b"hi artifact\n")

    def test_artifact_traversal_rejected(self):
        resp, _ = self.request("GET", "/api/artifact?path=" + urllib.parse.quote("../bus.db"))
        self.assertEqual(resp.status, 404)

    def test_artifact_symlink_escape_rejected(self):
        link = self.root / "artifacts" / "escape.txt"
        link.symlink_to(self.outside)
        resp, _ = self.request("GET", "/api/artifact?path=escape.txt")
        self.assertEqual(resp.status, 404)

    # -- CLI passthrough: exact argv, inherited env --------------------------------
    def test_listen_action_argv_and_env_inherited(self):
        resp, data = self.request("POST", "/api/listen",
                                  {"session": "pi:peer-1", "mode": "off"})
        self.assertEqual(resp.status, 200)
        recs = self.records()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["argv"],
                         ["--bus-dir", str(self.root), "--json",
                          "--session", "pi:peer-1", "listen", "off"])
        self.assertEqual(recs[0]["marker"], "marker-123")  # env inherited, not scrubbed
        # Inherited means EXACTLY the test process env reaches the child:
        # harness keys present here (when run under an agent) pass through
        # untouched; the startup gate, not scrubbing, keeps agents out.
        expected_keys = [k for k in ("PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID",
                                     "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID",
                                     "AGENT_BUS_SESSION_ID", "AGENT_BUS_HARNESS",
                                     "AGENT_BUS_NATIVE_SESSION_ID") if k in os.environ]
        self.assertEqual(recs[0]["harness_keys"], expected_keys)

    def test_listen_mode_validated(self):
        resp, _ = self.request("POST", "/api/listen", {"session": "pi:x", "mode": "loud"})
        self.assertEqual(resp.status, 400)

    def test_mutation_argv_matrix(self):
        cases = [
            ("/api/filters/block", {"session": "pi:p", "pattern": "spam:*", "action": "add"},
             ["block", "add", "spam:*", "--for", "pi:p"]),
            ("/api/filters/block", {"session": "pi:p", "pattern": "spam:*", "action": "remove"},
             ["block", "remove", "spam:*", "--for", "pi:p"]),
            ("/api/filters/allowlist", {"session": "pi:p", "action": "set",
                                        "patterns": ["agy:*"], "mode": "mute"},
             ["allowlist", "set", "agy:*", "--mode", "mute", "--for", "pi:p"]),
            ("/api/filters/allowlist", {"session": "pi:p", "action": "off"},
             ["allowlist", "off", "--for", "pi:p"]),
            ("/api/trust/project", {"project": "agent-bus"},
             ["trust", "project", "agent-bus"]),
            ("/api/trust/project", {"project": "agent-bus", "revoke": True},
             ["trust", "project", "agent-bus", "--revoke"]),
            ("/api/daemon", {"action": "start"}, ["daemon", "start"]),
            ("/api/daemon", {"action": "stop"}, ["daemon", "stop"]),
            ("/api/gc", {"dry_run": True}, ["gc", "--dry-run"]),
            ("/api/gc", {"dry_run": False}, ["gc"]),
        ]
        for path, body, expected_suffix in cases:
            with self.subTest(path=path, body=body):
                self.record.write_text("")
                resp, data = self.request("POST", path, body)
                self.assertEqual(resp.status, 200)
                recs = self.records()
                self.assertEqual(len(recs), 1)
                self.assertEqual(recs[0]["argv"][:3],
                                 ["--bus-dir", str(self.root), "--json"])
                self.assertEqual(recs[0]["argv"][3:], expected_suffix)

    def test_cli_nonzero_exit_surfaced(self):
        os.environ["UI_STUB_FAIL"] = "1"
        resp, data = self.request("POST", "/api/gc", {"dry_run": True})
        self.assertEqual(resp.status, 200)
        payload = json.loads(data)
        self.assertEqual(payload["exit_code"], 2)
        self.assertIn("stub boom", payload["stderr"])

    def test_daemon_start_returns_promptly(self):
        start = time.time()
        resp, _ = self.request("POST", "/api/daemon", {"action": "start"})
        elapsed = time.time() - start
        self.assertEqual(resp.status, 200)
        self.assertLess(elapsed, 5)

    def test_post_body_cap_413(self):
        resp, _ = self.request("POST", "/api/gc", b"x" * (ui.MAX_POST_BYTES + 1))
        self.assertEqual(resp.status, 413)

    def test_get_on_action_endpoint_is_404(self):
        resp, _ = self.request("GET", "/api/listen")
        self.assertEqual(resp.status, 404)

    # -- SSE -------------------------------------------------------------------
    def test_events_requires_token(self):
        resp, _ = self.request("GET", "/api/events", token=None)
        self.assertEqual(resp.status, 403)

    def test_events_streams_change(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/api/events", headers={ui.TOKEN_HEADER: self.srv.token})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        self.assertIn("text/event-stream", resp.getheader("Content-Type"))
        with open(self.root / "bus.db", "ab") as fh:
            fh.write(b"x")
        seen = b""
        deadline = time.time() + 4
        while time.time() < deadline and b'"changed": true' not in seen:
            chunk = resp.readline()
            if not chunk:
                break
            seen += chunk
        conn.close()
        self.assertIn(b'"changed": true', seen)
        # Force the handler's next write so it sees the closed socket and
        # releases its SSE slot before later cap tests run.
        with open(self.root / "bus.db", "ab") as fh:
            fh.write(b"y")
        deadline = time.time() + 4
        while time.time() < deadline and self.srv._sse_count:
            time.sleep(0.1)

    def test_sse_cap_16_then_release(self):
        baseline = self.srv._sse_count
        acquired = 0
        while self.srv.try_acquire_sse() and acquired < 64:
            acquired += 1
        self.assertEqual(self.srv._sse_count, ui.SSE_CLIENT_CAP)
        self.assertGreaterEqual(acquired, 1)
        for _ in range(acquired):
            self.srv.release_sse()
        self.assertEqual(self.srv._sse_count, baseline)

    def test_sse_stream_ends_on_shutdown_event(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/api/events", headers={ui.TOKEN_HEADER: self.srv.token})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        done = []

        def drain():
            try:
                while resp.readline():
                    pass
            except Exception:
                pass
            done.append(True)

        t = threading.Thread(target=drain, daemon=True)
        t.start()
        time.sleep(0.3)
        self.srv.shutdown_event.set()
        t.join(timeout=4)
        self.srv.shutdown_event.clear()
        conn.close()
        self.assertTrue(done, "SSE handler did not exit after shutdown event")

    # -- builder: schema guard + /api/tasks parsing ------------------------------
    def test_schema_guard_refuses_missing_depends_on_column(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "bus"
            root.mkdir(parents=True)
            os.chmod(root, 0o700)
            conn = sqlite3.connect(root / "bus.db")
            conn.execute("PRAGMA user_version = 13")
            for table, columns in ui.REQUIRED_SCHEMA.items():
                cols = set(columns)
                if table == "swarm_tasks":
                    cols.discard("depends_on_json")
                conn.execute("CREATE TABLE {} ({})".format(
                    table, ", ".join(f"{c} TEXT" for c in sorted(cols))))
            conn.commit()
            conn.close()
            os.chmod(root / "bus.db", 0o644)
            with self.assertRaises(SystemExit) as cm:
                ui.make_server(root, port=0)
            self.assertIn("swarm_tasks.depends_on_json", str(cm.exception))

    def test_tasks_parses_depends_on_and_malformed_row(self):
        self.seed_run()
        self.seed_task("tsk_a", depends_on=["tsk_b"])
        self.seed_task("tsk_b", depends_raw="{not json")
        resp, data = self.request("GET", "/api/tasks")
        self.assertEqual(resp.status, 200)
        rows = {r["id"]: r for r in json.loads(data)["rows"]}
        self.assertEqual(rows["tsk_a"]["depends_on"], ["tsk_b"])
        self.assertNotIn("depends_on_error", rows["tsk_a"])
        self.assertEqual(rows["tsk_b"]["depends_on"], [])
        self.assertEqual(rows["tsk_b"]["depends_on_error"], "tsk_b")

    # -- builder: create ---------------------------------------------------------
    def test_builder_create_argv_exact_with_depends(self):
        resp, _ = self.request("POST", "/api/builder/tasks", {
            "title": "Build it", "owner": "pi:lead",
            "verifier_t1": "queue:pi/verifier", "worktree": "wt-1",
            "depends_on": ["tsk_a", "tsk_b"], "project": "agent-bus",
        })
        self.assertEqual(resp.status, 200)
        self.assertEqual(self.suffixes(), [[
            "tasks", "add", "--title", "Build it", "--owner", "pi:lead",
            "--verifier", "queue:pi/verifier", "--worktree", "wt-1",
            "--depends-on", "tsk_a,tsk_b", "--project", "agent-bus",
        ]])

    def test_builder_create_minimal_and_validation(self):
        resp, _ = self.request("POST", "/api/builder/tasks", {"title": "Solo"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(self.suffixes(), [["tasks", "add", "--title", "Solo"]])
        for body in ({}, {"title": "  "},
                     {"title": "X", "depends_on": "tsk_a"},
                     {"title": "X", "depends_on": [""]},
                     {"title": "X", "depends_on": [123]}):
            with self.subTest(body=body):
                resp, _ = self.request("POST", "/api/builder/tasks", body)
                self.assertEqual(resp.status, 400)
        self.assertEqual(len(self.records()), 1)  # only the valid create ran

    # -- builder: dispatch ---------------------------------------------------------
    def test_dispatch_unmet_dep_409_and_zero_cli_calls(self):
        self.seed_run()
        self.seed_task("tsk_a", state="working")
        self.seed_task("tsk_b", depends_on=["tsk_a"])
        resp, data = self.request("POST", "/api/dispatch", {
            "project": "agent-bus",
            "items": [{"task_id": "tsk_b", "harness": "pi", "role": "worker"}],
        })
        self.assertEqual(resp.status, 409)
        payload = json.loads(data)
        self.assertEqual(payload["task_id"], "tsk_b")
        self.assertEqual(payload["unmet"], ["tsk_a"])
        self.assertEqual(self.records(), [])

    def test_dispatch_refusals_409_and_zero_cli_calls(self):
        self.seed_run()
        cases = []
        self.seed_task("tsk_working", state="working")
        cases.append("tsk_working")
        self.seed_task("tsk_corrupt", depends_raw="[oops")
        cases.append("tsk_corrupt")
        cases.append("tsk_missing")
        for tid in cases:
            with self.subTest(task_id=tid):
                self.record.write_text("")
                resp, _ = self.request("POST", "/api/dispatch", {
                    "items": [{"task_id": tid, "harness": "pi", "role": "worker"}],
                })
                self.assertEqual(resp.status, 409)
                self.assertEqual(self.records(), [])

    def test_dispatch_ready_roster_first_then_send_exact(self):
        self.seed_run()
        self.seed_task("tsk_a", state="done", updated_at=90)
        self.seed_task("tsk_b", title="Build the thing", depends_on=["tsk_a"],
                       verifier="queue:pi/verifier", worktree="wt-1", updated_at=100)
        resp, data = self.request("POST", "/api/dispatch", {
            "project": "agent-bus",
            "items": [{"task_id": "tsk_b", "harness": "pi", "role": "worker",
                       "model": "claude-sonnet*",
                       "verifier_t2": "queue:claude/reviewer",
                       "expected_artifact": "out/report.md"}],
        })
        self.assertEqual(resp.status, 200)
        payload = json.loads(data)
        self.assertEqual(payload["sent"], ["tsk_b"])
        self.assertEqual(payload["roster_id"], "msg-1")
        suffixes = self.suffixes()
        self.assertEqual(len(suffixes), 2)
        roster = suffixes[0]
        self.assertEqual(roster[:4], ["post", "--subject",
                                      "[#roster] My Run builder dispatch", "--body"])
        self.assertIn("tsk_b", roster[4])
        self.assertIn("depends=tsk_a", roster[4])
        self.assertEqual(roster[5:], ["--project", "agent-bus",
                                      "--idempotency-key", "builder-roster:run_1:100"])
        expected_body = ("SWARM_TASK_ID: tsk_b\nBuild the thing\nWORKTREE: wt-1\n"
                         "EXPECTED_ARTIFACT: out/report.md\n"
                         "T2_VERIFIER: queue:claude/reviewer\nDEPENDS_ON: tsk_a")
        self.assertEqual(suffixes[1], [
            "send", "--to", "queue:pi/worker", "--kind", "task.assign",
            "--subject", "Build the thing", "--body", expected_body,
            "--require-model", "claude-sonnet*",
            "--verifier", "queue:pi/verifier",
            "--idempotency-key", "builder:tsk_b:100",
            "--project", "agent-bus",
        ])

    def test_dispatch_omits_model_and_verifier_when_unset(self):
        self.seed_run()
        self.seed_task("tsk_solo", updated_at=7)
        resp, data = self.request("POST", "/api/dispatch", {
            "items": [{"task_id": "tsk_solo", "harness": "any", "role": "worker"}],
        })
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(data)["sent"], ["tsk_solo"])
        send = self.suffixes()[1]
        self.assertNotIn("--require-model", send)
        self.assertNotIn("--verifier", send)
        self.assertIn("DEPENDS_ON: none", send[send.index("--body") + 1])
        self.assertEqual(send[send.index("--idempotency-key") + 1],
                         "builder:tsk_solo:7")

    def test_dispatch_validation_400s_run_no_cli(self):
        self.seed_run()
        self.seed_task("tsk_b")
        bad_bodies = [
            {},
            {"items": []},
            {"items": [{"task_id": f"tsk_{i}", "harness": "pi", "role": "worker"}
                       for i in range(21)]},
            {"items": [{"task_id": "tsk_b", "harness": "pi"}]},
            {"items": [{"task_id": "tsk_b", "harness": "pi", "role": "worker",
                        "expected_artifact": "x" * 1025}]},
        ]
        for body in bad_bodies:
            with self.subTest(body=str(body)[:60]):
                resp, _ = self.request("POST", "/api/dispatch", body)
                self.assertEqual(resp.status, 400)
        self.assertEqual(self.records(), [])

    def test_dispatch_roster_failure_sends_nothing(self):
        self.seed_run()
        self.seed_task("tsk_b")
        os.environ["UI_STUB_FAIL_VERB"] = "post"
        resp, data = self.request("POST", "/api/dispatch", {
            "items": [{"task_id": "tsk_b", "harness": "pi", "role": "worker"}],
        })
        self.assertEqual(resp.status, 200)
        payload = json.loads(data)
        self.assertEqual(payload["sent"], [])
        self.assertIsNone(payload["roster_id"])
        suffixes = self.suffixes()
        self.assertEqual(len(suffixes), 1)
        self.assertEqual(suffixes[0][0], "post")

    def test_dispatch_second_send_failure_stops_and_reports(self):
        self.seed_run()
        self.seed_task("tsk_1", updated_at=100)
        self.seed_task("tsk_2", updated_at=101)
        os.environ["UI_STUB_FAIL_VERB"] = "send"
        os.environ["UI_STUB_FAIL_VERB_N"] = "2"
        resp, data = self.request("POST", "/api/dispatch", {
            "items": [{"task_id": "tsk_1", "harness": "pi", "role": "worker"},
                      {"task_id": "tsk_2", "harness": "pi", "role": "worker"}],
        })
        self.assertEqual(resp.status, 200)
        payload = json.loads(data)
        self.assertEqual(payload["sent"], ["tsk_1"])
        self.assertEqual(payload["failed"]["task_id"], "tsk_2")
        suffixes = self.suffixes()
        self.assertEqual([s[0] for s in suffixes], ["post", "send", "send"])
        self.assertEqual(suffixes[0][-1], "builder-roster:run_1:101")

    # -- builder: retry / reassign -------------------------------------------------
    def test_retry_reassign_argv_exact_and_validation(self):
        resp, _ = self.request("POST", "/api/builder/retry", {"task_id": "tsk_x"})
        self.assertEqual(resp.status, 200)
        resp, _ = self.request("POST", "/api/builder/reassign",
                               {"task_id": "tsk_x", "owner": "pi:other"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(self.suffixes(), [
            ["tasks", "update", "tsk_x", "--state", "pending"],
            ["tasks", "update", "tsk_x", "--owner", "pi:other"],
        ])
        for path, body in (("/api/builder/retry", {}),
                           ("/api/builder/retry", {"task_id": " "}),
                           ("/api/builder/reassign", {"task_id": "tsk_x"}),
                           ("/api/builder/reassign", {"task_id": "tsk_x", "owner": ""})):
            with self.subTest(path=path, body=body):
                resp, _ = self.request("POST", path, body)
                self.assertEqual(resp.status, 400)
        self.assertEqual(len(self.records()), 2)

    def test_builder_endpoints_require_token(self):
        for path, body in (("/api/builder/tasks", {"title": "X"}),
                           ("/api/dispatch", {"items": [{}]}),
                           ("/api/builder/retry", {"task_id": "tsk_x"}),
                           ("/api/builder/reassign", {"task_id": "t", "owner": "o"})):
            with self.subTest(path=path):
                resp, _ = self.request("POST", path, body, token="wrong")
                self.assertEqual(resp.status, 403)
        self.assertEqual(self.records(), [])

    # -- static audits -------------------------------------------------------------
    def test_no_banned_sinks_in_app_js(self):
        app = (STATIC_DIR / "app.js").read_text()
        for banned in ("inner" + "HTML", "insert" + "Adjacent" + "HTML", "outer" + "HTML"):
            self.assertNotIn(banned, app)

    def test_no_external_urls_in_static(self):
        for path in STATIC_DIR.iterdir():
            text = path.read_text()
            for url in re.findall(r"https?://[^\s\"'`),;]+", text):
                self.assertTrue(
                    url.startswith("http://127.0.0.1") or url.startswith("http://localhost"),
                    f"{path.name}: external URL {url}",
                )

    def test_no_dangerous_calls_in_server(self):
        src = SERVER_PY.read_text()
        self.assertIsNone(re.search(r"shell\s*=\s*True", src))
        self.assertIsNone(re.search(r"os\.system", src))
        self.assertIsNone(re.search(r"(?<![\w])eval\s*\(", src))
        self.assertIsNone(re.search(r"(?<![\w])exec\s*\(", src))
        connect_lines = [l for l in src.splitlines() if "sqlite3.connect" in l]
        self.assertTrue(connect_lines)
        for line in connect_lines:
            self.assertIn("mode=ro", line)

    def test_server_file_owner_checks_present(self):
        src = SERVER_PY.read_text()
        self.assertIn("O_NOFOLLOW", src)
        self.assertIn("S_ISREG", src)
        self.assertIn("os.getuid()", src)

    def test_ui_files_are_not_under_src(self):
        self.assertTrue(str(UI_DIR).endswith(os.path.join("tools", "agent-bus-ui")))
        self.assertNotIn("src", UI_DIR.parts[-3:-1])
        self.assertEqual(stat.S_IMODE(os.stat(SERVER_PY).st_mode) & 0o022, 0)


if __name__ == "__main__":
    unittest.main()
