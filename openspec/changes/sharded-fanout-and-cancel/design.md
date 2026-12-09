# Design

## Context

See `proposal.md` for motivation. In `src/agent_bus/db.py`, `messages.kind` and `messages.state` both carry SQLite `CHECK` constraints (`kind IN (...)`, `state IN (...)`). Adding `'task.cancel'` and `'cancelled'` requires rebuilding `messages` cleanly inside a schema migration step, and `fanout` composes `stage_artifact`, `post_board_message`, and `send_message` inside a single `BEGIN IMMEDIATE` transaction.

## Goals / Non-Goals

**Goals:**
- Expose `fanout_tasks` and `cancel_tasks` as deep entry points inside `src/agent_bus/messaging.py` (all-or-nothing transactional semantics, idempotency check, scoped ownership check).
- Rebuild `messages` cleanly during migration to support `'task.cancel'`, `'cancelled'`, and sharding columns (`fanout_id`, `slice_index`, `slice_target`, `cancelled_by`, `cancel_reason`).

**Non-Goals:**
- Spawning external Harness processes to fill `count` slices (`agent-bus` dispatches to Role Queues or registered Sessions only).
- OS-level `SIGKILL` of another Harness process (`task.cancel` delivers an `urgent` interrupt via spool).

## Decisions

1. **SQLite `messages` Rebuild Migration Seam**
   - *Choice*: Check `sqlite_master` (`'task.cancel' not in messages_sql`) and rebuild `messages` inside `BEGIN IMMEDIATE` (after ensuring `PRAGMA foreign_keys=OFF` if needed, though `board_mentions` may reference `messages(id)`, so rebuild `messages` before/re-verify `PRAGMA foreign_key_check` after `COMMIT`), preserving all existing columns including `visibility`, `mentions_json`, `required_model`, and `handoff_meta_json` and adding `fanout_id TEXT`, `slice_index INTEGER`, `slice_target TEXT`, `context_pack_id TEXT`, `verifier_target TEXT`, `cancelled_by TEXT`, `cancel_reason TEXT` + `idx_messages_fanout`.
   - *Alternative*: Storing cancellation state in a separate side table. Rejected because `claim_queue_task`, `fetch_inbox`, and `status` all filter directly on `messages.state`.

2. **All-or-Nothing Fanout Transaction & Staged Artifact Rollback**
   - *Choice*: Stage the shared brief file (if `--brief` / `--brief-file` provided) *before* inserting SQLite rows, and unlink the newly created temp artifact file in an `except` block if the `BEGIN IMMEDIATE` transaction rolls back (e.g. `STALE_EPOCH` or `IDEMPOTENCY_KEY_REUSED`). Always check `idempotency_keys` *before* staging the shared brief artifact so idempotent retries never leave orphan artifact files.
   - *Alternative*: Calling existing `send_message` in N separate transactions. Rejected because partial failures leave stray slices and half-published board briefs.

3. **Scoped Ownership & Failover Authority for `cancel_tasks`**
   - *Choice*: Authorized callers = `{target.from_session, current_live_project_master, human:*}`. When Project Master failover advances `epoch -> epoch + 1`, the newly elected live master inherits supervisory `cancel` and `handoff-task` authority over prior masters' batches, while any deposed master passing an old `leader_epoch` is fenced by `verify_leader_epoch` (`STALE_EPOCH`, exit `6`). Already-terminal rows (`acked`, `expired`, `cancelled`) are reported in `skipped` cleanly rather than throwing errors on partial-progress Fanout batches.

## Risks / Trade-offs

- **Risk**: `reply_message` against a cancelled `task.assign` could mislead an orchestrator if allowed silently. → **Mitigation**: Reject `reply_message(..., kind="task.result")` when `parent["state"] == "cancelled"` with a clear `FirewallError("TASK_CANCELLED", ...)` (or `ValueError`), while still allowing `notice`/`query` if explicitly needed, or reject all completion replies clearly.
- **Risk**: `board_mentions` foreign key references `messages(id)` during `messages` table rebuild. → **Mitigation**: Disable `PRAGMA foreign_keys=OFF` across the rebuild transaction just like `sessions` rebuild in `model-quota-routing`, then restore `ON` and assert `PRAGMA foreign_key_check`.
