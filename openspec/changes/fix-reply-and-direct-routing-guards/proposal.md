# Proposal

## Why

In live AAI3 Wave 1 & Wave 2 multi-harness runs, three direct-routing footguns repeatedly wasted turns and dropped messages: `agent-bus reply` on a message you authored silently routes back to yourself (3 occurrences across `agy` and `pi`), direct `send`/`reply` to an `offline` or dead session silently queues messages forever (causing an 8-hour, 17-message orphan cascade after `pi:01a25596` exited and dropping `agy:10ca8cc1`'s Round 2 reply to exited `claude:dc5c2a9e`), and direct `notice` messages default to `priority=low` (pull-only), silently blackholing urgent operational alerts like `"Local Postgres localhost:5433 restored"`.

## What Changes

- **Self-reply guard:** When `reply_message` is called by `parent["from_session"]` without `--to`, resolve the target to `parent["resolved_to"]` or `parent["to_target"]` (when it is a direct session/alias); fail with `FirewallError("SELF_REPLY")` (exit 2) if the resolved target still equals `from_session` (unless `--allow-self` is explicitly passed).
- **Offline/dead direct-target guard:** Direct `send` and `reply` to a registered Session whose live status (after PID liveness check) is `offline` or `stopped` fails fast with `FirewallError("RECIPIENT_OFFLINE")` (exit 2) unless `--allow-offline` is explicitly passed. `task.result` / `decision.needed` / `blocker` retain existing live-leader failover before failing.
- **Direct `notice` default priority:** When `kind == "notice"` and `priority` is omitted, direct targets (session id or `@alias`) default to `priority="normal"` so they wake listening peers; `board` and `project:*` notices keep `priority="low"`.

## Capabilities

### New Capabilities
- `direct-routing-guards`: Prevent self-replies, fail fast on offline/dead direct recipients unless opted in, and deliver direct `notice` messages at `normal` priority by default.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Modules: `src/agent_bus/messaging.py` (`reply_message`, `send_message`), `src/agent_bus/firewall.py` (`default_priority_for_kind` / target-aware default), `src/agent_bus/cli.py` (`--allow-offline`, `--allow-self` on `send`/`reply`), `skills/agent-bus/SKILL.md`.
- Exit codes: reuses existing exit code `2` (`FirewallError`) with codes `SELF_REPLY` and `RECIPIENT_OFFLINE`.
- No database schema migration required.
