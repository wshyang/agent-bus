# Design

## Context

See `proposal.md` for motivation. In `src/agent_bus/db.py` (`SCHEMA_VERSION = 1`), `sessions.status` has an inline `CHECK (status IN ('online','idle','busy','offline'))`, and `project_leaders.holder_session_id` holds a `REFERENCES sessions(session_id)` foreign key. SQLite cannot alter a `CHECK` constraint in place with `ALTER TABLE`.

## Goals / Non-Goals

**Goals:**
- Widen `sessions.status` to include `'paused_quota'` and add `model`, `quota_reason`, `paused_at`, and `resume_after` columns cleanly on existing `bus.db` databases without losing rows or breaking foreign keys.
- Implement `pause_quota` and `resume_quota` in `src/agent_bus/messaging.py` alongside `required_model` validation in `src/agent_bus/firewall.py` and filtering in `claim_queue_task` / `emit_spool_notifications`.
- Keep all cross-module interfaces narrow and stdlib-only.

**Non-Goals:**
- Automatic HTTP polling of vendor billing/quota APIs (strictly forbidden by zero-network hygiene).
- Hot-swapping another company's live LLM in-memory, intercepting closed Harness 429 retries, or migrating proprietary conversation KV-caches (`agent-bus` transfers local SQLite state, Git Worktree paths, Leases, and Context Packs instead).

## Decisions

1. **SQLite `sessions` Table-Rebuild Migration Seam**
   - *Choice*: Add a migration step in `src/agent_bus/db.py` guarded by inspecting `sqlite_master` (`'paused_quota' not in schema_sql`). Perform the standard SQLite 12-step rebuild: set `PRAGMA foreign_keys=OFF` outside the transaction, execute `BEGIN IMMEDIATE`, create `sessions_new` with `CHECK (status IN ('online','idle','busy','paused_quota','stopped','offline'))` + new columns (`model TEXT`, `quota_reason TEXT`, `paused_at INTEGER`, `resume_after INTEGER`), copy rows, drop `sessions`, rename `sessions_new`, recreate `idx_sessions_project_status` and `idx_sessions_project_alias`, `COMMIT`, restore `PRAGMA foreign_keys=ON`, and assert `PRAGMA foreign_key_check` is empty; also add `messages.required_model TEXT` and `messages.handoff_meta_json TEXT` if absent.
   - *Alternative*: Dropping the `CHECK` constraint permanently or ignoring status enforcement at the DB layer. Rejected because SQLite schema constraints prevent silent invalid-state corruption from external tools.

2. **Model Pattern Matching Seam (`model_matches(session_model, required_model)`)**
   - *Choice*: Case-insensitive exact match (`a.lower() == b.lower()`) or single trailing wildcard prefix (`b[:-1].lower()` when `b.endswith("*")`). Validates `--model` and `--require-model` at the `identity.py` / `firewall.py` boundary (`^[A-Za-z0-9._:/-]{1,128}(\*)?$`, wildcard allowed only in `required_model`).
   - *Alternative*: Arbitrary regex matching. Rejected to avoid regex DoS and unpredictable matching semantics.

3. **Auto-Resume Timing**
   - *Choice*: Enforce `resume_after` expiration lazily inside `reap_stale(conn, ts)` and `heartbeat_session(conn, ...)` inside `BEGIN IMMEDIATE`, transitioning expired `'paused_quota'` rows to `'idle'` and clearing `quota_reason`, `paused_at`, and `resume_after`, with a `session.quota_resumed` audit event.
   - *Alternative*: Background daemon timer process. Rejected because `agent-bus` avoids persistent background daemons and relies on deterministic transactional reaping.

4. **Grounded Cross-Harness Handoff Seam (`handoff_task`)**
   - *Choice*: Store `{worktree, context_pack_id, handoff_from, bound_lease_ids}` in `messages.handoff_meta_json` when `handoff_task` re-queues a task (preserving `worktrees.owner_session_id` as `handoff_pending` / transferable until claimed), and inside `claim_queue_task` atomically reassign `worktrees.owner_session_id` and task-bound `leases.holder_session_id` to the claiming Session.
   - *Alternative*: Requiring the paused Harness to stay alive and coordinate transfer interactively. Rejected because rate-limited or exited Harnesses should hand off state in one atomic call.

## Risks / Trade-offs

- **Risk**: `PRAGMA foreign_keys=OFF` during table rebuild if another connection opens concurrently. → **Mitigation**: Acquire `BEGIN IMMEDIATE` right after setting `PRAGMA foreign_keys=OFF` (or guard DB open initialization before other operations) and run `PRAGMA foreign_key_check` before completing migration.
- **Risk**: `wait --once --queues` could wake an already-paused session or fail to exit `paused_quota` when `resume_after` passes. → **Mitigation**: `wait_for_messages` reads session status inside its loop; if `paused_quota` and `resume_after <= now`, `reap_stale` auto-resumes it so it cleanly picks up queued work again.
