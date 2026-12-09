# Design

## Context

See `proposal.md` for motivation. `agent-bus` MUST remain strictly Python 3 stdlib only (`curses` is part of `sys.stdlib_module_names` and passes `tests/test_audit_hygiene.py`). Testing raw `curses.wrapper` loops directly in CI is brittle without a PTY, so we design `src/agent_bus/tui.py` around a deep, headless-testable state-and-grid seam.

## Goals / Non-Goals

**Goals:**
- Separate pure state management and rendering (`load_board_snapshot`, `BoardAppState`, `apply_key`, `render_screen`) from the thin `curses` terminal Adapter (`run_board_tui`).
- Support `--dump-frame WxH` on `agent-bus board` to exercise the exact same snapshot + renderer path non-interactively in scripts and tests.
- Keep `src/agent_bus/tui.py` stdlib-only and safe across small terminal resizes (`>= 40x12` floor).

**Non-Goals:**
- Kitty/Ghostty pixel graphics or animated bee sprites (plain ASCII/Unicode box drawing works uniformly across every macOS/Linux terminal and `tmux`).
- Third-party TUI frameworks (`textual`, `rich`, `urwid` — forbidden by stdlib-only hygiene).

## Decisions

1. **Pure Character-Grid Seam (`render_screen`) + Thin `curses` Adapter (`run_board_tui`)**
   - *Choice*:
     - `load_board_snapshot(conn, project)` reads active `swarm_runs`/`swarm_tasks`, Roster `sessions` (with `harness`, `model`, `paused_quota`/`stopped` badges), paginated `board` posts, open `escalations`, staged artifacts + `context_packs` timeline entries, `leases` + `worktrees` + `project_leaders` `epoch`, and `monitor.analyze_stalls` findings into an immutable snapshot dict.
     - `BoardAppState` tracks `active_view` (`board` | `artifacts` | `locks`), `active_pane` (`roster` | `posts` | `inspector`), cursors, `expanded_ids`, `inspector_open`, `filter_session`, `follow_thread`, `zoom_overview`, and `compose_mode` (`None` | `'post'` | `'reply'`).
     - `apply_key(state, snapshot, key_name)` handles `a`/`l` view toggles alongside board navigation and returns an updated `BoardAppState` with zero `curses` dependency.
     - `render_screen(state, snapshot, width, height) -> list[str]` returns exactly `height` padded lines of `width` chars, which `run_board_tui` blits via `stdscr.addnstr(...)`.
   - *Alternative*: Writing `stdscr.addstr` calls interleaved directly with SQLite queries and input handling. Rejected because it cannot be unit-tested cleanly without PTYs and breaks `codebase-design` testability.

2. **Reactive Refresh Without Busy Polling**
   - *Choice*: In `run_board_tui`, set `stdscr.timeout(500)` (`500ms` input wait). On each tick, check `PRAGMA data_version` (or max `audit_events.seq`) in SQLite; reload `load_board_snapshot` only when changed.
   - *Alternative*: Re-querying every table unconditionally at 60 FPS. Rejected to keep idle CPU near zero.

3. **Human Steering Input Bar (`c` / `r`)**
   - *Choice*: Single-line bottom compose bar inside `BoardAppState` with simple subject auto-derivation for `c` (first sentence/60 chars or explicit `Subject: body` prefix) and `reply_message` for `r`, catching `FirewallError` / `ValueError` and displaying the error in the status footer instead of crashing the TUI.

## Risks / Trade-offs

- **Risk**: Terminal resize (`KEY_RESIZE`) to very small dimensions (< 60x16) could cause `curses.error` on `addnstr` at the bottom-right corner. → **Mitigation**: Clamp all `render_screen` output lines to `width - 1` (or guard bottom-right cell writes in `curses`), and show a compact `"Terminal too small (min 40x12)"` notice below threshold.
- **Risk**: `curses` import fails on exotic stripped Python builds without `libncurses`. → **Mitigation**: Import `curses` inside `run_board_tui` (or cleanly wrap `ImportError`) so headless commands, `--dump-frame`, and `tui.py` unit tests never require `_curses` unless launching `--tui`.
