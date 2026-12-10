# Tasks

## 1. Schema & Filter Engine
- [x] 1.1 Bump `SCHEMA_VERSION` 7 → 8 in `src/agent_bus/db.py`, adding `sessions.filter_mode TEXT NOT NULL DEFAULT 'open'` and `session_filters(recipient_session, rule_type, pattern, reason, created_at)` with guarded `_migrate_v7_to_v8`.
- [x] 1.2 Create `src/agent_bus/filters.py` implementing pattern validation (`<harness>:<sid>`, `@alias`, `role:<role>`), self-or-human authorization (`_require_filter_authority`), CRUD (`block_add/remove/list`, `allowlist_set/add/remove/off/list`), `evaluate_sender_filter` (precedence: `human:*` > `block` > PID-attested `allowlist`), and repeat-blocked-send audit query (`recent_blocked_senders`).

## 2. Bus & Spool Enforcement
- [x] 2.1 Integrate `evaluate_sender_filter` into `send_message()` in `src/agent_bus/messaging.py` for direct/`@alias` sends (`RECIPIENT_BLOCKED` + `REPEATED_BLOCKED_SEND` escalation + persistent `message.blocked` audit event; `RECIPIENT_ALLOWLISTED`; `allowlist-mute` downgrade to `priority="low"` + `muted_by_allowlist` flag).
- [x] 2.2 Filter blocked and non-allowlisted recipients silently on multi-recipient paths (`project:*` fanout and `board_mentions` in `src/agent_bus/messaging.py`, and `board`/`queue`/`project` wakes in `src/agent_bus/spool.py`).
- [x] 2.3 Surface repeat blocked senders (`>= 3` attempts in 300s) in `build_status` / `format_status_text` (`src/agent_bus/watch.py`).

## 3. CLI & Docs
- [x] 3.1 Add `block` (`add|remove|list`) and `allowlist` (`set|add|remove|off|list`) subcommands (supporting `--for <recipient>`, `--reason`, `--mode reject|mute`) and optional `--block` on `trust deny` in `src/agent_bus/cli.py`, printing stderr notice when `muted_by_allowlist` is true.
- [x] 3.2 Document `block` and `allowlist` modes in `skills/agent-bus/SKILL.md`, `README.md`, and `GLOSSARY.md`.

## 4. Tests & Verification
- [x] 4.1 Add comprehensive tests in `tests/test_sender_filters.py` covering: direct block (`RECIPIENT_BLOCKED`, zero DB row, zero spool wake, `urgent` still blocked), `human:*` bypass, repeat-attempt `REPEATED_BLOCKED_SEND` + `status` warning, allowlist `reject` vs `mute` modes, PID-attestation requirement against `--session` spoofing, `@alias` and `role:<role>` matching, `block` overriding `allow`, multi-recipient (`project:*`, `board`, `queue:*`) silent skip, `CALLER_UNVERIFIED` when peer tries to edit another session's rules, human `--for` override, and `trust deny --block`.
- [x] 4.2 Run full `pytest` / `unittest` suite including `tests/test_audit_hygiene.py`.
