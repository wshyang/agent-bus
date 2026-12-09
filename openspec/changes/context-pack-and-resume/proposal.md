# Proposal

## Why

Antigravity native `/swarm` lets workers inherit prior context via conversation `fork`, automatically revives `stopped` workers after restarts when `@mention`ed, and wakes workers seamlessly without manual background wait loops. Today `agent-bus` forces every new Session to start cold from a 4 KB envelope, loses `@alias` bindings when a process exits, and leaves `agy` Sessions asleep on mid-turn `normal` mail unless `wait` is manually armed.

## What Changes

- Add firewall-bounded **Context Packs** (`agent-bus context create|show|list`) with zero-copy hardlinked read-only (`0400`) artifact bundles and `--fork <pack_id|@alias>` support on `send`, `post`, and `fanout`.
- Introduce resumable **Stopped Slots** (`status = 'stopped'`) when an `@alias` Session's OS process exits or runs `deregister` without `--purge`, preserving `@alias`, Worktree Workspace ownership, Swarm Ledger slices, and queued Mentions for `--resume-ttl` seconds (default `86400`), returning a structured `resume_brief` on re-registration.
- Upgrade `adapters/agy/hooks/bus-hook.py` `Stop` hook to drain unread `urgent` and `normal` mail when `!continuationActive` and `listen_mode != 'off'`, preventing `agy` Sessions from sleeping on mid-turn `@mentions`.

## Capabilities

### New Capabilities
- `context-forking-and-resume`: Portable firewall-bounded Context Packs (`--fork`), resumable Stopped Slots across process restarts, and AGY `Stop`-hook mid-turn mail continuation.

### Modified Capabilities
<!-- None: shared-board and worktree-isolation are sibling unarchived changes. -->

## Impact

- Affected Modules: new `src/agent_bus/context_packs.py`, `src/agent_bus/__init__.py`, `src/agent_bus/db.py`, `src/agent_bus/liveness.py`, `src/agent_bus/messaging.py`, `src/agent_bus/cli.py`, and `adapters/agy/hooks/bus-hook.py`.
- Storage & CLI: Adds `context_packs` table in SQLite `bus.db`, `/tmp/agent-bus-$UID/context-packs/` (`0700` dirs, `0400` files), `'stopped'` in `sessions.status` `CHECK` constraint (coordinated with `paused_quota` migration), `resume_ttl` / `stopped_at` columns, plus `context` CLI subcommands and `--fork` / `--purge` flags.
- Compatibility: Additive; existing nameless Sessions without `--alias` continue transitioning directly to `offline` on exit.
