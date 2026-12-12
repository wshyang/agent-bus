# Design (retroactive — shipped 2026-12-07)

## Context

agy sessions cannot poll (`Stop` hook is synchronous). The Dec 7 implementation added a background `agent-bus wait` process per session: kqueue on spool dirs for zero-CPU idle, a per-session flock so two waiters never race, and post-commit hooks so spool files appear only once the DB transaction is durable.

## Decisions

1. **kqueue over polling.** `SpoolWatcher` registers spool directories with the kernel; wake latency is event-driven and idle CPU is 0%. Heartbeats (30s) keep the waiter provably alive.
2. **One waiter per session.** `acquire_waiter_lock` (`spool.py:79`) takes an flock lockfile; a second `wait` prints `(agent-bus waiter already active for this session)` (`cli.py:840`) instead of double-delivering.
3. **Post-commit spool appends.** `_POST_COMMIT_HOOKS` (`db.py:809`) run callbacks after commit (`db.py:831-846`), so a spool wake never points at uncommitted state.
4. **Coalescing.** `urgent` mail wakes immediately; `normal` mail coalesces over `--coalesce-ms` (default 1500) so bursts arrive as one digest.
5. **Subagents never trapped.** The agy Stop hook returns `{}` immediately for subagent payloads; only listening non-subagent sessions re-arm `wait`.
6. **Listen default `normal` (co-shipped).** Registration defaults to listening (`cli.py:234`) so freshly started harnesses receive mail without a manual `listen` step; `listen off` still stops the waiter cleanly.

## Evidence

- `src/agent_bus/spool.py:79` `acquire_waiter_lock`, `:152` `SpoolWatcher`.
- `src/agent_bus/db.py:809-846` post-commit hook registry.
- `src/agent_bus/cli.py:584` `wait` subcommand, `:1015` `waiter_active`.
- `tests/test_spools_and_wait.py` covers watcher/lock/wait behavior.
- Provenance: pi session `01a26a3a` audit of agy `8744066b` (12 `edit_file` calls, 2026-12-07) and pi `01a24fb8` (`sed -i` listen-default flip).
