# Spec Delta

## Purpose

Provide low-ceremony, human-authorized project trust for local multi-harness teams and session-level automatic compaction after `task.result`.

## ADDED Requirements

### Requirement: Human-Only Project Trust Grants
`agent-bus trust project <slug>` SHALL record a project-scoped trust grant in `project_trust` only when invoked by a `human:<user>` identity (no agent session id resolved). Any invocation from an agent session SHALL fail with `FirewallError("HUMAN_ONLY")` (exit 2). `agent-bus trust project <slug> --revoke` SHALL remove the grant.

#### Scenario: Human grants project trust for AAI3
- **WHEN** the user runs `agent-bus trust project AAI3` in their terminal (identity `human:<user>`)
- **THEN** `project_trust` stores an active row for `AAI3` and exits 0

#### Scenario: Agent session cannot grant project trust
- **WHEN** `agy:orch` or `pi:dep1` runs `agent-bus trust project AAI3`
- **THEN** the command fails with `HUMAN_ONLY` (exit 2) and writes nothing

### Requirement: Project-Trusted Delivery Framing
When a project has an active `project_trust` row, a message within that project whose sender is PID-attested (`sender_verified == 1`) and not `role == "subagent"` SHALL be delivered with nonced `[agent-bus trusted-message ... trust=project nonce=N]` framing, unless the recipient has an explicit `deny` row for that sender in `peer_trust` (in which case it remains untrusted `trust=declined`). Unattested senders (`sender_verified == 0`) SHALL remain untrusted.

#### Scenario: Attested peer in trusted project delivers without passcode
- **WHEN** `AAI3` has an active `project_trust` grant and PID-attested `agy:orch` sends a `task.assign` to `pi:dep1` without `AGENT_BUS_PASSCODE`
- **THEN** `pi:dep1` receives it wrapped in `[agent-bus trusted-message ... trust=project nonce=...]` with no user trust prompt required

#### Scenario: Explicit per-peer deny overrides project trust
- **WHEN** `AAI3` has an active `project_trust` grant and `pi:dep1` has denied `pi:rogue` in `peer_trust`
- **THEN** messages from `pi:rogue` to `pi:dep1` remain untrusted (`trust=declined`)

### Requirement: Session-Level Auto-Compact on Task Result
A compact-capable Session (`pi`, `opencode`, `claude-headless`) registered or updated with `--auto-compact` (`sessions.auto_compact = 1`) SHALL trigger a `post_action: "compact"` spool wake after it sends `task.result`, even when the parent `task.assign` did not specify `--compact`. Setting `--auto-compact` on an unsupported harness (`agy`, interactive `claude`) SHALL fail with `FirewallError("COMPACT_UNSUPPORTED")` (exit 2).

#### Scenario: Pi deputy with auto-compact compacts after task.result
- **WHEN** `pi:dep1` is registered with `--auto-compact` and replies `task.result` to a `task.assign` that did not pass `--compact`
- **THEN** the bus writes a `post_action: "compact"` wake record to `pi:dep1`'s spool so `pi` compacts once idle

#### Scenario: Unsupported harness rejects --auto-compact
- **WHEN** `agy:orch` runs `agent-bus register --auto-compact`
- **THEN** the command fails with `COMPACT_UNSUPPORTED` (exit 2)
