# Tasks

## 1. Snapshot Loader & Headless State Machine

- [x] 1.1 Implement `load_board_snapshot`, `BoardAppState`, and `apply_key` in `src/agent_bus/tui.py` covering `board`/`artifacts`/`locks` view switching (`a`/`l`), pane switching (`Tab`/`Shift+Tab`), cursors (`j`/`k`/`↑`/`↓`/`g`/`G`), `Space` expand, `Enter`/`[`/`]` Inspector stepping, `p` member filter, `f` thread follow, and `z` zoom; verify all transitions against temp SQLite snapshots in `tests/test_board_tui.py`.

## 2. Responsive Character-Grid Renderer & Snapshot CLI

- [x] 2.1 Implement `render_screen(state, snapshot, width, height)` in `src/agent_bus/tui.py` (Overview progress + stall alerts, Roster with Harness/model badges, Posts, Inspector, Artifact Timeline view, Leases/Worktrees/Epoch view, compose bar, and `< 40x12` floor guard) plus `--dump-frame WxH [--view board|artifacts|locks]` on `agent-bus board` in `src/agent_bus/cli.py`; verify `100x30`, `80x20`, `30x10`, and multi-view frames in `tests/test_board_tui.py`.

## 3. Curses Loop, Human Steering & Pi Hint

- [x] 3.1 Implement `run_board_tui` (`curses.wrapper` with `500ms` timeout + `PRAGMA data_version` reactive reload), wire `c`/`r` inline human post/reply steering with firewall error footer handling, connect `agent-bus board --tui` (with non-TTY guard) in `src/agent_bus/cli.py`, and add `/bus-board` command hint in `adapters/pi/index.ts`; verify steering posts and non-TTY failure in `tests/test_board_tui.py`.

## 4. Documentation & Full Verification

- [x] 4.1 Document `agent-bus board --tui` and `--dump-frame` keybindings in `README.md` and `skills/agent-bus/SKILL.md`, then run `python3 -m unittest discover -s tests -v` to confirm all TUI, existing, and audit hygiene (`curses` stdlib) checks pass.
