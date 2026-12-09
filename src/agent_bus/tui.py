"""Headless-testable interactive terminal board (state + character-grid renderer + stdlib curses loop)."""

from __future__ import annotations

import os
import sqlite3
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .context_packs import list_context_packs
from .db import open_db
from .firewall import FirewallError
from .identity import detect_identity
from .ledger import get_swarm_status
from .messaging import list_board_posts, post_board_message, reply_message
from .monitor import analyze_stalls
from .paths import detect_project, normalize_project
from .watch import build_status
from .worktrees import detect_worktree_conflicts, list_worktrees

ALLOWED_TUI_VIEWS = ("board", "artifacts", "locks")
ALLOWED_PANES = ("roster", "posts", "inspector")


def _clip(text: str, width: int) -> str:
    if width <= 0:
        return ""
    clean = text.replace("\n", " ").replace("\r", " ")
    if len(clean) <= width:
        return clean.ljust(width)
    if width == 1:
        return clean[:1]
    return clean[: width - 1] + "~"


def load_board_snapshot(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now
    status = build_status(conn, project=proj, include_offline=False, now=ts)
    swarm = get_swarm_status(conn, project=proj)
    board = list_board_posts(conn, project=proj, limit=100)
    worktrees = list_worktrees(conn, project=proj, include_removed=False, now=ts)
    wt_conflicts = detect_worktree_conflicts(conn, project=proj)
    packs = list_context_packs(conn, project=proj, limit=50)
    stalls = analyze_stalls(conn, project=proj, now=ts)

    # Chronological Artifact & Context Pack timeline
    timeline: list[dict[str, Any]] = []
    for post in board.get("posts") or []:
        for art in post.get("artifacts") or []:
            timeline.append(
                {
                    "ts": int(post["created_at"]),
                    "kind": "post_artifact",
                    "name": Path(str(art)).name,
                    "path": str(art),
                    "owner": post["from_session"],
                    "ref": post["id"],
                    "state": post.get("kind", "notice"),
                }
            )
    for pk in packs:
        arts = pk.get("artifacts") or []
        timeline.append(
            {
                "ts": int(pk["created_at"]),
                "kind": "context_pack",
                "name": f"{pk['name']} ({len(arts)} file(s))",
                "path": str(arts[0]) if arts else pk["id"],
                "owner": pk["creator_session"],
                "ref": pk["id"],
                "state": f"{pk['summary_bytes']}B",
            }
        )
    if swarm:
        for t in swarm.get("tasks") or []:
            if t.get("artifact_path"):
                timeline.append(
                    {
                        "ts": int(t["updated_at"]),
                        "kind": "slice_artifact",
                        "name": Path(str(t["artifact_path"])).name,
                        "path": str(t["artifact_path"]),
                        "owner": t.get("owner_session_id") or "-",
                        "ref": t["id"],
                        "state": t["state"],
                    }
                )
    timeline.sort(key=lambda item: (item["ts"], item["ref"]), reverse=True)

    return {
        "project": proj,
        "timestamp": ts,
        "leader": (status.get("leaders") or {}).get(proj),
        "sessions": status.get("sessions") or [],
        "leases": status.get("leases") or [],
        "queues": status.get("queues") or [],
        "escalations": status.get("escalations") or [],
        "swarm": swarm,
        "posts": board.get("posts") or [],
        "senders": board.get("senders") or {},
        "worktrees": worktrees,
        "worktree_conflicts": wt_conflicts,
        "context_packs": packs,
        "artifacts_timeline": timeline,
        "stalls": stalls,
    }


@dataclass
class BoardAppState:
    active_view: str = "board"
    active_pane: str = "posts"
    roster_cursor: int = 0
    post_cursor: int = 0
    artifact_cursor: int = 0
    lock_cursor: int = 0
    expanded_ids: set[str] = field(default_factory=set)
    inspector_open: bool = False
    filter_session: str | None = None
    follow_thread: str | None = None
    zoom_overview: bool = False
    compose_mode: str | None = None  # None | 'post' | 'reply'
    compose_buffer: str = ""
    compose_parent_id: str | None = None
    status_line: str = ""
    quit_requested: bool = False


def filtered_posts(state: BoardAppState, snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    posts = list(snapshot.get("posts") or [])
    if state.filter_session:
        fs = state.filter_session
        alias_match: str | None = None
        for s in snapshot.get("sessions") or []:
            if s["session_id"] == fs and s.get("alias"):
                alias_match = f"@{s['alias']}"
                break
        posts = [
            p
            for p in posts
            if p.get("from_session") == fs
            or fs in (p.get("mentions") or [])
            or (alias_match and alias_match in (p.get("mentions") or []))
        ]
    if state.follow_thread:
        posts = [p for p in posts if p.get("thread_id") == state.follow_thread]
    return posts


def _clamp_cursors(state: BoardAppState, snapshot: dict[str, Any]) -> None:
    sessions = snapshot.get("sessions") or []
    posts = filtered_posts(state, snapshot)
    arts = snapshot.get("artifacts_timeline") or []
    locks = (snapshot.get("leases") or []) + (snapshot.get("worktrees") or [])
    state.roster_cursor = max(0, min(state.roster_cursor, max(0, len(sessions) - 1)))
    state.post_cursor = max(0, min(state.post_cursor, max(0, len(posts) - 1)))
    state.artifact_cursor = max(0, min(state.artifact_cursor, max(0, len(arts) - 1)))
    state.lock_cursor = max(0, min(state.lock_cursor, max(0, len(locks) - 1)))


def apply_key(
    state: BoardAppState,
    snapshot: dict[str, Any],
    key: str,
) -> tuple[BoardAppState, dict[str, Any] | None]:
    """Pure state transition for a key event; returns (state, optional compose submission)."""
    _clamp_cursors(state, snapshot)
    posts = filtered_posts(state, snapshot)
    sessions = snapshot.get("sessions") or []

    # Compose bar input handling
    if state.compose_mode is not None:
        if key in ("ESC", "\x1b"):
            state.compose_mode = None
            state.compose_buffer = ""
            state.compose_parent_id = None
            state.status_line = "Compose cancelled"
            return state, None
        if key in ("\n", "\r", "KEY_ENTER"):
            text = state.compose_buffer.strip()
            mode = state.compose_mode
            parent_id = state.compose_parent_id
            state.compose_mode = None
            state.compose_buffer = ""
            state.compose_parent_id = None
            if not text:
                state.status_line = "Compose cancelled (empty)"
                return state, None
            return state, {"action": mode, "text": text, "parent_id": parent_id}
        if key in ("KEY_BACKSPACE", "\x7f", "\b"):
            state.compose_buffer = state.compose_buffer[:-1]
            return state, None
        if len(key) == 1 and key >= " ":
            state.compose_buffer += key
        return state, None

    if key in ("q", "Q", "ESC", "\x1b"):
        state.quit_requested = True
        return state, None

    if key == "a":
        state.active_view = "board" if state.active_view == "artifacts" else "artifacts"
        return state, None
    if key == "l":
        state.active_view = "board" if state.active_view == "locks" else "locks"
        return state, None
    if key == "b":
        state.active_view = "board"
        return state, None

    if key == "\t":
        order = ("roster", "posts", "inspector") if state.inspector_open else ("roster", "posts")
        idx = order.index(state.active_pane) if state.active_pane in order else 0
        state.active_pane = order[(idx + 1) % len(order)]
        return state, None
    if key in ("KEY_BTAB", "SHIFT_TAB"):
        order = ("roster", "posts", "inspector") if state.inspector_open else ("roster", "posts")
        idx = order.index(state.active_pane) if state.active_pane in order else 0
        state.active_pane = order[(idx - 1) % len(order)]
        return state, None

    if key == "z":
        state.zoom_overview = not state.zoom_overview
        return state, None

    if key == "p":
        if sessions and 0 <= state.roster_cursor < len(sessions):
            sid = str(sessions[state.roster_cursor]["session_id"])
            state.filter_session = None if state.filter_session == sid else sid
            state.post_cursor = 0
        return state, None

    if key == "f":
        if posts and 0 <= state.post_cursor < len(posts):
            tid = str(posts[state.post_cursor]["thread_id"])
            state.follow_thread = None if state.follow_thread == tid else tid
            state.post_cursor = 0
        elif state.follow_thread is not None:
            state.follow_thread = None
        return state, None

    if key == " ":
        if state.active_view == "board" and posts and 0 <= state.post_cursor < len(posts):
            mid = str(posts[state.post_cursor]["id"])
            if mid in state.expanded_ids:
                state.expanded_ids.remove(mid)
            else:
                state.expanded_ids.add(mid)
        return state, None

    if key in ("\n", "\r", "KEY_ENTER"):
        if state.active_view == "board":
            state.inspector_open = not state.inspector_open
            if not state.inspector_open and state.active_pane == "inspector":
                state.active_pane = "posts"
        return state, None

    if key == "[":
        if posts:
            state.post_cursor = max(0, state.post_cursor - 1)
        return state, None
    if key == "]":
        if posts:
            state.post_cursor = min(len(posts) - 1, state.post_cursor + 1)
        return state, None

    if key in ("c", "C"):
        state.compose_mode = "post"
        state.compose_buffer = ""
        state.compose_parent_id = None
        return state, None
    if key in ("r", "R"):
        if posts and 0 <= state.post_cursor < len(posts):
            state.compose_mode = "reply"
            state.compose_buffer = ""
            state.compose_parent_id = str(posts[state.post_cursor]["id"])
        else:
            state.status_line = "No post selected to reply to"
        return state, None

    # Cursor movement
    delta = 0
    jump: str | None = None
    if key in ("j", "KEY_DOWN"):
        delta = 1
    elif key in ("k", "KEY_UP"):
        delta = -1
    elif key == "g":
        jump = "top"
    elif key == "G":
        jump = "bottom"

    if delta != 0 or jump is not None:
        if state.active_view == "artifacts":
            n = len(snapshot.get("artifacts_timeline") or [])
            if jump == "top":
                state.artifact_cursor = 0
            elif jump == "bottom":
                state.artifact_cursor = max(0, n - 1)
            else:
                state.artifact_cursor = max(0, min(max(0, n - 1), state.artifact_cursor + delta))
        elif state.active_view == "locks":
            n = len(snapshot.get("leases") or []) + len(snapshot.get("worktrees") or [])
            if jump == "top":
                state.lock_cursor = 0
            elif jump == "bottom":
                state.lock_cursor = max(0, n - 1)
            else:
                state.lock_cursor = max(0, min(max(0, n - 1), state.lock_cursor + delta))
        elif state.active_pane == "roster":
            n = len(sessions)
            if jump == "top":
                state.roster_cursor = 0
            elif jump == "bottom":
                state.roster_cursor = max(0, n - 1)
            else:
                state.roster_cursor = max(0, min(max(0, n - 1), state.roster_cursor + delta))
        else:
            n = len(posts)
            if jump == "top":
                state.post_cursor = 0
            elif jump == "bottom":
                state.post_cursor = max(0, n - 1)
            else:
                state.post_cursor = max(0, min(max(0, n - 1), state.post_cursor + delta))

    return state, None


def render_screen(
    state: BoardAppState,
    snapshot: dict[str, Any],
    width: int,
    height: int,
) -> list[str]:
    """Render an exact `height` x `width` character grid for the current TUI state."""
    w = max(1, int(width))
    h = max(1, int(height))
    if w < 40 or h < 12:
        lines = [_clip(f"Terminal too small ({w}x{h}; min 40x12)", w)]
        while len(lines) < h:
            lines.append(" " * w)
        return lines[:h]

    _clamp_cursors(state, snapshot)
    proj = snapshot.get("project", "_global")
    ldr = snapshot.get("leader")
    sessions = snapshot.get("sessions") or []
    stalls = snapshot.get("stalls") or []
    swarm = snapshot.get("swarm")

    lines: list[str] = []

    # Top title bar
    master_str = (
        f"master={ldr['holder_session_id']}(e{ldr['epoch']})"
        if ldr and ldr.get("alive")
        else "master=(none)"
    )
    filters: list[str] = []
    if state.filter_session:
        filters.append(f"member={state.filter_session}")
    if state.follow_thread:
        filters.append(f"thread={state.follow_thread}")
    filter_str = f" [{' '.join(filters)}]" if filters else ""
    lines.append(
        _clip(
            f" agent-bus [{proj}] view={state.active_view} {master_str}{filter_str}",
            w,
        )
    )

    # Collapsible Overview header
    show_overview = (h >= 24 and not state.zoom_overview) or (state.zoom_overview and h >= 18)
    if show_overview:
        if swarm:
            sm = swarm["summary"]
            ws_parts = [
                f"{ws}:{info['done']}/{info['total']}"
                for ws, info in sorted((sm.get("by_workstream") or {}).items())
            ]
            lines.append(
                _clip(
                    f" Swarm: {swarm['title']} | {sm['done']}/{sm['active_total']} done "
                    f"(work={sm['working']} rev={sm['in_review']} blk={sm['blocked']})",
                    w,
                )
            )
            if ws_parts:
                lines.append(_clip(" Slices: " + " | ".join(ws_parts), w))
        else:
            lines.append(
                _clip(
                    f" Sessions: {len(sessions)} | Leases: {len(snapshot.get('leases') or [])} "
                    f"| Worktrees: {len(snapshot.get('worktrees') or [])} | Escalations: {len(snapshot.get('escalations') or [])}",
                    w,
                )
            )
        if stalls:
            lines.append(
                _clip(
                    f" ! STALLS ({len(stalls)}): " + "; ".join(f"{s['code']}" for s in stalls[:3]),
                    w,
                )
            )
    else:
        stall_bit = f" STALLS={len(stalls)}" if stalls else ""
        prog_bit = (
            f" {swarm['summary']['done']}/{swarm['summary']['active_total']}"
            if swarm
            else ""
        )
        lines.append(_clip(f" [Overview collapsed]{prog_bit}{stall_bit}", w))

    lines.append("-" * w)

    # Footer (1 or 2 lines)
    footer_lines: list[str] = []
    if state.compose_mode is not None:
        prompt_lbl = "Post: " if state.compose_mode == "post" else f"Reply({state.compose_parent_id}): "
        footer_lines.append(_clip(prompt_lbl + state.compose_buffer + "_", w))
    elif state.status_line:
        footer_lines.append(_clip(" " + state.status_line, w))
    footer_lines.append(
        _clip(
            " [Tab]pane [j/k]nav [Enter]inspect [Space]expand [p]member [f]thread [a]artifacts [l]locks [c/r]post/reply [z]zoom [q]quit",
            w,
        )
    )

    body_height = max(1, h - len(lines) - len(footer_lines))

    if state.active_view == "artifacts":
        arts = snapshot.get("artifacts_timeline") or []
        lines.append(_clip(f" Artifact & Context Pack Timeline ({len(arts)})", w))
        rem = body_height - 1
        start = max(0, state.artifact_cursor - max(0, rem // 2))
        for idx in range(rem):
            ai = start + idx
            if ai < len(arts):
                item = arts[ai]
                mark = ">" if ai == state.artifact_cursor else " "
                lines.append(
                    _clip(
                        f"{mark} [{item['kind']}] {item['name']} ({item['state']}) by {item['owner']} -> {item['path']}",
                        w,
                    )
                )
            else:
                lines.append(" " * w)
    elif state.active_view == "locks":
        leases = snapshot.get("leases") or []
        wts = snapshot.get("worktrees") or []
        wt_conflicts = snapshot.get("worktree_conflicts") or []
        items: list[str] = [
            f"Project Master: {ldr['holder_session_id']} epoch={ldr['epoch']} alive={ldr['alive']}"
            if ldr
            else "Project Master: (none)"
        ]
        for c in wt_conflicts:
            items.append(f"! WORKTREE OVERLAP: {c['file']} in {', '.join(c['worktrees'])}")
        for lse in leases:
            items.append(
                f"[lease] {lse['kind']}:{lse['pattern']} holder={lse['holder_session_id']} ttl={lse['ttl_remaining']}s"
            )
        for wt in wts:
            dirty_tag = "clean" if wt.get("clean") else f"dirty({len(wt.get('dirty_files') or [])})"
            items.append(
                f"[worktree] {wt['name']} ({wt['mode']}) owner={wt['owner_session_id']} {dirty_tag} {wt['path']}"
            )
        for idx in range(body_height):
            if idx < len(items):
                mark = ">" if idx == state.lock_cursor else " "
                lines.append(_clip(f"{mark} {items[idx]}", w))
            else:
                lines.append(" " * w)
    else:
        # Board View: Roster (left) + Posts (right) + optional Inspector (bottom)
        insp_h = min(max(4, body_height // 3), body_height - 3) if (state.inspector_open and body_height >= 8) else 0
        top_h = body_height - insp_h

        roster_w = max(24, min(42, int(w * 0.40)))
        posts_w = max(10, w - roster_w - 3)

        posts = filtered_posts(state, snapshot)
        r_head = _clip(f"{'*' if state.active_pane == 'roster' else ' '}Roster ({len(sessions)})", roster_w)
        p_head = _clip(f"{'*' if state.active_pane == 'posts' else ' '}Posts ({len(posts)})", posts_w)
        lines.append(f"{r_head} | {p_head}")

        post_rows: list[str] = []
        selected_post_line = 0
        for pi, p in enumerate(posts):
            mark = ">" if pi == state.post_cursor else " "
            if pi == state.post_cursor:
                selected_post_line = len(post_rows)
            m_str = f" -> {' '.join(p.get('mentions') or [])}" if p.get("mentions") else ""
            post_rows.append(
                f"{mark} [{p['kind']}] {p['from_session']}{m_str}: {p['subject']}"
            )
            if p["id"] in state.expanded_ids:
                for bline in str(p["body"]).splitlines()[:3]:
                    post_rows.append(f"    {bline}")

        list_rows = max(0, top_h - 1)
        r_start = max(0, state.roster_cursor - max(0, list_rows // 2))
        p_start = max(0, selected_post_line - max(0, list_rows // 2))

        for row_i in range(list_rows):
            ri = r_start + row_i
            if ri < len(sessions):
                s = sessions[ri]
                rmark = ">" if ri == state.roster_cursor else " "
                alias = f"@{s['alias']}" if s.get("alias") else s["session_id"]
                model_tag = f" {s['model']}" if s.get("model") else ""
                doing_tag = f" · {s['doing']}" if s.get("doing") else ""
                r_txt = f"{rmark} {alias} [{s['harness']}/{s['status']}{model_tag}]{doing_tag}"
            else:
                r_txt = ""
            pi_line = p_start + row_i
            p_txt = post_rows[pi_line] if pi_line < len(post_rows) else ""
            lines.append(f"{_clip(r_txt, roster_w)} | {_clip(p_txt, posts_w)}")

        if insp_h > 0:
            lines.append("-" * w)
            sel = posts[state.post_cursor] if (posts and 0 <= state.post_cursor < len(posts)) else None
            insp_lines: list[str] = []
            if sel is None:
                insp_lines.append(" Inspector: (no post selected)")
            else:
                insp_lines.append(
                    f" Inspector [{sel['id']}] thread={sel['thread_id']} from={sel['from_session']} ({sel['subject']})"
                )
                if sel.get("artifacts"):
                    insp_lines.append(" Artifacts: " + ", ".join(str(a) for a in sel["artifacts"]))
                for bline in str(sel["body"]).splitlines():
                    insp_lines.append(" " + bline)
            for idx in range(insp_h - 1):
                lines.append(_clip(insp_lines[idx] if idx < len(insp_lines) else "", w))

    lines.extend(footer_lines)
    return lines[:h]


def dump_board_frame(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    width: int = 100,
    height: int = 28,
    view: str = "board",
) -> str:
    if view not in ALLOWED_TUI_VIEWS:
        raise ValueError(f"Invalid view {view!r}. Allowed: {', '.join(ALLOWED_TUI_VIEWS)}")
    snapshot = load_board_snapshot(conn, project=project)
    state = BoardAppState(active_view=view)
    return "\n".join(render_screen(state, snapshot, width, height))


def _submit_compose(
    conn: sqlite3.Connection,
    *,
    project: str,
    submission: dict[str, Any],
    root: Path | None,
) -> str:
    actor, _, _ = detect_identity(allow_human_fallback=True)
    text = str(submission["text"])
    if submission["action"] == "reply" and submission.get("parent_id"):
        res = reply_message(
            conn,
            from_session=actor,
            parent_msg_id=str(submission["parent_id"]),
            kind="reply",
            body=text,
            root=root,
        )
        return f"Replied {res['id']}"

    if ":" in text and text.split(":", 1)[0].strip() and len(text.split(":", 1)[0].strip()) <= 60:
        subj, body = text.split(":", 1)
        subj = subj.strip()
        body = body.strip() or subj
    else:
        subj = text[:60]
        body = text
    res = post_board_message(
        conn,
        from_session=actor,
        subject=subj,
        body=body,
        project=project,
        kind="query",
        priority="normal",
        root=root,
    )
    return f"Posted {res['id']}"


def run_board_tui(*, project: str | None = None, root: Path | None = None) -> int:
    if not sys.stdout.isatty():
        raise ValueError(
            "`agent-bus board --tui` requires an interactive TTY. "
            "Use `agent-bus board` or `agent-bus board --dump-frame 100x28` instead."
        )
    import curses  # stdlib-only, imported lazily so headless usage never requires _curses

    eff_proj = normalize_project(project) if project else detect_project()

    def _loop(stdscr: Any) -> int:
        curses.curs_set(0)
        stdscr.nodelay(False)
        stdscr.timeout(500)
        conn = open_db(root)
        try:
            last_ver = int(conn.execute("PRAGMA data_version").fetchone()[0])
            snapshot = load_board_snapshot(conn, project=eff_proj)
            state = BoardAppState()
            while not state.quit_requested:
                h, w = stdscr.getmaxyx()
                frame = render_screen(state, snapshot, max(1, w - 1), h)
                stdscr.erase()
                for row_idx, line in enumerate(frame):
                    try:
                        stdscr.addnstr(row_idx, 0, line, max(1, w - 1))
                    except curses.error:
                        pass
                stdscr.refresh()
                try:
                    key_val = stdscr.get_wch()
                except curses.error:
                    key_val = None

                if key_val is not None:
                    if isinstance(key_val, int):
                        key_map = {
                            curses.KEY_UP: "KEY_UP",
                            curses.KEY_DOWN: "KEY_DOWN",
                            curses.KEY_BTAB: "KEY_BTAB",
                            curses.KEY_BACKSPACE: "KEY_BACKSPACE",
                            curses.KEY_ENTER: "KEY_ENTER",
                            curses.KEY_RESIZE: "KEY_RESIZE",
                        }
                        key_str = key_map.get(key_val, "")
                    else:
                        key_str = str(key_val)
                    if key_str and key_str != "KEY_RESIZE":
                        state, submission = apply_key(state, snapshot, key_str)
                        if submission is not None:
                            try:
                                state.status_line = _submit_compose(
                                    conn,
                                    project=eff_proj,
                                    submission=submission,
                                    root=root,
                                )
                                snapshot = load_board_snapshot(conn, project=eff_proj)
                            except (FirewallError, ValueError) as exc:
                                state.status_line = f"Error: {exc}"

                cur_ver = int(conn.execute("PRAGMA data_version").fetchone()[0])
                if cur_ver != last_ver:
                    last_ver = cur_ver
                    snapshot = load_board_snapshot(conn, project=eff_proj)
            return 0
        finally:
            conn.close()

    return int(curses.wrapper(_loop))
