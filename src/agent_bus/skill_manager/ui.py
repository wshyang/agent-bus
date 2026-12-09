"""Headless-testable checkbox TUI and confirmation dialogs for skill-manager."""

from __future__ import annotations

from dataclasses import dataclass, field
import sys
from pathlib import Path
from typing import Any

from .commands import CommandPreview, format_preview
from .manager import ApplyResult, PlanEntry, SkillPair, apply_plan, build_plan, discover_pairs, render_plan
from .state import StateStore


def _safe(text: str) -> str:
    return "".join(char if char.isprintable() else " " for char in str(text)).replace("\n", " ").replace("\r", " ")


def _clip(text: str, width: int) -> str:
    if width <= 0:
        return ""
    text = _safe(text)
    if len(text) <= width:
        return text.ljust(width)
    if width == 1:
        return text[:1]
    return text[: width - 1] + "~"


def move_cursor(cursor: int, delta: int, count: int) -> int:
    return max(0, min(max(0, count - 1), cursor + delta))


def toggle_pair(pairs: list[SkillPair], index: int) -> None:
    if 0 <= index < len(pairs):
        pairs[index].selected = not pairs[index].selected


_TARGET_NAMES = {"agy": "Agy", "claude": "Claude Code", "opencode": "OpenCode", "pi": "Pi"}


def render_selector(pairs: list[SkillPair], cursor: int, width: int, height: int, *, scope: str = "user") -> list[str]:
    width, height = max(1, width), max(1, height)
    if width < 48 or height < 8:
        return [_clip(f"Terminal too small ({width}x{height}; min 48x8)", width)] + [" " * width] * (height - 1)
    lines = [
        _clip(" Skill Manager — select skills per harness", width),
        _clip(f" Scope: {scope} | Existing installations start checked. Space toggles; Enter previews.", width),
        _clip("-" * width, width),
    ]
    visible = max(1, height - 5)
    start = max(0, min(max(0, len(pairs) - visible), cursor - visible // 2))
    for index in range(start, min(len(pairs), start + visible)):
        pair = pairs[index]
        target_name = _TARGET_NAMES.get(pair.target, pair.target)
        marker = "[x]" if pair.selected else "[ ]"
        cursor_mark = ">" if index == cursor else " "
        row = f"{cursor_mark}{marker} {pair.definition.name}  {target_name}  {pair.status}"
        lines.append(_clip(row, width))
    if not pairs:
        lines.append(_clip("No valid skill definitions found.", width))
    lines.append(_clip("-" * width, width))
    lines.append(_clip("↑/↓ move  Space toggle  Enter preview  q quit", width))
    while len(lines) < height:
        lines.append(" " * width)
    return lines[:height]


def render_plan_screen(
    plan: list[PlanEntry], width: int, height: int, *, status: str = "", offset: int = 0
) -> list[str]:
    width, height = max(1, width), max(1, height)
    body = render_plan(plan)
    visible = max(1, height - 4)
    start = max(0, min(max(0, len(body) - visible), offset))
    lines = [_clip(" Apply skill-manager plan", width), _clip("-" * width, width)]
    lines.extend(_clip(line, width) for line in body[start:start + visible])
    lines.append(_clip(f"Plan rows {start + 1}-{min(len(body), start + visible)} of {len(body)}", width))
    if status:
        lines.append(_clip(f"Status: {status}", width))
    lines.append(_clip("↑/↓ scroll  y apply  n back  q quit", width))
    return (lines + [" " * width] * height)[:height]


def render_results(results: list[ApplyResult], width: int, height: int, *, offset: int = 0) -> list[str]:
    width, height = max(1, width), max(1, height)
    body = [f"{item.action}: {item.skill_id} [{item.target}] — {item.message}" for item in results]
    visible = max(1, height - 4)
    start = max(0, min(max(0, len(body) - visible), offset))
    lines = [_clip(" Skill-manager results", width), _clip("-" * width, width)]
    lines.extend(_clip(line, width) for line in body[start:start + visible])
    lines.append(_clip(f"Results {start + 1}-{min(len(body), start + visible)} of {len(body)}", width))
    lines.append(_clip("↑/↓ scroll  Enter return to selections  q quit", width))
    return (lines + [" " * width] * height)[:height]


@dataclass
class SkillManagerUIState:
    pairs: list[SkillPair]
    cursor: int = 0
    screen: str = "select"
    scroll: int = 0
    plan: list[PlanEntry] = field(default_factory=list)
    results: list[ApplyResult] = field(default_factory=list)
    quit_requested: bool = False


def apply_ui_key(
    state: SkillManagerUIState, key: str, *, home: Path | None = None, project_root: Path | None = None
) -> str | None:
    """Pure key transition; returns 'preview', 'apply', or None."""
    if key in ("q", "Q", "ESC", "\x1b"):
        state.quit_requested = True
        return None
    if state.screen == "select":
        if key in ("KEY_UP", "k"):
            state.cursor = move_cursor(state.cursor, -1, len(state.pairs))
        elif key in ("KEY_DOWN", "j"):
            state.cursor = move_cursor(state.cursor, 1, len(state.pairs))
        elif key == " ":
            toggle_pair(state.pairs, state.cursor)
        elif key in ("\n", "\r", "KEY_ENTER"):
            state.plan = build_plan(state.pairs, home=home, project_root=project_root)
            state.screen = "plan"
            state.scroll = 0
            return "preview"
    elif state.screen == "plan":
        if key in ("KEY_UP", "k"):
            state.scroll = max(0, state.scroll - 1)
        elif key in ("KEY_DOWN", "j"):
            state.scroll = min(state.scroll + 1, max(0, len(render_plan(state.plan)) - 1))
        elif key in ("n", "N"):
            state.screen = "select"
            state.plan = []
            state.scroll = 0
        elif key in ("y", "Y"):
            return "apply"
    elif state.screen == "results":
        if key in ("KEY_UP", "k"):
            state.scroll = max(0, state.scroll - 1)
        elif key in ("KEY_DOWN", "j"):
            state.scroll = min(state.scroll + 1, max(0, len(state.results) - 1))
        elif key in ("\n", "\r", "KEY_ENTER", "n", "N"):
            state.screen = "select"
            state.plan = []
            state.results = []
            state.scroll = 0
    return None


def _draw(stdscr: Any, lines: list[str]) -> None:
    import curses

    stdscr.erase()
    for row, line in enumerate(lines):
        try:
            stdscr.addnstr(row, 0, line, max(1, len(line)))
        except curses.error:
            pass
    stdscr.refresh()


def _confirm_dialog(stdscr: Any, title: str, body: list[str]) -> bool:
    import curses

    offset = 0
    while True:
        height, width = stdscr.getmaxyx()
        width, height = max(1, width - 1), max(1, height)
        visible = max(1, height - 4)
        lines = [_clip(title, width), _clip("-" * width, width)]
        lines.extend(_clip(line, width) for line in body[offset:offset + visible])
        lines.extend([_clip("↑/↓ scroll  y confirm  n decline", width)])
        _draw(stdscr, (lines + [" " * width] * height)[:height])
        try:
            key = stdscr.get_wch()
        except curses.error:
            continue
        if isinstance(key, int):
            if key == curses.KEY_UP:
                offset = max(0, offset - 1)
                continue
            if key == curses.KEY_DOWN:
                offset = min(max(0, len(body) - visible), offset + 1)
                continue
            continue
        if key in ("y", "Y"):
            return True
        if key in ("n", "N", "q", "Q", "\x1b"):
            return False


def run_skill_manager_tui(
    definitions,
    *,
    home: Path | None = None,
    state_store: StateStore | None = None,
    project_root: Path | None = None,
) -> int:
    import curses

    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("skill-manager requires an interactive TTY; use --validate-catalog for a catalog check")

    home_path = Path(home or Path.home()).resolve()
    store = (state_store or StateStore(home_path)).load()
    state = SkillManagerUIState(discover_pairs(definitions, home=home_path, project_root=project_root))

    def _loop(stdscr: Any) -> int:
        try:
            curses.curs_set(0)
        except curses.error:
            pass
        stdscr.keypad(True)
        stdscr.timeout(-1)
        while not state.quit_requested:
            height, width = stdscr.getmaxyx()
            if state.screen == "select":
                scope = f"user + project {project_root}" if project_root else "per-user"
                frame = render_selector(state.pairs, state.cursor, width - 1, height, scope=scope)
            elif state.screen == "plan":
                frame = render_plan_screen(state.plan, width - 1, height, offset=state.scroll)
            else:
                frame = render_results(state.results, width - 1, height, offset=state.scroll)
            _draw(stdscr, frame)
            try:
                key_value = stdscr.get_wch()
            except curses.error:
                continue
            if isinstance(key_value, int):
                keys = {
                    curses.KEY_UP: "KEY_UP", curses.KEY_DOWN: "KEY_DOWN",
                    curses.KEY_ENTER: "KEY_ENTER", curses.KEY_RESIZE: "KEY_RESIZE",
                }
                key = keys.get(key_value, "")
            else:
                key = str(key_value)
            event = apply_ui_key(state, key, home=home_path, project_root=project_root)
            if event == "apply":
                command_confirm = lambda preview: _confirm_dialog(
                    stdscr, "Approve external command", format_preview(preview).splitlines()
                )
                write_confirm = lambda name, action, path, digest: _confirm_dialog(
                    stdscr, f"Confirm {action} for {name}", [f"destination: {path}", f"content sha256: {digest}"]
                )
                conflict_confirm = lambda name, target, path, current, desired: _confirm_dialog(
                    stdscr, f"Replace conflicting skill for {name} [{target}]?",
                    [f"destination: {path}", f"current: {current}", f"source: {desired}", "This can replace user edits."],
                )
                state.results = apply_plan(
                    state.plan,
                    home=home_path,
                    state_store=store,
                    project_root=project_root,
                    confirm_command=command_confirm,
                    confirm_write=write_confirm,
                    confirm_conflict=conflict_confirm,
                )
                state.pairs = discover_pairs(definitions, home=home_path, project_root=project_root)
                state.cursor = move_cursor(state.cursor, 0, len(state.pairs))
                state.scroll = 0
                state.screen = "results"
        return 0

    return int(curses.wrapper(_loop))
