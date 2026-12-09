# Proposal

## Why

Antigravity native `/swarm` lets a coordinator (or worker adding helpers) fan out N sharded task slices sharing one brief in a single atomic call, and terminate obsolete tasks with scoped ownership rules. Today `agent-bus` forces callers to script `stage-artifact` plus N sequential `send` calls—risking partial batches on `STALE_EPOCH` or retry duplicates—and has no `task.cancel` control signal to abort queued or in-flight work.

## What Changes

- Add `agent-bus fanout` to atomically stage a shared brief artifact, publish a summary Board Post on `board:<project>`, and enqueue K sharded `task.assign` slice messages (`--slice` or `--count`) sharing one `fanout_id` and `thread_id`, guarded by optional `--epoch`, `--require-model`, `--fork`, `--verifier`, and `--idempotency-key`.
- Add `agent-bus cancel <msg_id_or_fanout_id> --reason <text>` with scoped authorization (only the task's `from_session` issuer, current live Project Master including post-failover masters at `epoch + 1`, or `human:<user>` may cancel), dropping `queued` slices to `cancelled` and emitting urgent `task.cancel` interrupts for `claimed`/`delivered` slices.
- Guard `reply` against completing a `cancelled` task cleanly.

## Capabilities

### New Capabilities
- `task-fanout`: Atomic sharded batch Fanout dispatch with shared brief Board Post and scoped `task.cancel` lifecycle control.

### Modified Capabilities
<!-- None: shared-board and model-quota-routing are sibling unarchived changes. -->

## Impact

- Affected Modules: `src/agent_bus/__init__.py`, `src/agent_bus/db.py`, `src/agent_bus/firewall.py`, `src/agent_bus/messaging.py`, and `src/agent_bus/cli.py`.
- Storage & CLI: Rebuilds `messages` table cleanly to widen `kind` (`'task.cancel'`) and `state` (`'cancelled'`) `CHECK` constraints and add `fanout_id`, `slice_index`, `slice_target`, `context_pack_id`, `verifier_target`, `cancelled_by`, `cancel_reason`; adds `fanout` and `cancel` CLI commands.
- Compatibility: Additive; relies on `shared-board` (`board:<project>` + `idempotency_keys`) and `model-quota-routing` (`required_model`).
