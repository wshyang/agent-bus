# Design: fix-reply-and-direct-routing-guards

## Context
Observed in AAI3 Wave 1–2 (`bus.db` + transcripts):
- `reply_message` (`src/agent_bus/messaging.py:1293`) sets `target = to_target or str(parent["from_session"])` without checking whether `from_session == parent["from_session"]`.
- `reply_message` (`messaging.py:1296-1310`) only checks `requester_alive` for `task.result`/`decision.needed`/`blocker`, leaving `reply` to dead sessions (`pi:01a25596`, `claude:dc5c2a9e`) silently accepted.
- `default_priority_for_kind("notice")` (`src/agent_bus/firewall.py:46-51`) unconditionally returns `"low"`, even for direct 1:1 session sends.

## Decisions

### 1. Self-reply counterparty resolution in `reply_message`
- When `to_target is None` and `str(parent["from_session"]) == from_session`:
  - Candidate counterparty = `parent["resolved_to"]` or `parent["to_target"]`.
  - If candidate is a direct session or `@alias` and `candidate != from_session`, use `candidate` as `target`.
  - Otherwise raise `FirewallError("SELF_REPLY", ...)` unless `allow_self=True`.
- Also guard explicit `--to <self>` on `reply` unless `allow_self=True`.

### 2. Live-check direct recipients before inserting (`send_message` & `reply_message`)
- Inside `send_message` (after alias resolution to a concrete `session_id`):
  - Look up `sessions` row (`status`, `pid`, `pid_start`, `tombstoned_at`).
  - Existing `SESSION_TOMBSTONED` check stays first.
  - If row exists and (`status in ("offline", "stopped")` or `not is_pid_alive(pid, pid_start)`):
    - If `not allow_offline`: raise `FirewallError("RECIPIENT_OFFLINE", f"Recipient {target} is {status}; pass --allow-offline to queue anyway or target an online peer.")`.
- Inside `reply_message`:
  - Keep existing live-leader rerouting for `task.result`/`decision.needed`/`blocker`.
  - Pass `allow_offline` through to `send_message`, so `reply` to a dead session fails fast with `RECIPIENT_OFFLINE` instead of creating `orphaned`/`queued` mail.

### 3. Target-aware default priority for `notice`
- Add optional `target_type: str | None = None` parameter to `default_priority_for_kind(kind, target_type=None)` in `firewall.py` (backwards-compatible default `None` preserves `"low"`).
- When `kind == "notice"` and `target_type in ("session", "alias")`, return `"normal"`.
- Callers passing explicit `--priority low` still get `"low"`.

### 4. CLI flags
- Add `--allow-offline` to `send` and `reply` subparsers in `src/agent_bus/cli.py`.
- Add `--allow-self` to `reply` subparser in `src/agent_bus/cli.py`.

## Risks / Trade-offs
- **Backwards compatibility:** Existing tests or callers that send to an `offline` or `stopped` session expecting queued delivery must either use a live PID/session or pass `--allow-offline`. We will audit existing `tests/` for offline-send expectations during implementation and update only tests that explicitly test queued-for-resume semantics to pass `--allow-offline`.
