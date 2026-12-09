# Spec Delta

## Purpose

Enables atomic sharded batch Fanout dispatch pairing one shared brief with multiple task slices and provides scoped task cancellation for queued or in-flight work.

## ADDED Requirements

### Requirement: Atomic Sharded Fanout with Public Brief
`agent-bus fanout` SHALL atomically stage the shared brief artifact (when `--brief` or `--brief-file` is supplied), publish one summary Board Post on `board:<project>`, and enqueue K `task.assign` slice messages (`--slice` repeatable or `--count K`) sharing a `fanout_id` and `thread_id`. Optional `--epoch`, `--require-model`, `--fork`, `--verifier`, and `--idempotency-key` SHALL apply atomically to the whole batch.

#### Scenario: Fanout stages brief, posts board summary, and enqueues slices atomically
- **WHEN** a caller runs `agent-bus fanout --to queue:any/worker --subject "Unit tests" --brief-file brief.md --slice "src/date.py" --slice "src/currency.py"`
- **THEN** one staged brief artifact, one public Board Post summarizing both slices, and two `queued` `task.assign` slices (`slice_index = 1, 2`) are committed together with one `fanout_id`

#### Scenario: Stale Epoch aborts entire Fanout batch
- **WHEN** a deposed Project Master invokes `agent-bus fanout` with an outdated `--epoch`
- **THEN** the command fails with `STALE_EPOCH` (exit code `6`) and commits zero slice messages, zero Board Posts, and zero idempotency records

#### Scenario: Idempotent Fanout retry replays batch without duplicating slices
- **WHEN** `agent-bus fanout --idempotency-key batch-1 ...` is retried with identical parameters
- **THEN** the original `fanout_id`, `board_post_id`, and `slice_message_ids` are returned without inserting duplicate slices

### Requirement: Scoped Task and Fanout Cancellation
`agent-bus cancel <msg_id_or_fanout_id> --reason <text>` SHALL permit cancellation **only** by the target's original `from_session` issuer, the current live Project Master (fenced by `--epoch` if provided), or `human:<user>`. Cancelling SHALL mark `queued` tasks `cancelled` (unclaimable) and send an `urgent` `task.cancel` interrupt to the assignee of any `claimed` or `delivered` task.

#### Scenario: Reject unauthorized cancellation from peer Session
- **WHEN** Session A dispatches a Fanout batch and unrelated peer Session B runs `agent-bus cancel <fanout_id> --reason "stop"`
- **THEN** no tasks are cancelled and the command fails with `PermissionError` (exit code `1`)

#### Scenario: Cancel queued and in-flight slices with urgent interrupt
- **WHEN** Session A cancels a Fanout batch where slice 1 is `queued` and slice 2 is `claimed` by Session C
- **THEN** slice 1 becomes `cancelled` (skipped by subsequent `claim` calls), slice 2 becomes `cancelled`, and an `urgent` `task.cancel` message is delivered to Session C's spool

#### Scenario: Reject task completion reply against cancelled task
- **WHEN** a Session attempts `agent-bus reply <cancelled_msg_id> --kind task.result --body "done"`
- **THEN** the command rejects completion of the cancelled task or marks the reply rejected with a clear `TASK_CANCELLED` error

#### Scenario: Backup Project Master cancels prior master's Fanout after failover
- **WHEN** Master A dispatches a Fanout batch at `epoch = 1`, crashes, and Master B takes over at `epoch = 2`
- **THEN** Master B succeeds with `cancel <fanout_id> --epoch 2`, while a revived Master A passing `--epoch 1` is fenced with `STALE_EPOCH` (exit code `6`)
