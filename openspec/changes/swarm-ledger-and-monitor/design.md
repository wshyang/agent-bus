# Design

## Context

See `proposal.md` for motivation. Existing liveness in `src/agent_bus/liveness.py` sweeps dead OS PIDs and expired TTLs, while `src/agent_bus/watch.py` formats project status. This change adds two pure-stdlib deep Modules: `src/agent_bus/ledger.py` and `src/agent_bus/monitor.py`.

## Goals / Non-Goals

**Goals:**
- Provide `src/agent_bus/ledger.py` managing `swarm_runs` (one active run per project via partial unique index) and `swarm_tasks` with deterministic status rollups and thin hooks from `messaging.py`.
- Provide `src/agent_bus/monitor.py` with a pure, side-effect-free `analyze_stalls(conn, project, now=..., thresholds=...)` Interface and a separate `emit_stall_nudges(...)` wrapper backed by `stall_nudges` cooldown state.
- Ensure zero background loops or sleeper threads inside `monitor.py` (one-shot invocation composable with cron/hooks or manual `/swarm` monitor workflows).

**Non-Goals:**
- Spawning an autonomous background monitor daemon process.
- Tracking token or dollar cost per API request inside `agent-bus` (Harnesses own billing).

## Decisions

1. **Swarm Ledger Schema (`swarm_runs` + `swarm_tasks`)**
   - *Choice*:
     - `swarm_runs(id, project, title, goal, verifier_target, leader_epoch, status CHECK ('active','closed'), created_by, created_at, closed_at)` plus `CREATE UNIQUE INDEX idx_swarm_runs_active ON swarm_runs(project) WHERE status = 'active'` so one project has at most one active Swarm Ledger at a time.
     - `swarm_tasks(id, run_id, project, workstream, title, state CHECK ('pending','working','in_review','waiting_on_peer','blocked','done','failed','cancelled'), owner_session_id, waited_on_session_id, verifier_target, linked_message_id, worktree_name, context_pack_id, artifact_path, notes, created_at, updated_at)`.
   - *Alternative*: Parsing markdown checklist files on disk. Rejected because markdown parsing across concurrent workers races and lacks transactional coupling with `fanout`/`claim`/`reply`.

2. **Coupling Seams: `messaging.py` & `leader.py` ↔ `ledger.py`**
   - *Choice*: Inside `fanout_tasks`, `claim_queue_task`, `reply_message`, and `cancel_tasks`, call `ledger.sync_task_on_*` inside the same `BEGIN IMMEDIATE` transaction when an active `swarm_runs` row exists. When `verifier_target` is set, `sync_task_on_reply` sets `in_review` and enqueues the review task atomically; `verify_task` approves (`done`) or requeues (`working` + wake). Inside `leader.claim_leader`, advance `swarm_runs.leader_epoch` and attach `swarm_summary` + `active_worktrees` to the takeover output.
   - *Locality*: All state transition validation (`ALLOWED_SWARM_TASK_STATES`) and rollup queries live inside `ledger.py`.

3. **Pure `analyze_stalls` Seam + Deterministic `stall_fingerprint`**
   - *Choice*: `analyze_stalls(conn, project, now=..., thresholds=...)` performs read-only queries (after `reap_stale(conn, now)`) and returns structured findings `{code, severity, fingerprint, summary, unstick_target, evidence}` sorted deterministically. Fingerprints hash `(code, sorted_entity_ids)` (e.g. `WAIT_CYCLE:agy:1|claude:2`, `UNACKED_DELIVERY:msg_123`), stored in `stall_nudges(project, fingerprint, last_notified_at, last_msg_id, PRIMARY KEY(project, fingerprint))`.
   - *Unstick Target Rule*: If `ORPHANED_ESCALATION` (no live Project Master), `unstick_target` is `None` (logged for human `escalations` / TUI alert rather than pinging random workers); for `WAIT_CYCLE`/`ALL_IDLE_OPEN_WORK`/`UNSTAFFED_QUEUE` target is live Project Master; for `UNACKED_DELIVERY` target is the silent Session.

## Risks / Trade-offs

- **Risk**: Aggressive default thresholds could emit premature nudges during long compilations or test runs. → **Mitigation**: Conservative defaults (`ack_threshold=300s`, `idle_threshold=180s`, `queue_threshold=120s`, `cooldown=600s`) all configurable via CLI flags and only nudging when `--notify` is passed.
- **Risk**: `waiting_on_peer` passed with `@alias` or `<harness>:<id>` might resolve to an ambiguous or offline Session. → **Mitigation**: Resolve `@alias` to canonical `session_id` at `tasks update` write time via `sessions`, failing clearly on unknown alias.
