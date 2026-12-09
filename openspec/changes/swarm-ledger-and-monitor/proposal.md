# Proposal

## Why

Antigravity native `/swarm` surfaces structured progress (`title`, goal, `$done/$total` workstream slice states such as `working`, `in_review`, `waiting_on_peer`, `done`, `failed`) and runs a `swarm_monitor` that detects coordination stalls among live processes and nudges the single member who can unstick progress. `agent-bus` currently checks only OS PID/TTL liveness and raw message queues, leaving circular peer waits, silent unacked deliveries, and unstaffed queues invisible until a human intervenes.

## What Changes

- Add a per-project **Swarm Ledger** (`swarm_runs` + `swarm_tasks` tables) managed via `agent-bus swarm init|title|close|status` and `agent-bus tasks add|update|verify|list`, with automatic lifecycle transitions hooked into `fanout`, `claim`, `reply`, and `cancel` plus an independent **Verifier Gate** (`in_review -> done|working`).
- Extend Project Master failover (`leader.py`) so takeovers update active `swarm_runs.leader_epoch` and return full Swarm Ledger and Worktree Workspace continuity to the backup Coordinator.
- Add a deterministic, pure-analysis **Coordination Stall** detector (`agent-bus monitor`) covering 5 live-bus failure modes: `WAIT_CYCLE`, `ALL_IDLE_OPEN_WORK`, `UNACKED_DELIVERY`, `UNSTAFFED_QUEUE`, and `ORPHANED_ESCALATION`.
- Add cooldown-deduplicated single-target unstick nudges (`agent-bus monitor --notify`) that emit at most one Board Post `@mention` per `(project, stall_fingerprint)` within `--cooldown` seconds.

## Capabilities

### New Capabilities
- `swarm-ledger-monitor`: Structured per-project Swarm Ledger progress tracking and deterministic semantic Coordination Stall detection with cooldown-deduplicated unstick nudges.

### Modified Capabilities
<!-- None: shared-board and task-fanout are sibling unarchived changes. -->

## Impact

- Affected Modules: `src/agent_bus/db.py`, `src/agent_bus/messaging.py`, `src/agent_bus/leader.py`, `src/agent_bus/watch.py`, `src/agent_bus/cli.py`, plus two new deep Modules `src/agent_bus/ledger.py` and `src/agent_bus/monitor.py`.
- Storage & CLI: Adds `swarm_runs`, `swarm_tasks`, and `stall_nudges` tables in `bus.db`, plus `swarm`, `tasks`, and `monitor` CLI subcommand groups.
- Compatibility: Additive; projects without an active `swarm_runs` row continue using `agent-bus` normally, and `monitor` still detects `UNACKED_DELIVERY`, `UNSTAFFED_QUEUE`, and `ORPHANED_ESCALATION`.
