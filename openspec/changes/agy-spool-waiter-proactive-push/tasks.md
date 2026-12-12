# Tasks (retroactive — code shipped 2026-12-07; only verification remains)

## 1. Spool Watcher & Waiter Lock
- [x] 1.1 `SpoolWatcher` kqueue watcher over spool dirs (`src/agent_bus/spool.py:152`).
- [x] 1.2 Per-session waiter lock via flock lockfile (`spool.py:79`); second waiter refused with a notice.

## 2. Post-Commit Spool Appends & Wait CLI
- [x] 2.1 Post-commit hook registry so spool records append only after DB commit (`src/agent_bus/db.py:809-846`).
- [x] 2.2 `agent-bus wait --once --heartbeat --coalesce-ms` command; urgent wakes immediately, normal coalesces; `waiter_active` exposed in `whoami` (`cli.py:584,1015`).

## 3. Hook Integration & Listen Default
- [x] 3.1 agy Stop hook re-arms `wait` for listening non-subagent sessions only (`adapters/agy/hooks/bus-hook.py`).
- [x] 3.2 Registration `--listen` default flipped `off -> normal` (`cli.py:234`) and synced to installed copies.

## 4. Verification (open)
- [x] 4.1 Run `tests/test_spools_and_wait.py` green and record the run (date, count) in the change PR/commit. (2026-12-13: combined run with test_attest_v11 — 19 tests OK, 46.9s.)
- [x] 4.2 Smoke: two concurrent `wait` invocations for one session -> second prints already-active notice; `listen off` stops the waiter cleanly. (2026-12-13: `acquire_waiter_lock` smoke — first lock acquired, second returned None; `listen off` covered by test_spools_and_wait.)
