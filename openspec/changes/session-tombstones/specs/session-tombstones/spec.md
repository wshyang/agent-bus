# Spec Delta

## Purpose

Retire bus Sessions whose harness session no longer exists.

## ADDED Requirements

### Requirement: Tombstone Detection on Peers
When `peers` runs, every `offline` or `stopped` Session whose harness store is readable and lacks its native session id SHALL be tombstoned. Sessions that are online, already tombstoned, of an unknown harness, or whose store is unreadable SHALL NOT change.

#### Scenario: Offline session with deleted transcript
- **WHEN** `claude:abc` is offline and no `projects/*/abc.jsonl` exists under the Claude store
- **THEN** `peers` sets its `tombstoned_at`, frees its alias, orphans its queued direct mail and records `session.tombstoned`

#### Scenario: Live session never tombstoned
- **WHEN** `claude:abc` is online and its transcript is missing
- **THEN** `peers` leaves it unchanged

#### Scenario: Unreadable store
- **WHEN** the Claude store root does not exist
- **THEN** no claude Session is tombstoned

### Requirement: Tombstoned Targets
A direct send, fanout or handoff to a tombstoned Session SHALL fail with `SESSION_TOMBSTONED` (exit 2). Re-registering the same session id SHALL clear `tombstoned_at`.

#### Scenario: Send to tombstoned session
- **WHEN** a Session sends to a tombstoned `pi:xyz`
- **THEN** it fails with `SESSION_TOMBSTONED` and nothing is stored
