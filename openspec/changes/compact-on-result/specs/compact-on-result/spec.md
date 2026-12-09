# Spec Delta

## Purpose

Lets a master ask a worker Session to compact its context after it returns a `task.result`, and provides a headless Claude Code worker that can honour that request.

## ADDED Requirements

### Requirement: Compact Request Validation
`send --compact` and `fanout --compact` SHALL only be accepted on `task.assign` whose target Harness is in `{pi, opencode, claude-headless}` or is `queue:any/<role>`. Any other target SHALL fail with `FirewallError` `COMPACT_UNSUPPORTED` (exit 2) and store nothing; another kind SHALL fail with `INVALID_COMPACT`.

#### Scenario: Unsupported harness rejected
- **WHEN** `send --to agy:w1 --kind task.assign --compact` runs
- **THEN** it exits 2 with `COMPACT_UNSUPPORTED` and no message exists

#### Scenario: Supported harness accepted
- **WHEN** `send --to pi:w1 --kind task.assign --compact` runs
- **THEN** the stored message has `compact_after = 1`

#### Scenario: Fanout with one unsupported slice
- **WHEN** `fanout --compact` lists an agy target among pi targets
- **THEN** it fails with `COMPACT_UNSUPPORTED` and no slice is stored

#### Scenario: Any-harness queue filters claimers
- **WHEN** a compact task is queued to `queue:any/worker`
- **THEN** an agy worker's `claim` returns nothing and a pi worker's `claim` takes it

### Requirement: Post-Result Compact Signal
When the assigned worker replies `task.result` to a task with `compact_after = 1`, the bus SHALL append one `post_action: compact` record to that worker's spool after commit. Replies by any other Session SHALL NOT.

#### Scenario: Worker result emits compact record
- **WHEN** `pi:w1` replies `task.result` to its compact task
- **THEN** `pi:w1`'s spool contains a record with `post_action = "compact"` and `parent_id` = the task id

### Requirement: Headless Claude Worker
`agent-bus headless claude` SHALL register `claude-headless:<uuid>`, run each `task.assign` through `claude -p` on the same session id, reply `task.result` with the output (or `blocker` on failure), and run `/compact` on that session after replying when the task asked for it. The child SHALL run with `AGENT_BUS_BRIDGE=1` and the prompt SHALL be passed on stdin.

#### Scenario: Task then compact
- **WHEN** the worker receives a compact `task.assign`
- **THEN** it replies `task.result` with the child's `result`, then invokes `claude -p --resume <uuid>` with `/compact`
