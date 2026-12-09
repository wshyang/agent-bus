"""Tests for headless BoardAppState, character-grid renderer, Artifact/Locks views, and CLI --dump-frame."""

from __future__ import annotations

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

from agent_bus.context_packs import create_context_pack  # noqa: E402
from agent_bus.db import open_db  # noqa: E402
from agent_bus.firewall import stage_artifact  # noqa: E402
from agent_bus.leader import claim_leader  # noqa: E402
from agent_bus.leases import acquire_leases  # noqa: E402
from agent_bus.ledger import add_task, init_swarm  # noqa: E402
from agent_bus.messaging import post_board_message, register_session, reply_message  # noqa: E402
from agent_bus.tui import (  # noqa: E402
    BoardAppState,
    _submit_compose,
    apply_key,
    dump_board_frame,
    filtered_posts,
    load_board_snapshot,
    render_screen,
)


class BoardTuiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "bus"
        self.conn = open_db(self.root)
        register_session(
            self.conn,
            session_id="pi:orch",
            project="proj-tui",
            cwd=str(self.root),
            alias="orch",
            role="orchestrator",
            mode="orchestrator",
            model="gpt-5.4",
            pid=os.getpid(),
            root=self.root,
        )
        register_session(
            self.conn,
            session_id="claude:w1",
            project="proj-tui",
            cwd=str(self.root),
            alias="w1",
            role="worker",
            model="claude-sonnet-4-6",
            pid=os.getpid(),
            root=self.root,
        )
        claim_leader(self.conn, session_id="pi:orch", project="proj-tui", root=self.root)
        acquire_leases(self.conn, session_id="claude:w1", project="proj-tui", globs=["src/auth/**"])
        init_swarm(
            self.conn,
            project="proj-tui",
            title="Swarm UI Sprint",
            goal="Build TUI",
            created_by="pi:orch",
        )
        add_task(self.conn, project="proj-tui", title="Auth", workstream="auth", owner_ref="@w1")
        art = stage_artifact("screenshot.png", b"PNG", self.root)
        create_context_pack(
            self.conn,
            creator_session="pi:orch",
            name="ui-pack",
            summary="Use curses grid.",
            project="proj-tui",
            artifacts=[str(art)],
            root=self.root,
        )
        self.p1 = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Kickoff",
            body="@w1 start auth work",
            project="proj-tui",
            artifacts=[str(art)],
            root=self.root,
        )
        self.p2 = reply_message(
            self.conn,
            from_session="claude:w1",
            parent_msg_id=self.p1["id"],
            body="Working on it",
            root=self.root,
        )
        self.p3 = post_board_message(
            self.conn,
            from_session="pi:orch",
            subject="Unrelated",
            body="General status update",
            project="proj-tui",
            root=self.root,
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_navigation_filtering_views_and_responsive_rendering(self) -> None:
        snap = load_board_snapshot(self.conn, project="proj-tui")
        state = BoardAppState()

        # Standard 100x30 board render
        frame = render_screen(state, snap, 100, 30)
        self.assertEqual(len(frame), 30)
        self.assertTrue(all(len(line) == 100 for line in frame))
        joined = "\n".join(frame)
        self.assertIn("Swarm UI Sprint", joined)
        self.assertIn("claude-sonnet-4-6", joined)
        self.assertIn("Kickoff", joined)

        # Compact 80x20 collapses Overview without crashing
        compact = render_screen(state, snap, 80, 20)
        self.assertEqual(len(compact), 20)
        self.assertIn("Overview collapsed", "\n".join(compact))

        # Tiny 30x10 renders floor notice safely
        tiny = render_screen(state, snap, 30, 10)
        self.assertEqual(len(tiny), 10)
        self.assertIn("Terminal too small", "\n".join(tiny))

        # Member filter (p) on claude:w1 (sorted first by harness: 'claude' < 'pi')
        state, _ = apply_key(state, snap, "\t")  # focus roster (index 0 = claude:w1)
        state, _ = apply_key(state, snap, "p")
        self.assertIsNotNone(state.filter_session)
        self.assertEqual(len(filtered_posts(state, snap)), 2)
        state, _ = apply_key(state, snap, "p")  # clear filter
        self.assertIsNone(state.filter_session)
        self.assertEqual(len(filtered_posts(state, snap)), 3)

        # Thread follow (f) + Inspector toggle (Enter) + step (])
        state, _ = apply_key(state, snap, "f")
        self.assertEqual(state.follow_thread, self.p1["thread_id"])
        self.assertEqual(len(filtered_posts(state, snap)), 2)
        state, _ = apply_key(state, snap, "\n")
        self.assertTrue(state.inspector_open)
        state, _ = apply_key(state, snap, "]")
        self.assertEqual(state.post_cursor, 1)
        insp_frame = "\n".join(render_screen(state, snap, 100, 30))
        self.assertIn("Inspector", insp_frame)

        # Artifact Timeline view (a) and Locks view (l)
        state, _ = apply_key(state, snap, "a")
        self.assertEqual(state.active_view, "artifacts")
        art_frame = "\n".join(render_screen(state, snap, 100, 30))
        self.assertIn("Artifact & Context Pack Timeline", art_frame)
        self.assertIn("screenshot.png", art_frame)

        state, _ = apply_key(state, snap, "l")
        self.assertEqual(state.active_view, "locks")
        locks_frame = "\n".join(render_screen(state, snap, 100, 30))
        self.assertIn("src/auth/**", locks_frame)
        self.assertIn("epoch=1", locks_frame)

    def test_inline_compose_reply_and_cli_guards(self) -> None:
        snap = load_board_snapshot(self.conn, project="proj-tui")
        state = BoardAppState()
        # Cancel on Esc
        state, sub = apply_key(state, snap, "c")
        self.assertEqual(state.compose_mode, "post")
        state, sub = apply_key(state, snap, "ESC")
        self.assertIsNone(state.compose_mode)
        self.assertIsNone(sub)

        # Reply submit flow
        state, _ = apply_key(state, snap, "r")
        for ch in "@w1 use WAL":
            state, _ = apply_key(state, snap, ch)
        state, submission = apply_key(state, snap, "\n")
        self.assertIsNotNone(submission)
        msg = _submit_compose(self.conn, project="proj-tui", submission=submission, root=self.root)
        self.assertTrue(msg.startswith("Replied msg_"))

        # CLI --dump-frame works and --tui in non-TTY fails clearly
        env = dict(os.environ)
        env["AGENT_BUS_DIR"] = str(self.root)
        ok_proc = subprocess.run(
            [
                sys.executable,
                str(BIN_PATH),
                "board",
                "--project",
                "proj-tui",
                "--dump-frame",
                "100x28",
                "--view",
                "locks",
            ],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
        self.assertIn("src/auth/**", ok_proc.stdout)

        tty_proc = subprocess.run(
            [sys.executable, str(BIN_PATH), "board", "--project", "proj-tui", "--tui"],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(tty_proc.returncode, 1)
        self.assertIn("--dump-frame", tty_proc.stderr)

        # Direct helper smoke
        self.assertIn("Swarm UI Sprint", dump_board_frame(self.conn, project="proj-tui", width=100, height=28))


if __name__ == "__main__":
    unittest.main()
