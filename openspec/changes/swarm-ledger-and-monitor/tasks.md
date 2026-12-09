# Tasks

## 1. Schema Migration for Swarm Ledger & Stall Nudges

- [x] 1.1 Add additive migration in `src/agent_bus/db.py` creating `swarm_runs`, `idx_swarm_runs_active`, `swarm_tasks`, and `stall_nudges` tables; verify idempotent migration on existing DBs in `tests/test_ledger_and_monitor.py`.

## 2. Swarm Ledger Module & Lifecycle Hooks

- [x] 2.1 Implement `src/agent_bus/ledger.py` (`init_swarm`, `update_swarm_title`, `close_swarm`, `get_swarm_status`, `add_task`, `update_task`, `verify_task`, `list_tasks`, and `sync_task_on_*` helpers) with `@alias` resolution on `--waited-on`, Verifier Gate review queueing/approval/requeue, and `$done/$total` + workstream rollups; verify CRUD, Verifier Gate, and state validation in `tests/test_ledger_and_monitor.py`.
- [x] 2.2 Hook `ledger.sync_task_on_*` inside `fanout_tasks`, `claim_queue_task`, `reply_message`, and `cancel_tasks` in `src/agent_bus/messaging.py`, plus full-swarm failover (`swarm_runs.leader_epoch` + `swarm_summary` + `active_worktrees`) in `src/agent_bus/leader.py`; verify automatic lifecycle transitions and master failover continuity in `tests/test_ledger_and_monitor.py`.

## 3. Pure Coordination Stall Analysis Engine

- [x] 3.1 Implement `analyze_stalls` in `src/agent_bus/monitor.py` covering `WAIT_CYCLE`, `ALL_IDLE_OPEN_WORK`, `UNACKED_DELIVERY`, `UNSTAFFED_QUEUE`, and `ORPHANED_ESCALATION` with deterministic fingerprints and synthetic `now` support; verify all 5 detectors and false-positive thresholds in `tests/test_ledger_and_monitor.py`.

## 4. Cooldown Unstick Nudges, CLI & Status Integration

- [x] 4.1 Implement `emit_stall_nudges` in `src/agent_bus/monitor.py` (using `stall_nudges` cooldown table + `post_board_message`), wire `swarm` (`--verifier`), `tasks` (`add|update|verify|list`), and `monitor` subcommands in `src/agent_bus/cli.py`, and include active Swarm Ledger summary in `src/agent_bus/watch.py`; verify cooldown suppression and `--notify` CLI behavior in `tests/test_ledger_and_monitor.py`.

## 5. Documentation & Full Verification

- [x] 5.1 Document `swarm`, `tasks`, and `monitor` commands in `skills/agent-bus/SKILL.md` and `README.md`, then run `python3 -m unittest discover -s tests -v` to confirm all tests and audit hygiene checks pass.
