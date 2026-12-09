"""Tests for Git Worktree Workspace isolation, --git-common-dir project detection, Lease binding, and guards."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
BIN_PATH = REPO_ROOT / "bin" / "agent-bus"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.leases import LeaseConflictError, acquire_leases, list_leases  # noqa: E402
from agent_bus.messaging import deregister_session, register_session  # noqa: E402
from agent_bus.paths import detect_project  # noqa: E402
from agent_bus.worktrees import (  # noqa: E402
    WorktreeError,
    create_worktree,
    detect_worktree_conflicts,
    inspect_worktree,
    list_worktrees,
    remove_worktree,
)


def _init_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "-C", str(repo_dir), "init"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.email", "test@local"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.name", "Test User"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "commit.gpgsign", "false"], check=True, capture_output=True)
    (repo_dir / "README.md").write_text("hello\n", encoding="utf-8")
    (repo_dir / "common.py").write_text("x = 1\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo_dir), "commit", "-m", "init"], check=True, capture_output=True)


class WorktreeIsolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.repo = Path(self.tmp.name) / "my-app"
        _init_git_repo(self.repo)
        self.conn = open_db(self.root)
        register_session(
            self.conn,
            session_id="pi:w1",
            project="my-app",
            cwd=str(self.repo),
            alias="w1",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w2",
            project="my-app",
            cwd=str(self.repo),
            alias="w2",
            pid=os.getpid(),
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_common_dir_project_detection_across_worktrees(self) -> None:
        wt = create_worktree(
            self.conn,
            session_id="pi:w1",
            name="ui-slice",
            mode="share",
            cwd=self.repo,
            root=self.root,
        )
        self.assertEqual(detect_project(self.repo), "my-app")
        self.assertEqual(detect_project(wt["path"]), "my-app")
        self.assertEqual(detect_project(Path(self.tmp.name)), "_global")

    def test_share_branch_and_lease_binding_atomicity(self) -> None:
        acquire_leases(
            self.conn,
            session_id="claude:w2",
            project="my-app",
            resources=["pg:5463"],
        )
        # Conflicting Lease prevents stray worktree directory creation.
        with self.assertRaises(LeaseConflictError):
            create_worktree(
                self.conn,
                session_id="pi:w1",
                name="db-wt",
                mode="share",
                cwd=self.repo,
                globs=["src/db/**"],
                resources=["pg:5463"],
                root=self.root,
            )
        self.assertFalse((self.root / "worktrees" / "my-app" / "db-wt").exists())

        # Successful creation binds glob lease and releases it on clean removal.
        wt = create_worktree(
            self.conn,
            session_id="pi:w1",
            name="api-wt",
            mode="branch",
            cwd=self.repo,
            globs=["src/api/**"],
            root=self.root,
        )
        self.assertEqual(wt["branch_name"], "agent-bus/my-app/api-wt")
        self.assertEqual(len(wt["bound_leases"]), 1)

        with self.assertRaises(WorktreeError) as conflict_ctx:
            create_worktree(
                self.conn,
                session_id="claude:w2",
                name="api-wt",
                mode="share",
                cwd=self.repo,
                root=self.root,
            )
        self.assertEqual(conflict_ctx.exception.code, "WORKTREE_CONFLICT")

        removed = remove_worktree(
            self.conn,
            name="api-wt",
            project="my-app",
            actor_session="pi:w1",
        )
        self.assertTrue(removed["removed"])
        self.assertFalse(Path(wt["path"]).exists())
        # Bound lease on src/api/** was released on removal; pg:5463 remains held by w2.
        remaining_patterns = [l["pattern"] for l in list_leases(self.conn, project="my-app")]
        self.assertEqual(remaining_patterns, ["pg:5463"])

    def test_dirty_unmerged_guards_and_conflict_detection(self) -> None:
        wt1 = create_worktree(
            self.conn, session_id="pi:w1", name="wt-1", mode="share", cwd=self.repo, root=self.root
        )
        wt2 = create_worktree(
            self.conn, session_id="claude:w2", name="wt-2", mode="branch", cwd=self.repo, root=self.root
        )
        p1 = Path(wt1["path"])
        p2 = Path(wt2["path"])

        # Untracked/modified overlap in common.py
        (p1 / "common.py").write_text("x = 2\n", encoding="utf-8")
        (p2 / "common.py").write_text("x = 3\n", encoding="utf-8")
        overlaps = detect_worktree_conflicts(self.conn, project="my-app")
        self.assertEqual(overlaps, [{"file": "common.py", "worktrees": ["wt-1", "wt-2"]}])

        # Dirty tracked file blocks removal -> exit code 7 via CLI
        with self.assertRaises(WorktreeError) as dirty_ctx:
            remove_worktree(self.conn, name="wt-1", project="my-app", actor_session="pi:w1")
        self.assertEqual(dirty_ctx.exception.code, "DIRTY_WORKTREE")
        self.assertTrue(p1.exists())

        env = dict(os.environ)
        env["AGENT_BUS_DIR"] = str(self.root)
        proc = subprocess.run(
            [sys.executable, str(BIN_PATH), "--json", "worktree", "remove", "wt-1", "--project", "my-app"],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(proc.returncode, 7)
        self.assertEqual(json.loads(proc.stderr)["error"], "DIRTY_WORKTREE")

        # Unmerged commit on branch worktree wt-2 blocks removal without --force
        subprocess.run(["git", "-C", str(p2), "add", "common.py"], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(p2), "commit", "-m", "unmerged"], check=True, capture_output=True)
        info2 = inspect_worktree(self.conn, name="wt-2", project="my-app")
        self.assertFalse(info2["clean"])
        self.assertEqual(info2["unmerged_commits"], 1)
        with self.assertRaises(WorktreeError) as unmerged_ctx:
            remove_worktree(self.conn, name="wt-2", project="my-app", actor_session="claude:w2")
        self.assertEqual(unmerged_ctx.exception.code, "DIRTY_WORKTREE")

        # Default deregister preserves active dirty worktrees
        deregister_session(self.conn, session_id="pi:w1", prune_worktrees=True)
        self.assertTrue(p1.exists())
        self.assertEqual(len(list_worktrees(self.conn, project="my-app")), 2)

        # Force removal succeeds
        res_force = remove_worktree(
            self.conn, name="wt-1", project="my-app", actor_session="pi:w1", force=True
        )
        self.assertTrue(res_force["forced"])
        self.assertFalse(p1.exists())


if __name__ == "__main__":
    unittest.main()
