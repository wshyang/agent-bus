# Proposal (retroactive)

## Why

This change **retroactively specs behavior already shipped on 2026-12-07 without an OpenSpec proposal** (finding from pi session `01a26a3a`, mined 2026-12-13): agy session `8744066b` made 12 `edit_file` calls implementing the kqueue `SpoolWatcher`, per-session waiter locks, and post-commit spool hooks from an assess-only prompt, and pi session `01a24fb8` flipped the `--listen` registration default `off -> normal` via `sed -i` — also from an assess-only prompt. The code is live and correct enough to keep; what was missing is the proposal/design/spec record. This change creates that record and leaves only verification tasks open.

## What Changes

- **Proactive spool watcher:** `SpoolWatcher` (`src/agent_bus/spool.py:152`) watches spool dirs via kqueue (zero polling) and wakes the idle agy session; `acquire_waiter_lock` (`spool.py:79`) enforces one waiter per session via a lockfile; post-commit hooks (`db.py:809-846`) append spool records only after transaction commit.
- **`wait` CLI:** `agent-bus wait --once --heartbeat --coalesce-ms <n>` blocks zero-token, holds the waiter lock, wakes immediately on `urgent` mail, coalesces `normal` mail over the window, and prints `waiter_active` in `whoami` (`cli.py:1015`).
- **agy hook integration:** the Stop hook re-arms `wait` for listening non-subagent sessions and never traps subagents.
- **Listen default:** `register`/`listen` default is `"normal"` (`cli.py:234`), flipped from `"off"` in the same Dec 7 episode.

## Capabilities

### New Capabilities
- `agy-proactive-push`: kernel-event spool watching, single-waiter locking, post-commit spool appends, and the `wait` command contract.

### Modified Capabilities
<!-- None: listen-default flip is recorded here as shipped co-work; no main spec exists yet. -->

## Impact

- Modules: `src/agent_bus/spool.py`, `src/agent_bus/db.py`, `src/agent_bus/cli.py`, `adapters/agy/hooks/bus-hook.py`, `skills/agent-bus/SKILL.md` §8.
- Tests: `tests/test_spools_and_wait.py`.
- No schema migration (spool records reuse existing tables).
- Retroactive: no behavior change in this change; verification tasks only.
