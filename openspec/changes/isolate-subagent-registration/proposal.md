# Proposal

## Why

In AAI3 Wave 1 & Wave 2, 136 sessions registered on `agent-bus` for only ~8 actual team members (>90% peer-list noise) because `agy` and `pi` adapters unconditionally register every spawned subagent as a top-level `role=peer, listen=normal` session. This caused three live failures: `pi:01a25c46` misrouted its review report to a read-only `agy` subagent (`agy:ef81b2ba`), `bus-hook.py`'s `Stop` hook trapped `agy` subagent workers open instead of letting them terminate, and an ephemeral `pi` subagent (`pi:01a25596`) triggered a `project:AAI3` broadcast that fanned out to dozens of subagents and produced 17 orphaned replies over 8 hours.

## What Changes

- **Subagent-aware adapter registration:**
  - `adapters/agy/hooks/bus-hook.py`: detect subagent conversations (from hook payload subagent/parent fields or `AGENT_BUS_SUBAGENT=1`) and register them with `--role subagent --listen off`; never trigger `Stop`-hook continuation or `agent-bus wait` re-arm prompts for `role=subagent` sessions.
  - `adapters/pi/index.ts`: detect non-interactive / subagent `pi` invocations (`!ctx.hasUI` or `AGENT_BUS_SUBAGENT=1` when `AGENT_BUS_LISTEN` is not explicitly set) and register them with `--role subagent --listen off` without starting a spool watcher.
- **Clean default `peers` discovery:** `list_peers` (`agent-bus peers`) hides `role == "subagent"` sessions by default so teammates only see routable peers; `agent-bus peers --all` still includes them.
- **Exclude subagents from `project:*` broadcast fanout:** `send_message` targeting `project:<slug>` skips sessions with `role == "subagent"` or `listen_mode == "off"`.

## Capabilities

### New Capabilities
- `subagent-isolation`: Isolate harness subagents from top-level peer discovery, project broadcasts, and `agy` Stop-hook waiter traps.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Adapters: `adapters/agy/hooks/bus-hook.py`, `adapters/pi/index.ts`.
- Core bus: `src/agent_bus/messaging.py` (`list_peers`, `send_message` project broadcast resolution), `src/agent_bus/cli.py` (`peers` help/filtering).
- Docs: `skills/agent-bus/SKILL.md`, `adapters/README.md`.
- No database schema migration required (`sessions.role` already stores arbitrary validated role strings).
