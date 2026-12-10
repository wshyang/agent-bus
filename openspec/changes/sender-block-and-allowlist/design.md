# Design: sender-block-and-allowlist

## Context
- `send_message()` (`src/agent_bus/messaging.py:1215-1276`) inserts direct messages and calls `emit_spool_notifications()` (`src/agent_bus/spool.py:294-358`) without checking any per-recipient block or allow-list.
- `peer_trust` (`decision='deny'`) only annotates `trust=declined` at read time; it never stops spool wakeups.
- All 4 harness adapters (`agy`, `claude`, `pi`, `opencode`) wake exclusively from `spool.py` / `inbox`, so central enforcement in `agent-bus` requires zero adapter modifications.

## Decisions

### 1. Schema Migration (`SCHEMA_VERSION` 7 → 8) in `src/agent_bus/db.py`
- Add column `filter_mode TEXT NOT NULL DEFAULT 'open'` to `sessions` (`CHECK (filter_mode IN ('open', 'allowlist', 'allowlist-mute'))`).
- Add table `session_filters`:
  ```sql
  CREATE TABLE IF NOT EXISTS session_filters (
      recipient_session TEXT NOT NULL,
      rule_type         TEXT NOT NULL CHECK (rule_type IN ('block', 'allow')),
      pattern           TEXT NOT NULL,
      reason            TEXT,
      created_at        INTEGER NOT NULL,
      PRIMARY KEY (recipient_session, rule_type, pattern)
  );
  CREATE INDEX IF NOT EXISTS idx_session_filters_recipient
      ON session_filters(recipient_session, rule_type);
  ```
- Guarded `_migrate_v7_to_v8(conn)` in `MIGRATIONS` (preserves newer-schema refusal guard in `open_db`).

### 2. Dedicated `src/agent_bus/filters.py` Module (Deep, Single-Responsibility Seam)
- **Pattern normalization & validation:**
  - Exact session id: `<harness>:<native_id>` (validated via `parse_session_id`)
  - Alias: `@<alias>` (validated via `validate_alias`)
  - Role: `role:<role>` (validated via `validate_role`)
- **Authorization (`_require_filter_authority`):**
  - If `target_recipient == actor_session`: require `verify_caller(conn, actor_session) is True`.
  - Else (`--for <recipient>`): require human terminal identity (reuse `_require_human_only(actor_session)` from `trust.py`).
  - Otherwise raise `FirewallError("CALLER_UNVERIFIED", ...)`.
- **Evaluation (`evaluate_sender_filter(conn, *, recipient_session, sender_session, sender_verified, project, now)`):**
  - Returns `FilterDecision(action='allow'|'block'|'allowlist-reject'|'allowlist-mute', reason=..., repeated_count=...)`.
  - Precedence:
    1. If `sender_session.startswith("human:")`: return `'allow'`.
    2. Look up sender row (`alias`, `role`, `project`) and recipient `filter_mode` + `session_filters` rows.
    3. Match `block` patterns against `(sender_session, f"@{sender_alias}", f"role:{sender_role}")` (matching `block` does NOT require `sender_verified` so even unattested/spoofed sends from a blocked ID are blocked!). If matched → return `'block'` with stored `reason` and recent `message.blocked` count in last 300s.
    4. If `filter_mode in ('allowlist', 'allowlist-mute')`:
       - Require `sender_verified is True` to pass any `allow` pattern (prevents `--session` spoofing from bypassing allow-lists).
       - If matched → `'allow'`; else return `'allowlist-reject'` or `'allowlist-mute'`.
    5. Otherwise return `'allow'`.

### 3. Enforcement Points
- **Direct / Alias `send_message()` (`src/agent_bus/messaging.py`):**
  - Run `evaluate_sender_filter(...)` after resolving `resolved_to` and `_reject_unavailable_recipient`, BEFORE inserting into `messages`.
  - On `'block'`: record `message.blocked` audit event (in its own tx so rollback does not erase the audit trail, matching `audit_mismatch` pattern in `trust.py`!), then raise `FirewallError("RECIPIENT_BLOCKED", ...)`. If `recent_count + 1 >= 3`, prefix with `REPEATED_BLOCKED_SEND (attempt N in 5m)`.
  - On `'allowlist-reject'`: record `message.blocked` (detail `mode=allowlist`), raise `FirewallError("RECIPIENT_ALLOWLISTED", ...)`.
  - On `'allowlist-mute'`: downgrade `eff_priority = "low"` (so `emit_spool_notifications` skips wake) and return `"muted_by_allowlist": True` on the result dict so `cli.py` prints a stderr notice to the sender.
- **Multi-recipient (`project:*`, `board` mentions, `queue:*`):**
  - In `send_message` (`project:*` fanout) and `post_board_message` (`board_mentions`) and `emit_spool_notifications` (`spool.py` for `board`, `queue`, `project`): call `evaluate_sender_filter(...)` per recipient and skip any recipient whose decision is not `'allow'` (for `allowlist-mute`, still skip spool wake).
- **Runaway-sender visibility (`src/agent_bus/watch.py` & `monitor.py`):**
  - Query `audit_events` for `event_type = 'message.blocked'` in last 300s grouped by `(actor_session, target)` with `count >= 3`; include as `blocked_senders` in `build_status` (and print under `## Warnings` in `format_status_text`).

### 4. CLI (`src/agent_bus/cli.py`)
- `agent-bus block add <pattern> [--reason TEXT] [--for <recipient>]`
- `agent-bus block remove <pattern> [--for <recipient>]`
- `agent-bus block list [--for <recipient>]`
- `agent-bus allowlist set <pattern...> [--mode reject|mute] [--for <recipient>]`
- `agent-bus allowlist add <pattern> [--for <recipient>]`
- `agent-bus allowlist remove <pattern> [--for <recipient>]`
- `agent-bus allowlist off [--for <recipient>]`
- `agent-bus allowlist list [--for <recipient>]`
- `agent-bus trust deny --from <S> [--block]` (opt-in `--block` adds a `block` rule in the same flow).

## Risks / Trade-offs
- **Audit trail on rolled-back tx:** Just like `PasscodeMismatch` (`trust.py:43-60`), `message.blocked` must be committed in its own `immediate_tx` outside the rejected send transaction so the repeat counter persists.
- **Role/alias matching on `block`:** Blocking `@alias` or `role:foo` checks the sender's current `sessions` row; if the sender is unregistered, exact `session_id` blocking still matches.
