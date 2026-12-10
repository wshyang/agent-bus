"""Daemon bounded housekeeping: 3-lock reap, worktree/target prune, human-only gc."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import signal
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

from agent_bus import cli, daemon, housekeeping, trust  # noqa: E402
from agent_bus.db import gen_id, open_db  # noqa: E402
from agent_bus.health import probe_worker_health  # noqa: E402
from agent_bus.housekeeping import HousekeepingError  # noqa: E402
from agent_bus.identity import pid_start_time  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.messaging import heartbeat_session, register_session  # noqa: E402
from agent_bus.tombstone import SessionStores  # noqa: E402

PROJ = "proj-hk"
LEADER = "pi:leader1"
WORKER = "pi:worker1"
FAKE_PID = 424242
FAKE_START = "START1"
GIT_ENV = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1"}


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(cwd), *args], check=True, env=GIT_ENV, capture_output=True, text=True)


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "bus"
        self.conn = open_db(self.root)
        self.t0 = int(time.time())
        self.signals: list[tuple[int, int]] = []
        self.starts: dict[int, str | None] = {FAKE_PID: FAKE_START}
        self.comms: dict[int, str | None] = {FAKE_PID: "node"}
        self._pid_seq = 430000

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    # -- seams ---------------------------------------------------------------
    def _signal(self, pid: int, sig: int) -> None:
        self.signals.append((pid, sig))

    def _start(self, pid: int) -> str | None:
        return self.starts.get(pid)

    def _comm(self, pid: int) -> str | None:
        return self.comms.get(pid)

    def _seams(self) -> dict:
        return {"signal_fn": self._signal, "pid_start_fn": self._start, "comm_fn": self._comm}

    # -- fixtures --------------------------------------------------------------
    def _register(self, sid: str, *, fake_pid: bool = True, **kw) -> None:
        kw.setdefault("project", PROJ)
        kw.setdefault("cwd", str(self.root))
        kw.setdefault("root", self.root)
        kw.setdefault("now", self.t0)
        if not fake_pid:
            kw.setdefault("pid", os.getpid())
        register_session(self.conn, session_id=sid, **kw)
        if fake_pid:
            self._pid_seq += 1
            pid = self._pid_seq
            start = f"START{pid}"
            self.conn.execute(
                "UPDATE sessions SET pid = ?, pid_start = ? WHERE session_id = ?", (pid, start, sid)
            )
            self.conn.commit()
            self.starts[pid] = start
            self.comms[pid] = "node"

    def _fake_pid(self, sid: str) -> int:
        return int(self.conn.execute("SELECT pid FROM sessions WHERE session_id = ?", (sid,)).fetchone()[0])

    def _leader(self) -> None:
        self._register(LEADER, fake_pid=False, role="orchestrator", mode="orchestrator")
        claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)

    def _worker(self, sid: str = WORKER) -> int:
        self._register(sid)
        pid = self._fake_pid(sid)
        heartbeat_session(self.conn, session_id=sid, status="busy", now=self.t0)
        return pid

    def _req(self, target: str, *, epoch: int = 1, requester: str = LEADER, project: str = PROJ, **payload) -> dict:
        return {
            "id": "dreq_test", "project": project, "requester_session": requester,
            "leader_epoch": epoch, "action": "reap_peer",
            "payload": {"target_session": target, **payload},
        }

    def _status(self, sid: str) -> str:
        return str(self.conn.execute("SELECT status FROM sessions WHERE session_id = ?", (sid,)).fetchone()[0])

    def _cli(self, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env or {}):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    @staticmethod
    def _human_env() -> dict[str, str]:
        return {k: "" for k in trust.HUMAN_ONLY_ENV_KEYS}

    def _enqueue(self, action: str, payload: dict, *, epoch: int = 1, requester: str = LEADER) -> str:
        return daemon.enqueue_request(
            self.conn, project=PROJ, requester_session=requester, action=action,
            leader_epoch=epoch, payload=payload, now=self.t0,
        )["request_id"]

    def _req_row(self, rid: str) -> dict:
        return dict(self.conn.execute("SELECT * FROM daemon_requests WHERE id = ?", (rid,)).fetchone())

    def _notices(self, sid: str) -> int:
        return int(self.conn.execute(
            "SELECT COUNT(*) FROM messages WHERE resolved_to = ? AND from_session = 'system:daemon'", (sid,)
        ).fetchone()[0])


class ReapLockTests(_Case):
    def test_disabled_by_default_no_signal(self) -> None:
        self._leader()
        pid = self._worker()
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=False, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "LEADER_REAP_DISABLED")
        self.assertEqual(self.signals, [])
        self.assertEqual(pid, self._fake_pid(WORKER))

    def test_disabled_via_drain_rejected_and_notified(self) -> None:
        self._leader()
        self._worker()
        rid = self._enqueue("reap_peer", {"target_session": WORKER})
        daemon.drain_requests(self.conn, now=self.t0, root=self.root, **self._seams())
        row = self._req_row(rid)
        self.assertEqual((row["status"], row["error_code"]), ("rejected", "LEADER_REAP_DISABLED"))
        self.assertEqual(self.signals, [])
        self.assertGreaterEqual(self._notices(LEADER), 1)

    def test_stale_epoch(self) -> None:
        self._leader()
        self._worker()
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER, epoch=99), pending_kills=[],
                policy_ok=True, now=self.t0, **self._seams(),
            )
        self.assertEqual(ctx.exception.code, "STALE_EPOCH")
        self.assertEqual(self.signals, [])

    def test_not_leader(self) -> None:
        self._leader()
        self._worker()
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER, requester=WORKER), pending_kills=[],
                policy_ok=True, now=self.t0, **self._seams(),
            )
        self.assertEqual(ctx.exception.code, "NOT_LEADER")
        self.assertEqual(self.signals, [])

    def test_subagent_requester(self) -> None:
        self._leader()
        self._worker()
        self.conn.execute("UPDATE sessions SET role = 'subagent' WHERE session_id = ?", (LEADER,))
        self.conn.commit()
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "SUBAGENT_REQUESTER")
        self.assertEqual(self.signals, [])

    def test_cross_project_target(self) -> None:
        self._leader()
        self._register("pi:alien1", project="otherproj")
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req("pi:alien1"), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "CROSS_PROJECT")
        self.assertEqual(self.signals, [])

    def test_agy_target_refused(self) -> None:
        self._leader()
        self._register("agy:host1")
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req("agy:host1"), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "TARGET_HARNESS_FORBIDDEN")
        self.assertEqual(self.signals, [])

    def test_zsh_comm_refused(self) -> None:
        self._leader()
        pid = self._worker()
        self.comms[pid] = "zsh"
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "COMM_NOT_ALLOWLISTED")
        self.assertEqual(self.signals, [])

    def test_undecodable_pid_start_refused(self) -> None:
        self._leader()
        pid = self._worker()
        self.starts[pid] = None
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "PID_START_MISMATCH")
        self.assertEqual(self.signals, [])

    def test_stored_unknown_start_refused(self) -> None:
        self._leader()
        pid = self._worker()
        self.conn.execute("UPDATE sessions SET pid_start = 'unknown' WHERE session_id = ?", (WORKER,))
        self.conn.commit()
        self.starts[pid] = "unknown"
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "PID_START_UNVERIFIABLE")
        self.assertEqual(self.signals, [])

    def test_shared_pid_refused(self) -> None:
        self._leader()
        pid = self._worker()
        self._register("pi:other1")
        self.conn.execute("UPDATE sessions SET pid = ? WHERE session_id = 'pi:other1'", (pid,))
        self.conn.commit()
        heartbeat_session(self.conn, session_id="pi:other1", now=self.t0)
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.start_reap_peer(
                self.conn, self._req(WORKER), pending_kills=[], policy_ok=True, now=self.t0, **self._seams()
            )
        self.assertEqual(ctx.exception.code, "TARGET_PID_SHARED")
        self.assertEqual(self.signals, [])


class TwoTickReapTests(_Case):
    def _drain_term(self) -> tuple[str, int, list]:
        self._leader()
        pid = self._worker()
        rid = self._enqueue("reap_peer", {"target_session": WORKER})
        pending: list = []
        daemon.drain_requests(
            self.conn, now=self.t0, root=self.root, allow_leader_reap=True,
            reap_grace_seconds=10, pending_kills=pending, **self._seams(),
        )
        return rid, pid, pending

    def test_two_tick_sigterm_then_sigkill(self) -> None:
        rid, pid, pending = self._drain_term()
        self.assertEqual(self.signals, [(pid, signal.SIGTERM)])
        self.assertEqual(self._req_row(rid)["status"], "running")
        self.assertEqual(len(pending), 1)
        # Not yet due: no SIGKILL, request still running.
        daemon.advance_pending_kills(self.conn, pending, now=self.t0 + 5, root=self.root, **self._seams())
        self.assertEqual(self.signals, [(pid, signal.SIGTERM)])
        self.assertEqual(self._req_row(rid)["status"], "running")
        # Due: re-verified, SIGKILL, offline, done + notice + audit.
        daemon.advance_pending_kills(self.conn, pending, now=self.t0 + 10, root=self.root, **self._seams())
        self.assertEqual(self.signals, [(pid, signal.SIGTERM), (pid, signal.SIGKILL)])
        self.assertEqual(pending, [])
        row = self._req_row(rid)
        self.assertEqual(row["status"], "done")
        self.assertTrue(json.loads(row["result_json"])["sigkill_sent"])
        self.assertEqual(self._status(WORKER), "offline")
        self.assertGreaterEqual(self._notices(LEADER), 1)
        audits = self.conn.execute(
            "SELECT COUNT(*) FROM audit_events WHERE event_type = 'daemon.peer.reaped'"
        ).fetchone()[0]
        self.assertEqual(audits, 1)

    def test_pid_reuse_aborts_before_sigkill(self) -> None:
        rid, pid, pending = self._drain_term()
        self.starts[pid] = "REUSED"
        daemon.advance_pending_kills(self.conn, pending, now=self.t0 + 10, root=self.root, **self._seams())
        self.assertEqual(self.signals, [(pid, signal.SIGTERM)])  # no SIGKILL
        row = self._req_row(rid)
        self.assertEqual((row["status"], row["error_code"]), ("rejected", "ABORTED_PID_REUSE"))
        # No SIGKILL to the reused pid is the invariant (session may be reaped offline by liveness).

    def test_exited_after_sigterm_no_sigkill(self) -> None:
        rid, pid, pending = self._drain_term()
        self.starts[pid] = None
        daemon.advance_pending_kills(self.conn, pending, now=self.t0 + 10, root=self.root, **self._seams())
        self.assertEqual(self.signals, [(pid, signal.SIGTERM)])
        self.assertEqual(self._req_row(rid)["status"], "done")
        self.assertEqual(self._status(WORKER), "offline")


@unittest.skipUnless(shutil.which("git"), "git not installed")
class PruneTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        _git(self.repo, "init", "-q")
        _git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init")
        self._leader()

    def _linked(self, name: str) -> Path:
        wt = self.base / name
        _git(self.repo, "worktree", "add", "-q", "--detach", str(wt), "HEAD")
        self.conn.execute(
            "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, "
            "owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, ?, 'share', ?, ?, 'HEAD', "
            "NULL, ?, '[]', 'active', ?)",
            (gen_id("wt"), PROJ, name, str(wt.resolve()), str(self.repo.resolve()), LEADER, self.t0),
        )
        self.conn.commit()
        return wt

    def _row(self, name: str, path: Path) -> None:
        self.conn.execute(
            "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, "
            "owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, ?, 'share', ?, ?, 'HEAD', "
            "NULL, ?, '[]', 'active', ?)",
            (gen_id("wt"), PROJ, name, str(path.resolve()), str(self.repo.resolve()), LEADER, self.t0),
        )
        self.conn.commit()

    def _stale_target(self, wt: Path, *, age: int = 90000) -> Path:
        target = wt / "target" / "debug"
        target.mkdir(parents=True)
        f = target / "build.txt"
        f.write_text("x\n", encoding="utf-8")
        old = self.t0 - age
        os.utime(f, (old, old))
        os.utime(target, (old, old))
        os.utime(wt / "target", (old, old))
        return wt / "target"

    def _prune_req(self, **payload) -> dict:
        return {"id": "dreq_test", "project": PROJ, "requester_session": LEADER, "leader_epoch": 1, "payload": payload}

    def test_stale_target_pruned_linked_only(self) -> None:
        linked = self._linked("wt-link")
        target = self._stale_target(linked)
        primary_target = self._stale_target(self.repo)
        res = housekeeping.prune_targets_request(
            self.conn, self._prune_req(), policy_ok=True, stale_hours=24, now=self.t0,
        )
        self.assertEqual(res["pruned"], [str(target.resolve())])
        self.assertFalse(target.exists())
        self.assertTrue(primary_target.exists())
        audits = self.conn.execute(
            "SELECT COUNT(*) FROM audit_events WHERE event_type = 'daemon.targets.pruned'"
        ).fetchone()[0]
        self.assertEqual(audits, 1)

    def test_fresh_target_kept(self) -> None:
        linked = self._linked("wt-fresh")
        target = self._stale_target(linked, age=10)
        res = housekeeping.prune_targets(self.conn, PROJ, now=self.t0, stale_hours=24)
        self.assertEqual(res["pruned"], [])
        self.assertTrue(target.exists())

    def test_symlink_target_refused(self) -> None:
        linked = self._linked("wt-sym")
        real = self.base / "real-target"
        real.mkdir()
        (real / "f.txt").write_text("x\n", encoding="utf-8")
        old = self.t0 - 90000
        os.utime(real / "f.txt", (old, old))
        os.utime(real, (old, old))
        os.symlink(real, linked / "target", target_is_directory=True)
        res = housekeeping.prune_targets(self.conn, PROJ, now=self.t0, stale_hours=24)
        self.assertEqual(res["pruned"], [])
        self.assertEqual(res["skipped_symlink"], [str(linked.resolve() / "target")])
        self.assertTrue((real / "f.txt").exists())

    def test_prune_targets_dry_run_keeps_dir(self) -> None:
        linked = self._linked("wt-dry")
        target = self._stale_target(linked)
        res = housekeeping.prune_targets_request(
            self.conn, self._prune_req(dry_run=True), policy_ok=True, stale_hours=24, now=self.t0,
        )
        self.assertTrue(res["dry_run"])
        self.assertEqual(res["pruned"], [])
        self.assertEqual(len(res["stale"]), 1)
        self.assertTrue(target.exists())

    def test_cleanup_disabled(self) -> None:
        self._linked("wt-off")
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.prune_targets_request(
                self.conn, self._prune_req(), policy_ok=False, stale_hours=24, now=self.t0,
            )
        self.assertEqual(ctx.exception.code, "LEADER_CLEANUP_DISABLED")

    def test_prune_worktree_clean_merged(self) -> None:
        linked = self._linked("wt-clean")
        res = housekeeping.prune_worktree(
            self.conn, self._prune_req(name="wt-clean", merged_into="HEAD"),
            policy_ok=True, now=self.t0,
        )
        self.assertTrue(res["removed"])
        self.assertFalse(linked.exists())
        status = self.conn.execute(
            "SELECT status FROM worktrees WHERE name = 'wt-clean'"
        ).fetchone()[0]
        self.assertEqual(status, "removed")

    def test_prune_worktree_dirty_refused(self) -> None:
        linked = self._linked("wt-dirty")
        (linked / "dirty.txt").write_text("x\n", encoding="utf-8")
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.prune_worktree(
                self.conn, self._prune_req(name="wt-dirty", merged_into="HEAD"),
                policy_ok=True, now=self.t0,
            )
        self.assertEqual(ctx.exception.code, "WORKTREE_NOT_CLEAN_OR_MERGED")
        self.assertTrue(linked.exists())

    def test_prune_worktree_unmerged_refused(self) -> None:
        linked = self._linked("wt-unmerged")
        _git(linked, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wip")
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.prune_worktree(
                self.conn, self._prune_req(name="wt-unmerged", merged_into="HEAD"),
                policy_ok=True, now=self.t0,
            )
        self.assertEqual(ctx.exception.code, "WORKTREE_NOT_CLEAN_OR_MERGED")
        self.assertTrue(linked.exists())

    def test_prune_worktree_primary_refused(self) -> None:
        self._row("wt-primary", self.repo)
        with self.assertRaises(HousekeepingError) as ctx:
            housekeeping.prune_worktree(
                self.conn, self._prune_req(name="wt-primary", merged_into="HEAD"),
                policy_ok=True, now=self.t0,
            )
        self.assertEqual(ctx.exception.code, "PRIMARY_CHECKOUT_REFUSAL")
        self.assertTrue(self.repo.exists())


@unittest.skipUnless(shutil.which("git"), "git not installed")
class GcAndCliTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        _git(self.repo, "init", "-q")
        _git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init")
        self.linked = self.base / "wt-link"
        _git(self.repo, "worktree", "add", "-q", "--detach", str(self.linked), "HEAD")
        self.conn.execute(
            "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, "
            "owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, 'wt-link', 'share', ?, ?, "
            "'HEAD', NULL, 'pi:leader1', '[]', 'active', ?)",
            (gen_id("wt"), PROJ, str(self.linked.resolve()), str(self.repo.resolve()), self.t0),
        )
        self.conn.commit()
        target = self.linked / "target"
        target.mkdir()
        (target / "f.txt").write_text("x\n", encoding="utf-8")
        old = self.t0 - 90000
        os.utime(target / "f.txt", (old, old))
        os.utime(target, (old, old))

    def test_agent_gc_reap_hung_human_only(self) -> None:
        code, _, err = self._cli("--session", "pi:someone", "gc", "--reap-hung")
        self.assertEqual(code, 2)
        self.assertIn("HUMAN_ONLY", err)

    def test_agent_gc_prune_targets_human_only(self) -> None:
        code, _, err = self._cli("--session", "pi:someone", "gc", "--prune-targets", "--project", PROJ)
        self.assertEqual(code, 2)
        self.assertIn("HUMAN_ONLY", err)
        self.assertTrue((self.linked / "target").exists())

    def test_human_gc_prune_targets_dry_run(self) -> None:
        code, out, err = self._cli(
            "--session", "human:tester", "gc", "--prune-targets", "--project", PROJ, "--dry-run",
            env=self._human_env(),
        )
        self.assertEqual(code, 0, err)
        self.assertIn(str((self.linked / "target").resolve()), out)
        self.assertTrue((self.linked / "target").exists())

    def test_human_gc_prune_targets_requires_project(self) -> None:
        code, _, err = self._cli(
            "--session", "human:tester", "gc", "--prune-targets", env=self._human_env(),
        )
        self.assertEqual(code, 2)
        self.assertIn("--project", err)

    def test_reap_hung_unit_sigterms_stalled_only(self) -> None:
        # No leader here: gc path needs none, and probe skips dead fake pids (is_pid_alive),
        # so the hung worker must carry a real pid/start for probe_worker_health to see it.
        wt = self.base / "wt"
        wt.mkdir()
        (wt / "file.txt").write_text("x\n", encoding="utf-8")
        old = self.t0 - 4000
        os.utime(wt / "file.txt", (old, old))
        self._register(WORKER, fake_pid=False, worktree_path=str(wt))
        pid = self._fake_pid(WORKER)
        self.starts[pid] = pid_start_time(pid)
        self.comms[pid] = "node"
        heartbeat_session(self.conn, session_id=WORKER, status="busy", now=self.t0)
        stores = SessionStores(pi_dir=self.base / "piagent", claude_dir=None, agy_dirs=(), opencode_db=None)
        # Dry run first: flagged, but no signal.
        res = housekeeping.reap_hung(
            self.conn, project=PROJ, dry_run=True, now=self.t0, root=self.root, stores=stores, **self._seams()
        )
        self.assertEqual(res["termed"], [WORKER])
        self.assertEqual(self.signals, [])
        # probe inside reap_hung set stalled_since; real run SIGTERMs the single pid.
        res = housekeeping.reap_hung(
            self.conn, project=PROJ, now=self.t0, root=self.root, stores=stores, **self._seams()
        )
        self.assertEqual(res["termed"], [WORKER])
        self.assertEqual(self.signals, [(pid, signal.SIGTERM)])

    def test_cli_daemon_reap_peer_enqueues(self) -> None:
        self._leader()
        self._worker()
        code, out, err = self._cli(
            "--session", LEADER, "daemon", "reap-peer", WORKER, "--epoch", "1", "--project", PROJ,
        )
        self.assertEqual(code, 0, err)
        self.assertIn("queued dreq", out)
        row = self.conn.execute("SELECT action, status, payload_json FROM daemon_requests").fetchone()
        self.assertEqual((row[0], row[1]), ("reap_peer", "queued"))
        self.assertEqual(json.loads(row[2])["target_session"], WORKER)

    def test_cli_daemon_prune_targets_enqueues(self) -> None:
        self._leader()
        code, out, err = self._cli(
            "--session", LEADER, "daemon", "prune-targets", "--project", PROJ, "--epoch", "1", "--dry-run",
        )
        self.assertEqual(code, 0, err)
        self.assertIn("queued dreq", out)
        row = self.conn.execute("SELECT action, payload_json FROM daemon_requests").fetchone()
        self.assertEqual(row[0], "prune_targets")
        self.assertTrue(json.loads(row[1])["dry_run"])


if __name__ == "__main__":
    unittest.main()
