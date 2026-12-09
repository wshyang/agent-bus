"""Tests for the wave playbook: merged-into removal, lifecycle, fanout checks, integrate, review, land, failover."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
BIN_PATH = REPO_ROOT / "bin" / "agent-bus"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import waves  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.identity import pid_start_time  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.leader import StaleEpochError, claim_leader  # noqa: E402
from agent_bus.leases import LeaseConflictError, acquire_leases  # noqa: E402
from agent_bus.ledger import (  # noqa: E402
    _independent_of_vendor,
    get_swarm_status,
    update_task,
    verify_task,
)
from agent_bus.messaging import (  # noqa: E402
    claim_queue_task,
    fanout_tasks,
    register_session,
)
from agent_bus.worktrees import (  # noqa: E402
    WorktreeError,
    create_worktree,
    inspect_worktree,
    remove_worktree,
)

PROJ = "wave-app"


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, check=True)
    return proc.stdout.strip()


def _init_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@local")
    _git(repo, "config", "user.name", "Test User")
    _git(repo, "config", "commit.gpgsign", "false")
    (repo / "README.md").write_text("hello\n", encoding="utf-8")
    (repo / "common.py").write_text("x = 1\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "init")


def _commit_file(wt_path: str | Path, name: str, content: str) -> None:
    (Path(wt_path) / name).write_text(content, encoding="utf-8")
    _git(Path(wt_path), "add", "-A")
    _git(Path(wt_path), "commit", "-m", f"edit {name}")


class WaveBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.repo = Path(self.tmp.name) / PROJ
        _init_repo(self.repo)
        self.conn = open_db(self.root)
        self.now = int(time.time())
        for sid, role, model in (
            ("pi:master", "orchestrator", "claude-opus-4-6"),
            ("claude:impl1", "worker", "claude-sonnet-4-6"),
            ("agy:impl2", "worker", "gemini-3-pro"),
            ("agy:nomodel", "worker", None),
            ("pi:rev_gpt", "reviewer", "gpt-5.4"),
            ("agy:rev_gemini", "reviewer", "gemini-3-pro"),
            ("claude:other", "peer", "claude-sonnet-4-6"),
        ):
            self._register(sid, role, model)
        self.epoch = claim_leader(
            self.conn, session_id="pi:master", project=PROJ, ttl=3600, now=self.now, root=self.root
        )["epoch"]

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _register(self, sid: str, role: str, model: str | None) -> None:
        register_session(
            self.conn, session_id=sid, project=PROJ, cwd=str(self.repo), role=role, model=model,
            pid=os.getpid(), now=self.now, root=self.root,
        )

    def open(self, base: str = "main", **kw: object) -> dict:
        return waves.open_wave(
            self.conn, session_id="pi:master", base=base, project=PROJ, cwd=self.repo,
            leader_epoch=self.epoch, root=self.root, **kw,
        )

    def fan(self, wave_id: str, slices: list[str], base: str | None = None) -> dict:
        return fanout_tasks(
            self.conn, from_session="pi:master", to_target="queue:any/worker", subject="Build",
            slices=slices, wave_id=wave_id, worktree_per_slice=True, base=base,
            leader_epoch=self.epoch, root=self.root,
        )

    def finish(self, task_id: str, owner: str | None = "claude:impl1") -> None:
        update_task(self.conn, task_id=task_id, state="done", owner_ref=owner, actor_session="pi:master")

    def wt_path(self, name: str) -> str:
        return inspect_worktree(self.conn, name=name, project=PROJ)["path"]

    def task_row(self, task_id: str):
        return self.conn.execute("SELECT * FROM swarm_tasks WHERE id = ?", (task_id,)).fetchone()

    def integrate(self, wave_id: str, **kw: object) -> dict:
        return waves.integrate_wave(
            self.conn, wave_id=wave_id, session_id="pi:master", leader_epoch=self.epoch,
            root=self.root, **kw,
        )

    def land(self, wave_id: str, **kw: object) -> dict:
        return waves.land_wave(
            self.conn, wave_id=wave_id, session_id="pi:master", leader_epoch=self.epoch, **kw
        )

    def built_wave(self, slices: list[str] | None = None) -> tuple[dict, dict]:
        """Open a wave, fan out, commit one file per slice and mark every slice done."""
        wave = self.open()
        res = self.fan(wave["id"], slices or ["src/a/**", "src/b/**"])
        for i, (name, tid) in enumerate(zip(res["worktrees"], res["swarm_task_ids"])):
            _commit_file(self.wt_path(name), f"slice{i}.txt", f"slice {i}\n")
            self.finish(tid)
        return wave, res


class MergedIntoTests(WaveBase):
    def _branch_wt(self, name: str):
        return create_worktree(
            self.conn, session_id="pi:master", name=name, mode="branch", base_ref="main",
            project=PROJ, cwd=self.repo, now=self.now, root=self.root,
        )

    def test_merged_slice_removed(self) -> None:
        wt = self._branch_wt("m1")
        _git(self.repo, "branch", "target", "main")
        _commit_file(wt["path"], "m1.txt", "m1\n")
        _git(self.repo, "branch", "-f", "target", "main")
        tgt = Path(self.tmp.name) / "target-wt"
        _git(self.repo, "worktree", "add", str(tgt), "target")
        _git(tgt, "merge", "--no-ff", "-m", "merge m1", wt["branch_name"])
        with self.assertRaises(WorktreeError) as cm:  # without --merged-into the repo HEAD is the yardstick
            remove_worktree(self.conn, name="m1", project=PROJ, actor_session="pi:master")
        self.assertEqual(cm.exception.code, "DIRTY_WORKTREE")
        res = remove_worktree(
            self.conn, name="m1", project=PROJ, actor_session="pi:master", merged_into="target"
        )
        self.assertTrue(res["removed"])

    def test_unmerged_slice_refused(self) -> None:
        wt = self._branch_wt("m2")
        _commit_file(wt["path"], "m2.txt", "m2\n")
        with self.assertRaises(WorktreeError) as cm:
            remove_worktree(self.conn, name="m2", project=PROJ, actor_session="pi:master", merged_into="main")
        self.assertEqual(cm.exception.code, "DIRTY_WORKTREE")
        self.assertIn("1 unmerged", str(cm.exception))

    def test_dirty_tree_refused_even_when_merged(self) -> None:
        wt = self._branch_wt("m3")
        (Path(wt["path"]) / "scratch.txt").write_text("wip\n", encoding="utf-8")
        with self.assertRaises(WorktreeError) as cm:
            remove_worktree(self.conn, name="m3", project=PROJ, actor_session="pi:master", merged_into="main")
        self.assertIn("dirty", str(cm.exception))


    def test_unknown_ref_fails_closed(self) -> None:
        wt = self._branch_wt("m4")
        _commit_file(wt["path"], "m4.txt", "m4\n")
        with self.assertRaises(WorktreeError) as cm:
            remove_worktree(self.conn, name="m4", project=PROJ, actor_session="pi:master", merged_into="mian")
        self.assertEqual(cm.exception.code, "UNKNOWN_REF")
        self.assertTrue(Path(wt["path"]).is_dir())
        self.assertIn(wt["branch_name"], _git(self.repo, "branch", "--list", wt["branch_name"]))

class WaveLifecycleTests(WaveBase):
    def test_open_creates_branch_worktree_and_run(self) -> None:
        wave = self.open()
        self.assertEqual(wave["state"], "open")
        self.assertEqual(wave["base_ref"], "main")
        self.assertEqual(wave["integration_branch"], f"wave-{wave['id']}-int")
        self.assertEqual(wave["leader_epoch"], self.epoch)
        self.assertTrue(Path(wave["integration_path"]).is_dir())
        self.assertEqual(_git(Path(wave["integration_path"]), "branch", "--show-current"), wave["integration_branch"])
        self.assertIsNotNone(get_swarm_status(self.conn, project=PROJ))

    def test_open_reuses_active_run_and_honours_branch(self) -> None:
        w1 = self.open()
        w2 = self.open(branch="custom-int")
        self.assertEqual(w1["run_id"], w2["run_id"])
        self.assertEqual(w2["integration_branch"], "custom-int")
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_runs").fetchone()[0], 1)

    def test_head_resolves_to_local_branch(self) -> None:
        self.assertEqual(self.open(base="HEAD")["base_ref"], "main")

    def test_detached_head_fails_closed(self) -> None:
        _git(self.repo, "checkout", "--detach")
        with self.assertRaises(FirewallError) as cm:
            self.open(base="HEAD")
        self.assertEqual(cm.exception.code, "DETACHED_BASE_REF")
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_waves").fetchone()[0], 0)

    def test_non_branch_base_refused(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self.open(base="nope")
        self.assertEqual(cm.exception.code, "INVALID_BASE_REF")

    def test_stale_leader_fenced_on_every_wave_command(self) -> None:
        wave = self.open()
        claim_leader(self.conn, session_id="agy:rev_gemini", project=PROJ, ttl=60, now=self.now + 4000, root=self.root)
        for call in (
            lambda: self.open(),
            lambda: waves.wave_status(self.conn, wave_id=wave["id"], leader_epoch=self.epoch),
            lambda: self.integrate(wave["id"]),
            lambda: self.land(wave["id"]),
            lambda: waves.abandon_wave(self.conn, wave_id=wave["id"], session_id="pi:master", leader_epoch=self.epoch),
        ):
            with self.assertRaises(StaleEpochError):
                call()
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "open")

    def test_abandon_releases_leases_and_keeps_worktrees(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**"])
        self.assertEqual(len(self.conn.execute("SELECT id FROM leases").fetchall()), 1)
        out = waves.abandon_wave(self.conn, wave_id=wave["id"], session_id="pi:master", leader_epoch=self.epoch)
        self.assertEqual(out["state"], "abandoned")
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 0)
        self.assertTrue(Path(self.wt_path(res["worktrees"][0])).is_dir())
        with self.assertRaises(FirewallError) as cm:
            self.integrate(wave["id"])
        self.assertEqual(cm.exception.code, "WAVE_NOT_OPEN")

    def test_status_lists_slices_and_merged_at(self) -> None:
        wave, res = self.built_wave()
        before = waves.wave_status(self.conn, wave_id=wave["id"])
        self.assertEqual([s["state"] for s in before["slices"]], ["done", "done"])
        self.assertEqual([s["merged_at"] for s in before["slices"]], [None, None])
        self.assertIsNone(before["review"])
        self.integrate(wave["id"])
        after = waves.wave_status(self.conn, wave_id=wave["id"])
        self.assertTrue(all(s["merged_at"] for s in after["slices"]))
        self.assertEqual({s["worktree_name"] for s in after["slices"]}, set(res["worktrees"]))

    def test_unknown_wave(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            waves.wave_status(self.conn, wave_id="wav_missing")
        self.assertEqual(cm.exception.code, "WAVE_NOT_FOUND")


class WaveFanoutTests(WaveBase):
    def _nothing_created(self, wave_id: str) -> None:
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 0)
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM worktrees WHERE name != ?", (f"{wave_id}-int",)).fetchone()[0], 0
        )
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_tasks").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM messages WHERE kind = 'task.assign'").fetchone()[0], 0)
        listed = _git(self.repo, "worktree", "list", "--porcelain")
        self.assertEqual(listed.count("worktree "), 2)  # repo + integration

    def test_overlapping_slices_create_nothing(self) -> None:
        wave = self.open()
        with self.assertRaises(FirewallError) as cm:
            self.fan(wave["id"], ["src/a/**", "src/a/b.py"])
        self.assertEqual(cm.exception.code, "SLICE_OVERLAP")
        self.assertIn("src/a/**,src/a/b.py", str(cm.exception))
        self._nothing_created(wave["id"])

    def test_other_session_lease_creates_nothing(self) -> None:
        wave = self.open()
        acquire_leases(self.conn, session_id="claude:other", project=PROJ, globs=["src/b/**"])
        with self.assertRaises(LeaseConflictError):
            self.fan(wave["id"], ["src/a/**", "src/b/x.py"])
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 1)  # only the other's
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM worktrees").fetchone()[0], 1)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_tasks").fetchone()[0], 0)

    def test_disjoint_slices_get_worktree_lease_and_task_each(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**", "src/b/**", "docs/**"])
        self.assertEqual(len(res["worktrees"]), 3)
        self.assertEqual(len(res["swarm_task_ids"]), 3)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 3)
        for name, tid, glob in zip(res["worktrees"], res["swarm_task_ids"], ["src/a/**", "src/b/**", "docs/**"]):
            self.assertTrue(Path(self.wt_path(name)).is_dir())
            row = self.task_row(tid)
            self.assertEqual((row["wave_id"], row["worktree_name"], row["workstream"]), (wave["id"], name, glob))
        # slice branches start from the wave base by default, and from --base for a fix round
        self.assertEqual(
            _git(Path(self.wt_path(res["worktrees"][0])), "rev-parse", "HEAD"), _git(self.repo, "rev-parse", "main")
        )

    def test_fix_round_from_integration_base_gets_fresh_names(self) -> None:
        wave, _ = self.built_wave(["src/a/**"])
        self.integrate(wave["id"])
        fix = self.fan(wave["id"], ["src/a/**"], base=wave["integration_branch"])
        self.assertEqual(
            _git(Path(self.wt_path(fix["worktrees"][0])), "rev-parse", "HEAD"),
            _git(Path(wave["integration_path"]), "rev-parse", "HEAD"),
        )

    def test_cleanup_keeps_lease_shared_with_fix_round_worktree(self) -> None:
        wave, _ = self.built_wave(["src/a/**"])
        fix = self.fan(wave["id"], ["src/a/**"], base=wave["integration_branch"])  # same glob, lease reused
        self.integrate(wave["id"], cleanup=True)  # removes round-1 worktree only
        fix_leases = json.loads(
            self.conn.execute(
                "SELECT bound_leases_json FROM worktrees WHERE name = ?", (fix["worktrees"][0],)
            ).fetchone()[0]
        )
        self.assertTrue(fix_leases)
        alive = self.conn.execute(
            f"SELECT COUNT(*) FROM leases WHERE id IN ({','.join('?' for _ in fix_leases)})", fix_leases
        ).fetchone()[0]
        self.assertEqual(alive, len(fix_leases))

    def test_later_git_failure_removes_earlier_worktrees(self) -> None:
        wave = self.open()
        _git(self.repo, "branch", f"agent-bus/{PROJ}/{wave['id']}-2")  # second slice's branch name is taken
        with self.assertRaises(WorktreeError):
            self.fan(wave["id"], ["src/a/**", "src/b/**"])
        self._nothing_created(wave["id"])
        self.assertFalse(Path(wave["integration_path"]).parent.joinpath(f"{wave['id']}-1").exists())

    def test_wave_flags_must_pair(self) -> None:
        wave = self.open()
        with self.assertRaises(ValueError):
            fanout_tasks(
                self.conn, from_session="pi:master", to_target="queue:any/worker", subject="x",
                slices=["a"], wave_id=wave["id"], root=self.root,
            )
        with self.assertRaises(ValueError):
            fanout_tasks(
                self.conn, from_session="pi:master", to_target="queue:any/worker", subject="x",
                slices=["a"], worktree_per_slice=True, root=self.root,
            )


class WaveIntegrateTests(WaveBase):
    def test_merges_only_done_unmerged_slices_in_task_order(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**", "src/b/**", "src/c/**"])
        for i, name in enumerate(res["worktrees"]):
            _commit_file(self.wt_path(name), f"s{i}.txt", f"{i}\n")
        self.finish(res["swarm_task_ids"][2])
        self.finish(res["swarm_task_ids"][0])  # slice 1 stays pending
        out = self.integrate(wave["id"])
        self.assertTrue(out["ok"])
        self.assertEqual([m["task_id"] for m in out["merged"]], [res["swarm_task_ids"][0], res["swarm_task_ids"][2]])
        self.assertIsNotNone(self.task_row(res["swarm_task_ids"][0])["merged_at"])
        self.assertIsNone(self.task_row(res["swarm_task_ids"][1])["merged_at"])
        files = _git(Path(wave["integration_path"]), "ls-files")
        self.assertIn("s0.txt", files)
        self.assertIn("s2.txt", files)
        self.assertNotIn("s1.txt", files)
        self.assertEqual(len(_git(Path(wave["integration_path"]), "rev-list", "--merges", "HEAD").splitlines()), 2)

    def test_second_round_skips_merged_and_removed_slices(self) -> None:
        wave, res = self.built_wave(["src/a/**", "src/b/**"])
        self.integrate(wave["id"], cleanup=True)  # round 1 merges both and removes them
        fix = self.fan(wave["id"], ["src/a/**"], base=wave["integration_branch"])
        _commit_file(self.wt_path(fix["worktrees"][0]), "fix.txt", "fix\n")
        self.finish(fix["swarm_task_ids"][0])
        out = self.integrate(wave["id"])
        self.assertEqual([m["task_id"] for m in out["merged"]], fix["swarm_task_ids"])
        # A done slice whose worktree vanished unmerged is skipped, not an error.
        lost = self.fan(wave["id"], ["src/z/**"])
        self.finish(lost["swarm_task_ids"][0])
        remove_worktree(self.conn, name=lost["worktrees"][0], project=PROJ, actor_session="pi:master", force=True)
        out = self.integrate(wave["id"])
        self.assertEqual(out["merged"], [])
        self.assertEqual([s["task_id"] for s in out["skipped"]], lost["swarm_task_ids"])

    def test_conflict_aborts_cleanly_and_keeps_earlier_merges(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**", "src/b/**", "src/c/**"])
        _commit_file(self.wt_path(res["worktrees"][0]), "a.txt", "a\n")
        _commit_file(self.wt_path(res["worktrees"][1]), "common.py", "x = 2\n")
        _commit_file(self.wt_path(res["worktrees"][2]), "common.py", "x = 3\n")
        for tid in res["swarm_task_ids"]:
            self.finish(tid)
        out = self.integrate(wave["id"])
        self.assertFalse(out["ok"])
        self.assertEqual([m["task_id"] for m in out["merged"]], res["swarm_task_ids"][:2])
        self.assertEqual(out["conflict"]["task_id"], res["swarm_task_ids"][2])
        self.assertIsNone(self.task_row(res["swarm_task_ids"][2])["merged_at"])
        self.assertIsNotNone(self.task_row(res["swarm_task_ids"][1])["merged_at"])
        int_path = Path(wave["integration_path"])
        self.assertEqual(_git(int_path, "status", "--porcelain"), "")
        self.assertFalse((Path(_git(int_path, "rev-parse", "--git-dir")) / "MERGE_HEAD").exists())
        self.assertEqual((int_path / "common.py").read_text(encoding="utf-8"), "x = 2\n")

    def test_cleanup_removes_merged_source_worktrees(self) -> None:
        wave, res = self.built_wave()
        out = self.integrate(wave["id"], cleanup=True)
        self.assertEqual(sorted(out["cleaned"]), sorted(res["worktrees"]))
        for name in res["worktrees"]:
            self.assertFalse(Path(wave["integration_path"]).parent.joinpath(name).exists())
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 0)

    def test_without_cleanup_worktrees_stay(self) -> None:
        wave, res = self.built_wave()
        out = self.integrate(wave["id"])
        self.assertEqual(out["cleaned"], [])
        self.assertTrue(Path(self.wt_path(res["worktrees"][0])).is_dir())


class WaveReviewTests(WaveBase):
    VERIFIER = "queue:any/reviewer"

    def _reviewed_wave(self, owners: tuple[str, ...], independent: bool = True) -> tuple[dict, dict, dict]:
        wave = self.open()
        res = self.fan(wave["id"], [f"src/{c}/**" for c in "abcdef"[: len(owners)]])
        for i, (name, tid, owner) in enumerate(zip(res["worktrees"], res["swarm_task_ids"], owners)):
            _commit_file(self.wt_path(name), f"s{i}.txt", f"{i}\n")
            self.finish(tid, owner)
        out = self.integrate(wave["id"], review=True, independent=independent, verifier=self.VERIFIER)
        return wave, res, out

    def test_review_task_has_vendor_set_and_master_owner(self) -> None:
        wave, _, out = self._reviewed_wave(("claude:impl1", "agy:impl2"))
        task = self.task_row(out["review"]["task_id"])
        self.assertEqual(task["implementer_vendor"], "anthropic,google")
        self.assertEqual((task["state"], task["owner_session_id"], task["worktree_name"]), ("in_review", "pi:master", None))
        self.assertEqual(task["wave_id"], wave["id"])
        self.assertEqual(self.conn.execute("SELECT independent_verify FROM swarm_runs").fetchone()[0], 1)
        msg = self.conn.execute("SELECT * FROM messages WHERE id = ?", (task["review_msg_id"],)).fetchone()
        self.assertEqual((msg["kind"], msg["to_target"]), ("task.assign", self.VERIFIER))
        self.assertIn(wave["integration_branch"], msg["body"])
        self.assertEqual(waves.wave_status(self.conn, wave_id=wave["id"])["review"]["state"], "in_review")

    def test_same_vendor_reviewer_refused(self) -> None:
        _, _, out = self._reviewed_wave(("claude:impl1", "agy:impl2"))
        tid = out["review"]["task_id"]
        # The claim filter already turns a google reviewer away.
        got, _ = claim_queue_task(conn=self.conn, session_id="agy:rev_gemini", project=PROJ, now=self.now + 1)
        self.assertIsNone(got)
        # A reviewer that claimed as gpt and then switched to a google model still fails the verify gate.
        got, _ = claim_queue_task(conn=self.conn, session_id="pi:rev_gpt", project=PROJ, now=self.now + 1)
        self.assertIsNotNone(got)
        self._register("pi:rev_gpt", "reviewer", "gemini-3-pro")
        with self.assertRaisesRegex(ValueError, "NOT_INDEPENDENT"):
            verify_task(self.conn, task_id=tid, approve=True, actor_session="pi:rev_gpt", now=self.now + 2, root=self.root)
        self.assertEqual(self.task_row(tid)["state"], "in_review")

    def test_independent_reviewer_approves_and_land_proceeds(self) -> None:
        wave, _, out = self._reviewed_wave(("claude:impl1", "agy:impl2"))
        with self.assertRaises(FirewallError) as cm:
            self.land(wave["id"])
        self.assertEqual(cm.exception.code, "REVIEW_PENDING")
        got, _ = claim_queue_task(conn=self.conn, session_id="pi:rev_gpt", project=PROJ, now=self.now + 1)
        self.assertIsNotNone(got)
        verify_task(self.conn, task_id=out["review"]["task_id"], approve=True, actor_session="pi:rev_gpt",
                    now=self.now + 2, root=self.root)
        self.assertEqual(self.land(wave["id"])["state"], "landed")

    def test_unknown_slice_vendor_fails_closed(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**", "src/b/**"])
        for i, (name, tid, owner) in enumerate(zip(res["worktrees"], res["swarm_task_ids"], ("claude:impl1", "agy:nomodel"))):
            _commit_file(self.wt_path(name), f"s{i}.txt", "x\n")
            self.finish(tid, owner)
        with self.assertRaisesRegex(ValueError, "UNKNOWN_IMPLEMENTER_VENDOR"):
            self.integrate(wave["id"], review=True, independent=True, verifier=self.VERIFIER)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_tasks WHERE worktree_name IS NULL").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT independent_verify FROM swarm_runs").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM swarm_tasks WHERE merged_at IS NOT NULL").fetchone()[0], 0)

    def test_requeue_notifies_master_and_rereview_supersedes(self) -> None:
        wave, _, out = self._reviewed_wave(("claude:impl1", "agy:impl2"), independent=False)
        tid = out["review"]["task_id"]
        done = verify_task(self.conn, task_id=tid, approve=False, reason="fix x", actor_session="pi:rev_gpt",
                           now=self.now + 2, root=self.root)
        self.assertEqual((done["state"], done["notified_owner"]), ("working", "pi:master"))
        again = self.integrate(wave["id"], review=True, verifier=self.VERIFIER)
        self.assertNotEqual(again["review"]["task_id"], tid)
        self.assertEqual(self.task_row(tid)["state"], "cancelled")
        with self.assertRaisesRegex(ValueError, "REVIEW_PENDING"):  # one review in progress at a time
            self.integrate(wave["id"], review=True, verifier=self.VERIFIER)

    def test_independent_requires_review_flag(self) -> None:
        wave = self.open()
        with self.assertRaises(ValueError):
            self.integrate(wave["id"], independent=True)

    def test_vendor_set_membership(self) -> None:
        legacy = lambda impl, rev: _independent_of_vendor(self.conn, impl, rev)  # noqa: E731
        self.assertFalse(legacy("anthropic", "claude:impl1"))      # single vendor unchanged
        self.assertTrue(legacy("anthropic", "agy:impl2"))
        self.assertFalse(legacy("anthropic,google", "agy:impl2"))  # in the set
        self.assertTrue(legacy("anthropic,google", "pi:rev_gpt"))  # outside the set
        self.assertFalse(legacy("anthropic", "agy:nomodel"))       # unknown reviewer fails closed
        self.assertFalse(legacy(None, "pi:rev_gpt"))


class WaveLandTests(WaveBase):
    def test_checked_out_clean_base_fast_forwards(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"])
        int_head = _git(Path(wave["integration_path"]), "rev-parse", "HEAD")
        out = self.land(wave["id"])
        self.assertEqual(out["state"], "landed")
        self.assertEqual(_git(self.repo, "rev-parse", "main"), int_head)
        self.assertTrue((self.repo / "slice0.txt").exists())  # the checkout moved with the branch
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "landed")

    def test_integration_worktree_removed_and_leases_released(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"])
        out = self.land(wave["id"])
        self.assertTrue(out["worktree_removed"])
        self.assertFalse(Path(wave["integration_path"]).exists())
        self.assertEqual(
            self.conn.execute("SELECT status FROM worktrees WHERE name = ?", (f"{wave['id']}-int",)).fetchone()[0],
            "removed",
        )
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 0)

    def test_unmerged_done_slice_blocks_land(self) -> None:
        wave, res = self.built_wave(["src/a/**", "src/b/**"])
        self.integrate(wave["id"])
        lost = self.fan(wave["id"], ["src/z/**"])
        _commit_file(self.wt_path(lost["worktrees"][0]), "z.txt", "z\n")
        self.finish(lost["swarm_task_ids"][0])
        with self.assertRaises(FirewallError) as cm:
            self.land(wave["id"])
        self.assertEqual(cm.exception.code, "LAND_REFUSED")

    def test_keep_worktree(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"])
        out = self.land(wave["id"], keep_worktree=True)
        self.assertFalse(out["worktree_removed"])
        self.assertTrue(Path(wave["integration_path"]).is_dir())

    def test_dirty_checkout_refused(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"])
        before = _git(self.repo, "rev-parse", "main")
        (self.repo / "README.md").write_text("dirty\n", encoding="utf-8")
        with self.assertRaises(FirewallError) as cm:
            self.land(wave["id"])
        self.assertEqual(cm.exception.code, "LAND_REFUSED")
        self.assertEqual(_git(self.repo, "rev-parse", "main"), before)
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "open")

    def test_not_checked_out_base_fast_forwarded_via_fetch(self) -> None:
        _git(self.repo, "branch", "trunk")
        wave = self.open(base="trunk")
        res = self.fan(wave["id"], ["src/a/**"])
        _commit_file(self.wt_path(res["worktrees"][0]), "t.txt", "t\n")
        self.finish(res["swarm_task_ids"][0])
        self.integrate(wave["id"])
        int_head = _git(Path(wave["integration_path"]), "rev-parse", "HEAD")
        self.land(wave["id"])
        self.assertEqual(_git(self.repo, "rev-parse", "trunk"), int_head)
        self.assertEqual(_git(self.repo, "branch", "--show-current"), "main")  # checkout untouched
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "landed")

    def test_non_fast_forward_refused_in_both_modes(self) -> None:
        _git(self.repo, "branch", "trunk")
        for base in ("main", "trunk"):  # checked out (merge --ff-only) and not checked out (fetch)
            wave = self.open(base=base)
            res = self.fan(wave["id"], [f"src/{base}/**"])
            _commit_file(self.wt_path(res["worktrees"][0]), f"{base}.txt", "w\n")
            self.finish(res["swarm_task_ids"][0])
            self.integrate(wave["id"])
            if base == "main":
                (self.repo / "other.txt").write_text("o\n", encoding="utf-8")
                _git(self.repo, "add", "other.txt")
                _git(self.repo, "commit", "-m", "diverge")
            else:
                _git(self.repo, "worktree", "add", str(Path(self.tmp.name) / "tw"), "trunk")
                _commit_file(Path(self.tmp.name) / "tw", "other.txt", "o\n")
                _git(self.repo, "worktree", "remove", "--force", str(Path(self.tmp.name) / "tw"))
            before = _git(self.repo, "rev-parse", base)
            with self.assertRaises(FirewallError) as cm:
                self.land(wave["id"])
            self.assertEqual(cm.exception.code, "LAND_REFUSED", base)
            self.assertEqual(_git(self.repo, "rev-parse", base), before)
            self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "open")
            waves.abandon_wave(self.conn, wave_id=wave["id"], session_id="pi:master", leader_epoch=self.epoch)

    def test_review_pending_blocks_unless_forced(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"], review=True, verifier="queue:any/reviewer")
        with self.assertRaises(FirewallError) as cm:
            self.land(wave["id"])
        self.assertEqual(cm.exception.code, "REVIEW_PENDING")
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["state"], "open")
        self.assertEqual(self.land(wave["id"], force=True)["state"], "landed")


class WaveFailoverTests(WaveBase):
    def test_new_leader_owns_integration_worktree_and_leases(self) -> None:
        wave = self.open()
        res = self.fan(wave["id"], ["src/a/**"])
        # Shorten the master's TTL so it expires before the 30 min lease does.
        claim_leader(self.conn, session_id="pi:master", project=PROJ, ttl=60, now=self.now, root=self.root)
        res2 = claim_leader(self.conn, session_id="agy:rev_gemini", project=PROJ, ttl=60, now=self.now + 100, root=self.root)
        self.assertTrue(res2["takeover"])
        self.assertEqual(res2["previous_reason"], "ttl_expired")
        w = waves.get_wave(self.conn, wave["id"])
        self.assertEqual(w["leader_epoch"], res2["epoch"])
        owners = {r[0]: r[1] for r in self.conn.execute("SELECT name, owner_session_id FROM worktrees")}
        self.assertEqual(owners[f"{wave['id']}-int"], "agy:rev_gemini")
        self.assertEqual(owners[res["worktrees"][0]], "agy:rev_gemini")
        holders = {r[0] for r in self.conn.execute("SELECT holder_session_id FROM leases")}
        self.assertEqual(holders, {"agy:rev_gemini"})  # survived the dead master's lease release
        # New leader can drive the wave; the old leader cannot.
        waves.wave_status(self.conn, wave_id=wave["id"], leader_epoch=res2["epoch"])
        with self.assertRaises(StaleEpochError):
            waves.abandon_wave(self.conn, wave_id=wave["id"], session_id="pi:master", leader_epoch=self.epoch)

    def _kill_master(self) -> None:
        """Repoint the master's session, leader row and leases at a dead pid (a real crash)."""
        child = subprocess.Popen(["sleep", "30"])
        start = pid_start_time(child.pid)
        child.kill()
        child.wait()
        self.conn.execute("UPDATE sessions SET pid = ?, pid_start = ? WHERE session_id = 'pi:master'", (child.pid, start))
        self.conn.execute("UPDATE project_leaders SET holder_pid = ?, holder_pid_start = ?", (child.pid, start))
        self.conn.execute(
            "UPDATE leases SET holder_pid = ?, holder_pid_start = ? WHERE holder_session_id = 'pi:master'",
            (child.pid, start),
        )

    def test_dead_master_wave_leases_survive_reap_and_move(self) -> None:
        wave = self.open()
        self.fan(wave["id"], ["src/a/**"])
        self._kill_master()
        res = claim_leader(self.conn, session_id="agy:rev_gemini", project=PROJ, ttl=60, now=self.now + 5, root=self.root)
        self.assertTrue(res["takeover"])
        holders = [r[0] for r in self.conn.execute("SELECT holder_session_id FROM leases")]
        self.assertEqual(holders, ["agy:rev_gemini"])

    def test_expired_wave_leases_survive_reap(self) -> None:
        wave = self.open()
        self.fan(wave["id"], ["src/a/**"])
        claim_leader(self.conn, session_id="agy:rev_gemini", project=PROJ, ttl=60, now=self.now + 7200, root=self.root)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0], 1)

    def test_landed_waves_are_not_adopted(self) -> None:
        wave, _ = self.built_wave()
        self.integrate(wave["id"])
        self.land(wave["id"])
        claim_leader(self.conn, session_id="agy:rev_gemini", project=PROJ, ttl=60, now=self.now + 4000, root=self.root)
        self.assertEqual(waves.get_wave(self.conn, wave["id"])["leader_epoch"], self.epoch)


class WaveCliTests(WaveBase):
    def _cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ, AGENT_BUS_DIR=str(self.root))
        return subprocess.run(
            [sys.executable, str(BIN_PATH), "--json", "--session", "pi:master", *args],
            capture_output=True, text=True, env=env, check=False, cwd=self.repo,
        )

    def test_open_status_abandon_and_stale_epoch(self) -> None:
        proc = self._cli("wave", "open", "--base", "HEAD", "--epoch", str(self.epoch))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        wave = json.loads(proc.stdout)
        self.assertEqual(wave["base_ref"], "main")
        proc = self._cli("wave", "status", wave["id"])
        self.assertEqual(json.loads(proc.stdout)["slices"], [])
        proc = self._cli("wave", "abandon", wave["id"], "--epoch", str(self.epoch + 1))
        self.assertEqual(proc.returncode, 6)
        self.assertEqual(json.loads(proc.stderr)["error"], "STALE_EPOCH")
        proc = self._cli("wave", "abandon", wave["id"], "--epoch", str(self.epoch))
        self.assertEqual(json.loads(proc.stdout)["state"], "abandoned")

    def test_error_codes_surface(self) -> None:
        proc = self._cli("wave", "land", "wav_nope")
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(json.loads(proc.stderr)["error"], "WAVE_NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
