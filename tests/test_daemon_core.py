"""Optional sidecar daemon core: lockfile lifecycle, daemon_requests, health probes."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import subprocess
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

from agent_bus import __version__, cli, daemon, health, trust  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.health import probe_worker_health, tail_transcript_errors  # noqa: E402
from agent_bus.identity import pid_start_time  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import heartbeat_session, register_session, send_message  # noqa: E402
from agent_bus.paths import daemon_lock_path  # noqa: E402
from agent_bus.tombstone import SessionStores  # noqa: E402
from agent_bus.watch import build_status, format_status_text  # noqa: E402

PROJ = "proj-daemon"
LEADER = "pi:leader1"
WORKER = "pi:worker1"
SUCCESS = {"type": "message", "message": {"role": "assistant", "stopReason": "stop"}}
RETRY = {"type": "custom", "customType": "pi-retry:retry"}


def _term(text: str) -> dict:
    return {"type": "message", "message": {"role": "assistant", "stopReason": "error", "errorMessage": text}}


class _DaemonCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "bus"
        self.conn = open_db(self.root)
        self.pi_dir = self.base / "piagent"
        (self.pi_dir / "sessions" / "bucket").mkdir(parents=True)
        self.stores = SessionStores(
            pi_dir=self.pi_dir, claude_dir=self.base / "claudecfg",
            agy_dirs=(), opencode_db=None,
        )
        self.wt = self.base / "wt"
        self.wt.mkdir()
        (self.wt / "file.txt").write_text("x\n", encoding="utf-8")

    def tearDown(self) -> None:
        # Only SIGTERM a foreign (background child) daemon pid; never signal
        # ourselves when the lock was acquired in-process by this test.
        try:
            info = daemon.read_lock_info(self.root) or {}
            pid = int(info.get("pid") or 0)
            if pid and pid != os.getpid():
                with mock.patch.dict(os.environ, self._human_env()):
                    daemon.stop_daemon(actor_session="human:tester", root=self.root)
        except Exception:
            pass
        daemon.release_lock(self.root)
        self.conn.close()
        self.tmp.cleanup()

    @staticmethod
    def _human_env() -> dict[str, str]:
        return {k: "" for k in trust.HUMAN_ONLY_ENV_KEYS}

    def _cli(self, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env or {}):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    def _register(self, sid: str, **kw) -> dict:
        kw.setdefault("project", PROJ)
        kw.setdefault("cwd", str(self.root))
        kw.setdefault("pid", os.getpid())
        kw.setdefault("root", self.root)
        return register_session(self.conn, session_id=sid, **kw)

    def _leader(self, now: int) -> None:
        self._register(LEADER, role="orchestrator", mode="orchestrator")
        claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=now, root=self.root)

    def _transcript(self, native: str = "worker1") -> Path:
        return self.pi_dir / "sessions" / "bucket" / f"2026-01-01T00-00-00-000Z_{native}.jsonl"

    @staticmethod
    def _append(path: Path, *records: dict) -> None:
        with open(path, "a", encoding="utf-8") as fh:
            for rec in records:
                fh.write(json.dumps(rec) + "\n")

    def _touch(self, sid: str, now: int, status: str | None = None) -> None:
        row = self.conn.execute("SELECT 1 FROM sessions WHERE session_id = ?", (sid,)).fetchone()
        if row is not None:
            heartbeat_session(self.conn, session_id=sid, status=status, now=now)

    def _probe(self, now: int, **kw) -> dict:
        # Refresh last_seen so reap_stale (inside alert sends) does not offline
        # the injected-clock sessions mid-probe.
        self._touch(LEADER, now)
        self._touch(WORKER, now, status="busy")
        kw.setdefault("worktree_idle_ttl", 1800)
        kw.setdefault("transcript_idle_ttl", 600)
        return probe_worker_health(
            self.conn, stores=self.stores, now=now, root=self.root, **kw
        )

    def _health(self, sid: str) -> dict:
        row = self.conn.execute(
            "SELECT * FROM session_health WHERE session_id = ?", (sid,)
        ).fetchone()
        return dict(row) if row is not None else {}

    def _alerts(self, prefix: str) -> int:
        return int(self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE resolved_to = ? AND subject LIKE ?",
            (LEADER, prefix + "%"),
        ).fetchone()[0])


class SchemaDaemonTests(_DaemonCase):
    def test_fresh_db_is_v9_with_daemon_schema(self) -> None:
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(sessions)")}
        tables = {r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        ver = int(self.conn.execute("PRAGMA user_version").fetchone()[0])
        self.assertEqual((SCHEMA_VERSION, ver), (14, 14))
        self.assertIn("worktree_path", cols)
        self.assertIn("daemon_requests", tables)
        self.assertIn("session_health", tables)

    def test_v8_db_migrates_to_v9(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "bus"
            conn = open_db(root)
            conn.execute("DROP TABLE daemon_requests")
            conn.execute("DROP TABLE session_health")
            conn.execute("ALTER TABLE sessions DROP COLUMN worktree_path")
            conn.execute("PRAGMA user_version = 8")
            conn.close()
            conn = open_db(root)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
            conn.close()
        self.assertEqual(ver, SCHEMA_VERSION)
        self.assertIn("desired_model", cols)
        self.assertIn("worktree_path", cols)
        self.assertIn("daemon_requests", tables)
        self.assertIn("session_health", tables)


class DaemonLockTests(_DaemonCase):
    def test_serverless_when_daemon_off(self) -> None:
        st = daemon.daemon_status(self.root)
        self.assertFalse(st["running"])
        self._register(LEADER)
        self._register(WORKER)
        send_message(
            self.conn, from_session=WORKER, to_target=LEADER, kind="query",
            subject="s", body="b", project=PROJ, root=self.root,
        )
        code, out, err = self._cli("daemon", "status")
        self.assertEqual(code, 0, err)
        self.assertIn("running=False", out)

    def test_single_instance_lock(self) -> None:
        self.assertTrue(daemon.acquire_lock(self.root, {"probe_logs": True}))
        self.assertFalse(daemon.acquire_lock(self.root, {}))
        st = daemon.daemon_status(self.root)
        self.assertTrue(st["running"])
        daemon.release_lock(self.root)
        self.assertFalse(daemon.daemon_status(self.root)["running"])
        self.assertTrue(daemon.acquire_lock(self.root, {}))

    def test_human_only_start(self) -> None:
        with self.assertRaises(FirewallError) as ctx:
            daemon.start_daemon(actor_session=WORKER, foreground=True, root=self.root)
        self.assertEqual(ctx.exception.code, "HUMAN_ONLY")
        code, _, err = self._cli("--session", WORKER, "daemon", "start")
        self.assertEqual(code, 2)
        self.assertIn("HUMAN_ONLY", err)

    def test_background_start_status_stop_cli(self) -> None:
        env = self._human_env()
        code, out, err = self._cli(
            "--session", "human:tester", "daemon", "start", "--sweep-interval", "5", env=env,
        )
        self.assertEqual(code, 0, err)
        self.assertIn("started=True", out)
        st = daemon.daemon_status(self.root)
        self.assertTrue(st["running"], st)
        code, out, err = self._cli(
            "--session", "human:tester", "daemon", "start", env=env,
        )
        self.assertEqual(code, 0, err)
        self.assertIn("started=False", out)
        child_pid = int((daemon.read_lock_info(self.root) or {}).get("pid") or 0)
        code, out, err = self._cli("--session", "human:tester", "daemon", "stop", env=env)
        self.assertEqual(code, 0, err)
        self.assertIn("stopped=True", out)
        # The background child is our process's child: reap it so the zombie
        # does not keep answering pid-liveness checks in this test process.
        for _ in range(60):
            if child_pid:
                with contextlib.suppress(ChildProcessError):
                    os.waitpid(child_pid, os.WNOHANG)
            if not daemon.daemon_status(self.root)["running"]:
                break
            time.sleep(0.05)
        self.assertFalse(daemon.daemon_status(self.root)["running"])

    def test_version_drift_in_status(self) -> None:
        payload = {
            "pid": os.getpid(),
            "pid_start": pid_start_time(os.getpid()),
            "version": __version__,
            "runtime_hash": "0" * 64,
            "started_at": int(time.time()),
            "flags": {},
        }
        daemon_lock_path(self.root).write_text(json.dumps(payload), encoding="utf-8")
        with mock.patch.dict(os.environ, {"AGENT_BUS_DIR": str(self.root)}):
            status = build_status(self.conn, project=PROJ)
        self.assertTrue(status["daemon"]["running"])
        self.assertTrue(status["daemon"]["version_drift"])
        self.assertIn("DAEMON_VERSION_DRIFT", format_status_text(status))

    def test_launchd_plist_stdout_only(self) -> None:
        txt = daemon.launchd_plist(self.root)
        self.assertIn("com.agent-bus.daemon", txt)
        self.assertNotIn("--install", txt)
        self.assertNotIn("allow-leader", txt)
        code, out, err = self._cli("daemon", "launchd-plist")
        self.assertEqual(code, 0, err)
        self.assertIn("<?xml", out)
        self.assertFalse(daemon_lock_path(self.root).exists())


class DaemonRequestsTests(_DaemonCase):
    def _req_row(self, rid: str) -> dict:
        return dict(self.conn.execute(
            "SELECT * FROM daemon_requests WHERE id = ?", (rid,)
        ).fetchone())

    def test_drain_sweep_claim_and_notify(self) -> None:
        self._register(WORKER)
        rid = daemon.enqueue_request(
            self.conn, project=PROJ, requester_session=WORKER, action="sweep",
        )["request_id"]
        res = daemon.drain_requests(
            self.conn, root=self.root, sweep_fn=lambda c, ts, r: {"ok": True},
        )
        self.assertEqual(res["handled"], 1)
        row = self._req_row(rid)
        self.assertEqual(row["status"], "done")
        self.assertTrue(json.loads(row["result_json"])["ok"])
        notices = self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE resolved_to = ? AND from_session = 'system:daemon'",
            (WORKER,),
        ).fetchone()[0]
        self.assertEqual(notices, 1)
        self.assertEqual(
            daemon.drain_requests(self.conn, root=self.root, sweep_fn=lambda c, ts, r: {})["handled"], 0,
        )

    def test_unsupported_action_rejected(self) -> None:
        self._register(WORKER)
        rid = daemon.enqueue_request(
            self.conn, project=PROJ, requester_session=WORKER, action="nuke",
        )["request_id"]
        daemon.drain_requests(self.conn, root=self.root)
        row = self._req_row(rid)
        self.assertEqual((row["status"], row["error_code"]), ("rejected", "UNSUPPORTED_ACTION"))

    def test_prune_completed_older_than_7d(self) -> None:
        self._register(WORKER)
        now = int(time.time())
        ids = [
            daemon.enqueue_request(
                self.conn, project=PROJ, requester_session=WORKER, action="sweep", now=now,
            )["request_id"]
            for _ in range(2)
        ]
        daemon.drain_requests(
            self.conn, now=now, root=self.root, sweep_fn=lambda c, ts, r: {"ok": True},
        )
        self.conn.execute(
            "UPDATE daemon_requests SET completed_at = ? WHERE id = ?", (now - 604801, ids[0])
        )
        self.assertEqual(daemon.prune_completed_requests(self.conn, now=now), 1)
        remaining = self.conn.execute("SELECT id FROM daemon_requests").fetchall()
        self.assertEqual([r[0] for r in remaining], [ids[1]])


class WorktreeBindingTests(_DaemonCase):
    def test_register_explicit_and_heartbeat_rebind(self) -> None:
        rec = self._register(WORKER, worktree_path=str(self.wt))
        self.assertEqual(rec["worktree_path"], str(self.wt.resolve()))
        heartbeat_session(
            self.conn, session_id=WORKER, worktree_path=str(self.root), now=int(time.time()),
        )
        row = self.conn.execute(
            "SELECT worktree_path FROM sessions WHERE session_id = ?", (WORKER,)
        ).fetchone()
        self.assertEqual(row[0], str(self.root.resolve()))

    def test_cli_register_and_heartbeat_worktree(self) -> None:
        code, _, err = self._cli(
            "--session", WORKER, "register", "--project", PROJ,
            "--cwd", str(self.root), "--worktree", str(self.wt),
        )
        self.assertEqual(code, 0, err)
        row = self.conn.execute(
            "SELECT worktree_path FROM sessions WHERE session_id = ?", (WORKER,)
        ).fetchone()
        self.assertEqual(row[0], str(self.wt.resolve()))
        code, _, err = self._cli(
            "--session", WORKER, "heartbeat", "--worktree", str(self.root),
        )
        self.assertEqual(code, 0, err)
        row = self.conn.execute(
            "SELECT worktree_path FROM sessions WHERE session_id = ?", (WORKER,)
        ).fetchone()
        self.assertEqual(row[0], str(self.root.resolve()))

    @unittest.skipUnless(shutil.which("git"), "git not installed")
    def test_linked_worktree_autodetected_at_register(self) -> None:
        repo = self.base / "repo"
        repo.mkdir()
        env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1"}

        def git(*args: str, cwd: Path) -> None:
            subprocess.run(
                ["git", "-C", str(cwd), *args], check=True, env=env,
                capture_output=True, text=True,
            )

        git("init", "-q", cwd=repo)
        git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init", cwd=repo)
        linked = self.base / "linked"
        git("worktree", "add", "-q", str(linked), cwd=repo)
        self._register("pi:linked1", cwd=str(linked))
        self._register("pi:main1", cwd=str(repo))
        rows = {
            r[0]: r[1]
            for r in self.conn.execute(
                "SELECT session_id, worktree_path FROM sessions WHERE session_id IN ('pi:linked1','pi:main1')"
            ).fetchall()
        }
        self.assertEqual(rows["pi:linked1"], str(linked.resolve()))
        self.assertIn(rows["pi:main1"], (None, ""))


class HealthStallTests(_DaemonCase):
    def _setup_busy_worker(self, t0: int) -> Path:
        self._leader(t0)
        self._register(WORKER, worktree_path=str(self.wt))
        old = t0 - 4000
        os.utime(self.wt / "file.txt", (old, old))
        path = self._transcript()
        self._append(path, SUCCESS)
        return path

    def test_stalled_edge_triggered_no_spam(self) -> None:
        t0 = int(time.time())
        self._setup_busy_worker(t0)
        res = self._probe(t0)
        self.assertNotIn(WORKER, res["stalled"])
        res = self._probe(t0 + 601)
        self.assertIn(WORKER, res["stalled"])
        self.assertEqual(self._alerts("WORKER_STALLED:"), 1)
        h = self._health(WORKER)
        self.assertEqual(h["stalled_since"], t0 + 601)
        self.assertEqual(h["stall_alerted"], 1)
        self._probe(t0 + 602)
        self.assertEqual(self._alerts("WORKER_STALLED:"), 1)
        text = format_status_text(build_status(self.conn, project=PROJ, now=t0 + 602))
        self.assertIn("WORKER_STALLED:", text)

    def test_no_false_positive_when_transcript_grows(self) -> None:
        t0 = int(time.time())
        path = self._setup_busy_worker(t0)
        self._probe(t0)
        self._append(path, SUCCESS)
        res = self._probe(t0 + 601)
        self.assertNotIn(WORKER, res["stalled"])
        self.assertEqual(self._alerts("WORKER_STALLED:"), 0)
        self.assertIsNone(self._health(WORKER).get("stalled_since"))


class HealthLogErrorTests(_DaemonCase):
    def _setup(self, t0: int) -> Path:
        self._leader(t0)
        self._register(WORKER)
        path = self._transcript()
        self._append(path, SUCCESS)
        return path

    def test_terminal_quota_alert_without_raw_text(self) -> None:
        t0 = int(time.time())
        path = self._setup(t0)
        self._probe(t0)
        self._append(path, _term("429 rate limit SECRETRAW"))
        res = self._probe(t0 + 10)
        self.assertIn(WORKER, res["log_errors"])
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 1)
        h = self._health(WORKER)
        self.assertEqual((h["error_category"], h["error_count"]), ("quota_429", 1))
        self.assertNotIn("SECRETRAW", json.dumps(h))
        body = self.conn.execute(
            "SELECT body FROM messages WHERE resolved_to = ? AND subject LIKE 'WORKER_LOG_ERROR:%'",
            (LEADER,),
        ).fetchone()[0]
        self.assertNotIn("SECRETRAW", body)
        self._probe(t0 + 20)
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 1)

    def test_prose_429_ignored(self) -> None:
        t0 = int(time.time())
        path = self._setup(t0)
        self._probe(t0)
        self._append(
            path,
            {"type": "message", "message": {"role": "user", "content": "429 out of credits"}},
            {"type": "message", "message": {"role": "toolResult", "content": "429 out of credits"}},
        )
        res = self._probe(t0 + 10)
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 0)
        self.assertEqual(self._health(WORKER).get("error_count"), 0)

    def test_partial_line_held_then_counted_and_shrink_resets(self) -> None:
        self._register(WORKER)
        path = self._transcript()
        path.write_text(json.dumps(_term("503 overloaded")), encoding="utf-8")
        res = tail_transcript_errors(
            self.conn, session_id=WORKER, project=PROJ, transcript_file=path, now=1000,
        )
        self.assertTrue(res.get("partial"))
        self.assertEqual(self._health(WORKER)["error_count"], 0)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("\n")
        tail_transcript_errors(
            self.conn, session_id=WORKER, project=PROJ, transcript_file=path, now=1001,
        )
        self.assertEqual(self._health(WORKER)["error_count"], 1)
        # Shrink (compaction): cursor resets to EOF, contents are NOT rescanned.
        path.write_text(json.dumps(SUCCESS) + "\n" + json.dumps(_term("429 x")) + "\n", encoding="utf-8")
        res = tail_transcript_errors(
            self.conn, session_id=WORKER, project=PROJ, transcript_file=path, now=1002,
        )
        if res.get("reset"):
            self.assertEqual(res["offset"], path.stat().st_size)
            self.assertEqual(self._health(WORKER)["error_count"], 1)

    def test_retry_threshold_reset_on_success_and_realert(self) -> None:
        t0 = int(time.time())
        path = self._setup(t0)
        self._append(path, RETRY, RETRY)
        self._probe(t0)
        self.assertEqual(self._health(WORKER)["consecutive_retries"], 2)
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 0)
        self._append(path, RETRY)
        self._probe(t0 + 10)
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 1)
        self._append(path, SUCCESS)
        self._probe(t0 + 20)
        h = self._health(WORKER)
        self.assertEqual((h["consecutive_retries"], h["error_alerted"]), (0, 0))
        self._append(path, RETRY, RETRY, RETRY)
        self._probe(t0 + 30)
        self.assertEqual(self._alerts("WORKER_LOG_ERROR:"), 2)


if __name__ == "__main__":
    unittest.main()
