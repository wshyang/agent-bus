# Proposal

## Why

Antigravity native `/swarm board` gives humans an interactive full-screen command center with Overview progress, Roster, Posts feed, Markdown message/artifact inspector, member/thread filters, and inline steering. `agent-bus` currently provides only static `status` dumps and scrolling `watch` text, making it tedious for humans to monitor multi-harness swarms, follow specific threads, or post quick steering replies.

## What Changes

- Add an interactive full-screen terminal board (`agent-bus board --tui`, plus `--dump-frame WxH [--view board|artifacts|locks]` for non-TTY snapshot inspection) built strictly with Python's stdlib `curses` module.
- Structure `src/agent_bus/tui.py` around a pure headless `BoardAppState` + `render_screen` character-grid seam so layout, navigation, filtering, scrolling, and responsive resizing are deterministically unit-testable without a TTY.
- Support keyboard navigation (`Tab`/`Shift+Tab`, `j`/`k`/`↑`/`↓`, `g`/`G`), inline expand (`Space`), full Inspector toggle/stepping (`Enter`, `[`, `]`), Roster member filter (`p`), thread follow (`f`), Overview zoom (`z`), **Artifact & Screenshot Timeline** view (`a`), **Leases, Worktrees & Master Epoch** view (`l`), reactive SQLite refresh, and inline human compose/reply (`c`/`r`).
- Add a `/bus-board` command hint in `adapters/pi/index.ts`.

## Capabilities

### New Capabilities
- `board-tui`: Interactive zero-dependency `curses` terminal board with headless-testable state/rendering, member/thread filtering, and inline human steering.

### Modified Capabilities
<!-- None: shared-board and swarm-ledger-monitor are sibling unarchived changes. -->

## Impact

- Affected Modules: new `src/agent_bus/tui.py`, `src/agent_bus/cli.py`, and `adapters/pi/index.ts`.
- Dependencies: Pure Python 3 stdlib `curses` only (verified against `tests/test_audit_hygiene.py`).
- Compatibility: Additive; `agent-bus board` without `--tui` continues emitting plain text or `--json` output.
