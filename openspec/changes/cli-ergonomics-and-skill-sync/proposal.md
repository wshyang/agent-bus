# Proposal

## Why

Three operational ergonomics gaps repeatedly caused wasted turns and silent drift in AAI3 Wave 1 & Wave 2:
1. **Stale installed skill drift:** `~/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md` stayed pinned at Dec 7 while the repo updated on Dec 9, leaving `agy:10ca8cc1` completely unaware of `peer-trust`, `--compact`, `wave`, and `headless claude`.
2. **CLI argument friction:** Agents across `agy` and `pi` repeatedly hit `argparse` usage errors by placing `--json` after the subcommand (`agent-bus peers --json`) or omitting `--name` on `stage-artifact --from-file <path>`.
3. **Unacked informational backlog:** 45 of 129 Wave 1–2 messages remained stuck in `state=delivered` (37 in `pi`, 7 in `claude`), mostly `reply` and `notice` messages that require no further response, polluting `inbox` and `monitor` (`UNACKED_DELIVERY`).

## What Changes

- **Flexible global flags in CLI:** Accept `--json`, `--session`, `--harness`, and `--bus-dir` both before and after the subcommand in `src/agent_bus/cli.py`.
- **Default `stage-artifact --name`:** When `--from-file <path>` is provided without `--name`, derive `name` from the file's basename.
- **Installed skill drift warning in `agent-bus status`:** Compare the runtime `skills/agent-bus/SKILL.md` digest against installed harness skill copies (read-only) and emit a `SKILL_DRIFT` warning (and `skill_drift` field in `--json`) when any installed copy differs.
- **Informational auto-ack on `inbox`:** Add `--auto-ack-info` to `agent-bus inbox` (enabled by default in `agy`, `claude`, and `pi` adapter inbox drains) so `reply` and `notice` messages transition to `acked` upon delivery while actionable kinds (`task.assign`, `query`, `blocker`, `decision.needed`) remain unacked until explicitly acked or replied to.

## Capabilities

### New Capabilities
- `cli-ergonomics-and-skill-sync`: Flexible global CLI flag positioning, sensible `stage-artifact` defaults, installed-skill drift warnings in `status`, and informational auto-ack on inbox drain.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Core bus: `src/agent_bus/cli.py`, `src/agent_bus/messaging.py` (`read_inbox`).
- Adapters: `adapters/agy/hooks/bus-hook.py`, `adapters/claude/bin/bus_monitor.py`, `adapters/claude/hooks/session-hook.py`, `adapters/pi/index.ts`.
- No database schema migration required; strictly local read-only file reads for skill digest checks.
