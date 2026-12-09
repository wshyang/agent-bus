# Design

## Context

See `proposal.md` for motivation. Existing Harness adapters (`pi`, `claude`, `agy`, `opencode`) all detect wakes by watching their per-session NDJSON spool and calling `agent-bus --session <id> --json inbox --unread-only`.

## Goals / Non-Goals

**Goals:**
- Store each Board Post once in `messages` (`visibility='board'`) while routing selective `@mention` wakeups through a `board_mentions` join table.
- Hide the `messages` + `board_mentions` union behind the existing `fetch_inbox`, `ack_messages`, `wait_for_messages`, and `reply_message` Interfaces so every Harness Adapter gets selective board wakeups with **zero adapter edits**.
- Provide atomic idempotency enforcement (`idempotency_keys`) and safe `human:<username>` identity fallback for CLI users.

**Non-Goals:**
- Unbounded board feeds without firewall byte caps or untrusted-message framing.
- Automatically waking unmentioned peers on normal Board Posts.

## Decisions

1. **Canonical Row + `board_mentions` Join Table vs. N-Copy Fan-Out**
   - *Choice*: Insert 1 row into `messages` (`visibility = 'board'`, `to_target = 'board:<project>'`, `resolved_to = NULL`, `mentions_json = '[...]'`) plus 1 row per unique resolved recipient in `board_mentions(message_id, session_id, state, delivered_at, acked_at)`.
   - *Alternative*: Reusing `project:<slug>`'s N-copy insertion in `messages`. Rejected because N copies duplicate board history, fail to show posts to late-joining Sessions, and clutter `board` queries.
   - *Seam Leverage*: `fetch_inbox` queries both direct `messages WHERE resolved_to = ?` and `messages JOIN board_mentions ON ... WHERE bm.session_id = ?`, marking `board_mentions.state = 'delivered'` and returning unified envelopes with `visibility = 'board'`. `ack_messages` updates both tables inside one `BEGIN IMMEDIATE` transaction.

2. **Code-Safe Mention Extractor (`firewall.extract_mentions`)**
   - *Choice*: Strip fenced code blocks (```` ```...``` ```` and `~~~...~~~`) and inline backticks (`` `...` ``) before matching `(?:^|(?<=[\s(\[{,;:]))@([a-z0-9][a-z0-9._-]{0,47}|[a-z0-9][a-z0-9_-]{0,31}:[A-Za-z0-9._:@/-]{1,128})(?=$|[\s)\]},;:.!?])`. Lookbehind on whitespace/punctuation avoids matching email addresses like `user@example.com`.
   - *Alternative*: Naive `@\S+` regex over raw text. Rejected because Python decorators (`@dataclass`), JSDoc tags, and email addresses in code blocks would trigger false `UNKNOWN_ALIAS` errors or unintended wakes.

3. **Explicit `human:<username>` Fallback Scope**
   - *Choice*: Add `detect_identity(..., allow_human_fallback=False)` in `identity.py`, enabled *only* for human-friendly commands (`post`, `board`, `reply`, `thread`, `escalations`, `status`, `leader transfer`, `fanout`, `cancel`, `swarm`, `tasks`, `monitor`). `register`, `heartbeat`, `claim`, `wait`, and `inbox` keep strict Harness identity requirement (`allow_human_fallback=False`) so misconfigured agent hooks fail loudly instead of silently registering as `human:`.
   - *Alternative*: Always falling back to `human:` on every subcommand. Rejected because a broken Harness env hook would silently impersonate a human or collide across agents.

4. **Atomic Idempotency Keys (`idempotency_keys` Table)**
   - *Choice*: Table `idempotency_keys(project TEXT NOT NULL, idem_key TEXT NOT NULL, request_hash TEXT NOT NULL, response_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (project, idem_key))` checked and inserted inside the same `BEGIN IMMEDIATE` transaction as `send_message` / `post_board_message`. Hash covers `(kind, to_target, subject, body, artifacts, mentions, required_model)`.
   - *Alternative*: In-memory cache or post-hoc deduplication. Rejected because CLI invocations are separate OS processes.

5. **Project Master Failover Adoption of Unacked `board_mentions`**
   - *Choice*: Extend `claim_leader` takeover in `src/agent_bus/leader.py` to query `board_mentions JOIN messages` where `session_id = old_holder` and `bm.state IN ('queued','delivered')` and `m.kind IN ADOPTABLE_KINDS`, migrating `session_id -> new_holder` (avoiding PK collision with `INSERT OR IGNORE` / upsert if `new_holder` was already mentioned), resetting `state='queued'`, and emitting spool wakes.
   - *Alternative*: Leaving `board_mentions` stuck on dead master. Rejected because Coordinator `@mentions` on the public board would vanish on failover.

## Risks / Trade-offs

- **Risk**: `board_mentions` rows accumulate alongside long-lived sessions. → **Mitigation**: `board_mentions` has `PRIMARY KEY (message_id, session_id)` and `ON DELETE CASCADE` (or indexed lookup on `(session_id, state)`), keeping inbox queries `O(unread)` via `idx_board_mentions_session_state`.
- **Risk**: A human post uses `human:<user>`, which might be confused with owner authority if untrusted framing were omitted. → **Mitigation**: All `human:<user>` posts pass through the exact same `validate_envelope` and `format_untrusted_message` firewall as Harness posts.
