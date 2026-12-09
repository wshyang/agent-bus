# Proposal

## Why

In live AAI3 Wave 1 & Wave 2 team runs, two built-in v6 features saw **0% adoption**:
1. **`peer-trust` (`0` rows in `peer_trust` and `passcodes`):** Requiring every agent to generate, remember across compactions, and pass per-recipient `AGENT_BUS_PASSCODE` env vars plus an `@trust` passcode is too heavy for multi-session waves. As a result, the human owner had to manually type `"trust peer"` / `"trust this peer"` 10+ times across `agy`, `claude`, and `pi`.
2. **`compact-on-result` (`0` compactions across all 5 `pi` deputies):** Compaction only fires when the orchestrator remembers `--compact` on every `task.assign`. Without it, long-lived `pi` deputies bloated up to `104.1 MB` (`pi:01a25537`) and required repeated human `"retry and resume"` rescues.

## What Changes

- **Human-granted project trust (`agent-bus trust project <slug>`):**
  - Add a human-only CLI command `agent-bus trust project <slug>` (and `--revoke` / `list`) that records a project-wide trust grant in `bus.db`. Agent sessions (`agy:*`, `claude:*`, `pi:*`, `opencode:*`) are rejected with `FirewallError("HUMAN_ONLY")` (exit 2) so no agent can self-grant project trust.
  - Within a trusted project, any direct or queue message from a PID-attested (`sender_verified=1`), non-subagent sender in the same project is delivered with nonced `[agent-bus trusted-message ... trust=project]` framing without requiring per-recipient passcodes. Explicit per-peer `deny` rows in `peer_trust` still override project trust.
- **Session-level auto-compact on `task.result`:**
  - Add `sessions.auto_compact` (enabled via `register --auto-compact`, `listen --auto-compact`, or `AGENT_BUS_AUTO_COMPACT=1` / `/bus-compact` in `adapters/pi/index.ts`).
  - When a compact-capable session (`pi`, `opencode`, `claude-headless`) with `auto_compact=1` sends a `task.result`, the bus emits the `post_action: "compact"` spool wake even when the parent `task.assign` omitted `--compact`.

## Capabilities

### New Capabilities
- `project-trust-and-auto-compact`: Human-only project-scoped trust grants (PID-attested, zero LLM-memory passcodes) and session-level default compaction after `task.result`.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Storage: `src/agent_bus/db.py` (`SCHEMA_VERSION` 6 → 7: new `project_trust` table and `sessions.auto_compact` column).
- Core bus: `src/agent_bus/trust.py`, `src/agent_bus/messaging.py` (`register_session`, `set_listen_mode`, `reply_message`, delivery trust annotation), `src/agent_bus/firewall.py`, `src/agent_bus/cli.py`.
- Adapters & docs: `adapters/pi/index.ts` (`AGENT_BUS_AUTO_COMPACT`, `/bus-compact`), `skills/agent-bus/SKILL.md` (including recommended role/alias team bootstrap recipe).
