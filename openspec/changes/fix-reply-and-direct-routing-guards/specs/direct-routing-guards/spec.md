# Spec Delta

## Purpose

Prevent silent message loss and self-routing loops on direct `send` and `reply` calls.

## ADDED Requirements

### Requirement: Self-Reply Prevention and Follow-Up Resolution
When a Session calls `reply` without `--to` on a direct message that it originally sent (`parent["from_session"] == from_session`), the bus SHALL route the follow-up to the original counterparty (`parent["resolved_to"]` or `parent["to_target"]`) when that target is a direct session or `@alias` different from `from_session`. If the resolved target still equals `from_session`, `reply` SHALL fail with `FirewallError("SELF_REPLY")` (exit 2) unless `--allow-self` is passed.

#### Scenario: Orchestrator follows up on its own task.assign
- **WHEN** `agy:orch` calls `agent-bus reply <msg_id> --body "status?"` where `<msg_id>` was sent by `agy:orch` to `pi:dep1`
- **THEN** the reply is routed to `pi:dep1` on the same `thread_id` and not to `agy:orch`

#### Scenario: Reply to a self-addressed message fails closed
- **WHEN** `pi:dep1` calls `agent-bus reply <msg_id> --body "note"` where both `from_session` and `to_target` are `pi:dep1` and `--allow-self` is not set
- **THEN** the command fails with `SELF_REPLY` (exit 2) and no message is stored

### Requirement: Fail-Fast Offline Direct Recipient Guard
A direct `send` or `reply` targeting a Session whose status is `offline` or `stopped`, or whose registered PID is no longer alive, SHALL fail with `FirewallError("RECIPIENT_OFFLINE")` (exit 2) unless `--allow-offline` is passed. For `reply` with `kind` in `("task.result", "decision.needed", "blocker")`, existing live-leader failover SHALL run first and only fail with `RECIPIENT_OFFLINE` if no alive project leader exists.

#### Scenario: Reply to exited reviewer session fails fast
- **WHEN** `agy:orch` calls `agent-bus reply <msg_id> --body "Round 2"` and the original sender `claude:rev1` is `offline`
- **THEN** the command fails with `RECIPIENT_OFFLINE` (exit 2), explains that `claude:rev1` is offline, and stores no message

#### Scenario: Explicit opt-in queues for stopped resumable slot
- **WHEN** `agy:orch` calls `agent-bus send --to @deputy-1 --allow-offline --kind query --subject "Next" --body "..."` while `@deputy-1` is `stopped`
- **THEN** the message is accepted and queued for resume delivery

### Requirement: Direct Notice Default Priority
When `kind == "notice"` and `--priority` is omitted, direct targets (`<harness>:<sid>` or `@alias`) SHALL default to `priority="normal"`. Broadcast targets (`board` or `project:<slug>`) SHALL continue to default to `priority="low"` unless `--priority` or board `@mentions` override it.

#### Scenario: Direct notice wakes listening peer
- **WHEN** `agy:orch` runs `agent-bus send --to pi:dep1 --kind notice --subject "Postgres restored" --body "localhost:5433 is back"` without `--priority`
- **THEN** the message is stored with `priority="normal"` and a spool wake record is emitted for `pi:dep1`

#### Scenario: Project broadcast notice remains low priority
- **WHEN** `agy:orch` runs `agent-bus send --to project:AAI3 --kind notice --subject "FYI" --body "..."` without `--priority`
- **THEN** the message is stored with `priority="low"` and does not auto-wake peers
