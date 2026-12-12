# Spec Delta

## Purpose

Proactive, zero-polling delivery to idle agy sessions via a kernel-event spool watcher, and a listening-by-default registration.

## ADDED Requirements

### Requirement: Single Kernel-Event Spool Waiter
`agent-bus wait` SHALL watch the session's spool directory with kqueue (no polling), hold a per-session flock lockfile so at most one waiter runs per session, and expose `waiter_active` in `whoami`. A second concurrent `wait` for the same session SHALL refuse with an already-active notice and store nothing.

#### Scenario: Urgent mail wakes the waiter immediately
- **WHEN** an `urgent` message is spooled for a session with an active waiter
- **THEN** the waiter exits promptly with the message digest and exactly one waiter lock was held

#### Scenario: Second waiter refused
- **WHEN** `agent-bus wait` runs for a session that already has an active waiter
- **THEN** it prints `(agent-bus waiter already active for this session)` and does not deliver

### Requirement: Post-Commit Spool Visibility
Spool records SHALL be appended only after the enclosing database transaction commits, via the post-commit hook registry. A rolled-back transaction SHALL NOT produce a spool record or wake.

#### Scenario: Rolled-back send does not wake
- **WHEN** a send transaction rolls back
- **THEN** no spool file appears for the recipient and no waiter wakes

### Requirement: Coalesced Normal Delivery and Subagent Exemption
`normal`-priority mail SHALL coalesce over `--coalesce-ms` into one wake digest, while `urgent` mail wakes immediately. The agy Stop hook SHALL re-arm `wait` only for listening non-subagent sessions and SHALL return immediately for subagent sessions.

#### Scenario: Burst of normal mail arrives once
- **WHEN** three `normal` messages spool within the coalesce window
- **THEN** the waiter wakes once with all three in the digest

#### Scenario: Subagent never trapped
- **WHEN** the agy Stop hook fires for a subagent session
- **THEN** it returns `{}` and does not start a waiter

### Requirement: Listening Registration Default
`register` SHALL default `--listen` to `normal` so a newly started harness receives mail without an explicit `listen` step; `listen off` SHALL stop any active waiter cleanly.

#### Scenario: Fresh registration listens
- **WHEN** a session registers without `--listen`
- **THEN** its listen mode is `normal`
