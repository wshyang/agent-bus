# Proposal

## Why

Antigravity native `/swarm` tracks each worker's model and pauses gracefully when a worker hits usage or rate limits rather than spinning on retries. Today `agent-bus` Sessions carry no model metadata or `paused_quota` state, so Role Queues (`queue:any/<role>`) cannot route work to an available Harness when another Harness hits quota limits or match tasks pinned to a specific model tier.

## What Changes

- Add optional `--model <slug>` metadata (and `AGENT_BUS_MODEL` env support in adapters) to `register` and `listen`, surfaced via `whoami`, `peers`, and `status`.
- Add a first-class `paused_quota` Session status (`agent-bus quota pause` / `quota resume`) with optional `--requeue-claimed`, `--reason`, and `--resume-after` auto-restore while keeping heartbeats alive.
- Exclude `paused_quota` Sessions from Role Queue spool wakes and `claim` operations, and add optional `--require-model <exact_or_prefix*>` filtering on `task.assign` messages.
- Add `agent-bus handoff-task <msg_id>` (grounded strictly in local SQLite + local Git Worktree Workspace + Context Pack transfer, without touching closed vendor LLM internals) so an in-progress task's uncommitted Worktree directory and Leases transfer atomically to another live Harness/model when a Session hits quota limits.

## Capabilities

### New Capabilities
- `model-quota-routing`: Session model capability metadata, graceful Quota Pause / resume lifecycle, and model/quota-aware Role Queue filtering.

### Modified Capabilities
<!-- None: existing capabilities have no prior OpenSpec specs yet. -->

## Impact

- Affected Modules: `src/agent_bus/__init__.py`, `src/agent_bus/db.py`, `src/agent_bus/firewall.py`, `src/agent_bus/messaging.py`, `src/agent_bus/spool.py`, `src/agent_bus/liveness.py`, `src/agent_bus/watch.py`, `src/agent_bus/cli.py`, and optional `AGENT_BUS_MODEL` pass-through in `adapters/`.
- Storage & CLI: Rebuilds `sessions` table cleanly to widen the `status` `CHECK` constraint with `'paused_quota'` and `'stopped'`, adds `model`, `quota_reason`, `paused_at`, `resume_after` plus `messages.required_model` / `handoff_meta_json`, and adds `agent-bus quota pause|resume`, `handoff-task`, and `--model` / `--require-model` flags.
- Compatibility: Additive and backward-compatible; Sessions without `--model` continue matching unpinned Role Queue tasks.
