# Spec Delta

## Purpose

Make pi child spend visible: parent-linked child registration plus a durable,
idempotent usage-report ledger, so spawned children stop being indistinguishable
from zero-cost sessions.

## ADDED Requirements

### Requirement: Parent-Linked Child Registration
`register_session` SHALL accept an optional `parent_session_id`, exposed as
`register --parent <session-id>`. The pi adapter SHALL pass
`AGENT_BUS_PARENT_SESSION` (with `AGENT_BUS_SPAWN_ID`) through on register when
set; when unset, registration SHALL be byte-identical to current behaviour.

#### Scenario: Child registers under its parent
- **WHEN** a pi subagent registers with `AGENT_BUS_PARENT_SESSION` set to its spawner
- **THEN** `sessions.parent_session_id` records the parent, and the row remains `role=subagent, listen=off`

#### Scenario: No parent env, no change
- **WHEN** a session registers without `--parent` / `AGENT_BUS_PARENT_SESSION`
- **THEN** `parent_session_id` is NULL and all existing registration behaviour is unchanged

### Requirement: Idempotent Usage Reports
`agent-bus usage report` SHALL store one `usage_events` row per `spawn_id`
within a project. Re-reporting the same `spawn_id` SHALL return the existing row
and SHALL NOT double-count. Counts (`input`, `output`, `cache_read`,
`cache_write`, `turns`, `context_tokens`) SHALL be non-negative integers;
negative or non-integer values SHALL be rejected.

#### Scenario: Duplicate report does not double-count
- **WHEN** the same spawn is reported twice (self-report then parent-spawn report, or a retry)
- **THEN** `usage summary` counts it once and the second call returns the first row

#### Scenario: Negative counts rejected
- **WHEN** a report carries a negative token count
- **THEN** the CLI exits non-zero and no row is written

### Requirement: Reporter Authorisation
A usage report SHALL be accepted only from the named child session's owner
process or its direct adapter child (the owner-tree rule behind
`SESSION_IN_USE`), or from the recorded `parent_session_id` for a parent-spawn
report (`source=parent`). Reports from unrelated sessions or descendant shells
under someone else's parent SHALL be rejected. The `source` column SHALL record
`self` or `parent` accordingly.

#### Scenario: Unrelated session cannot fabricate spend
- **WHEN** session X reports usage for a child whose parent is session Y, and X is neither the child owner/direct adapter child nor Y
- **THEN** the report is rejected and no row is written

#### Scenario: Parent reports for spawning child
- **WHEN** a parent session reports usage for its spawned child after the child closes
- **THEN** the row is stored with `source=parent` under that parent

### Requirement: Usage Summary With Unknown Spawns Visible
`agent-bus usage summary [--session|--parent|--project]` (JSON with `--json`)
SHALL report per spawn/parent/project rollups of both metrics — `events`
(input+cacheRead+cacheWrite+output) and `fresh_output` (input+output) — plus
`cost_usd`, `turns`, and report count. It SHALL also report `unknown_spawns`:
child sessions with `parent_session_id` set but no usage event, so unlogged
children never read as zero spend.

#### Scenario: Unlogged child is visible, not zero
- **WHEN** a child registered under a parent never reports usage
- **THEN** `usage summary --parent <id>` lists it in `unknown_spawns` with its spend absent, not zero-filled

### Requirement: Additive v13 Migration
Schema v13 SHALL add `sessions.parent_session_id` and `usage_events` via the
guarded migration pattern: in-place, additive only, no FKs on parent/child.
v13 is reserved by this change; #02's `--max-turns` column lands as v14+.

#### Scenario: Pre-v13 database upgrades in place
- **WHEN** a v12 bus database is opened by a v13 build
- **THEN** existing rows are preserved, the new column/table exist, and `usage summary` works
