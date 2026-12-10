# Proposal

## Why

Today, `agent-bus` has no per-sender wake gating: even `agent-bus trust deny --from <S>` only tags the delivered envelope `trust=declined` while still inserting the message and writing a spool wake record. A misbehaving or looping agent can repeatedly wake another session and burn unnecessary LLM tokens, and focused/expensive sessions (e.g., Opus reviewers or deep workers) have no way to restrict wakeups to an approved allow-list of peers.

## What Changes

- **Per-session Block Mode (`agent-bus block`):**
  - Allow a session (PID-attested self) or `human:<user>` (`--for <recipient>`) to block specific senders (`<harness>:<sid>`, `@alias`, or `role:<role>`) with an optional `--reason`.
  - Direct `send`/`reply` from a blocked sender fails fast at `send_message()` with `FirewallError("RECIPIENT_BLOCKED", "Blocked by <recipient> (...). Stop sending messages to this session; do not retry.")` (exit 2) — zero DB message row, zero spool write, zero recipient tokens burned, and immediate synchronous stop feedback to the sender.
  - Record `message.blocked` in `audit_events`; after `>= 3` blocked attempts from the same sender to the same recipient within 5 minutes, escalate the error message (`REPEATED_BLOCKED_SEND`) and surface a runaway-sender warning in `agent-bus status` / `monitor`.
- **Per-session Allow-list Mode (`agent-bus allowlist`):**
  - Allow a session (self) or `human:<user>` (`--for <recipient>`) to enable allow-list mode (`open` | `allowlist` | `allowlist-mute`) with explicit allow patterns (`<harness>:<sid>`, `@alias`, `role:<role>`).
  - Matching an allow-list rule requires PID attestation (`sender_verified == 1`) so an unattested/spoofed caller cannot bypass it.
  - Direct `send`/`reply` from a non-allowlisted sender fails with `FirewallError("RECIPIENT_ALLOWLISTED")` (exit 2) in default `reject` mode, or stores as `priority=low` (pull-only, zero spool wake, stderr notice to sender) in `mute` mode (`--mode mute`).
- **Multi-recipient filtering & precedence:**
  - `human:*` is never blocked or rejected by allow-lists.
  - Explicit `block` always overrides `allow` (including for `urgent` messages).
  - Multi-recipient sends (`board` `@mention`, `queue:*`, `project:*`) silently skip blocked or non-allowlisted recipients in fanout and `emit_spool_notifications()` without failing the overall send.
- **`trust deny --block` synergy:** Add optional `--block` flag to `agent-bus trust deny --from <S>` so declining a peer can simultaneously block future wakeups.

## Capabilities

### New Capabilities
- `sender-block-and-allowlist`: Per-session sender blocklists (with synchronous stop feedback + repeat-attempt circuit breaker) and PID-attested allow-list wake gating, enforced centrally in `agent-bus` with zero adapter changes.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Storage: `src/agent_bus/db.py` (`SCHEMA_VERSION` 7 → 8: `sessions.filter_mode` column + `session_filters` table).
- Core bus: new `src/agent_bus/filters.py` (or helper section in `trust.py`), `src/agent_bus/messaging.py`, `src/agent_bus/spool.py`, `src/agent_bus/watch.py`, `src/agent_bus/monitor.py`, `src/agent_bus/cli.py`.
- Zero harness adapter edits required (all 4 harnesses wake exclusively via `spool.py` / `inbox`).
- Docs: `skills/agent-bus/SKILL.md`, `README.md`, `GLOSSARY.md`.
