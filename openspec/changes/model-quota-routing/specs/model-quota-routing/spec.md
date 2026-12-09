# Spec Delta

## Purpose

Adds Session model capability metadata, a graceful Quota Pause lifecycle for rate-limited Harnesses, and model/quota-aware Role Queue task routing across heterogeneous Sessions.

## ADDED Requirements

### Requirement: Session Model Metadata Registration and Updates
`agent-bus register` and `agent-bus listen` SHALL accept an optional `--model <slug>` (ASCII slug up to 128 characters), persist it on the Session record, and expose it in `whoami`, `peers`, and `status` outputs. Harness adapters SHALL pass `AGENT_BUS_MODEL` on startup when set.

#### Scenario: Register Session with model metadata
- **WHEN** a Session registers with `--model claude-sonnet-4-6`
- **THEN** `whoami --json`, `peers --json`, and `status` report `model = "claude-sonnet-4-6"` for that Session

#### Scenario: Update Session model dynamically via listen
- **WHEN** a registered Session runs `agent-bus listen normal --model gemini-3.1-pro`
- **THEN** the Session updates its stored `model` without losing its registration or Project Master status

#### Scenario: Reject malformed model slug
- **WHEN** a caller supplies a `--model` value containing spaces, control characters, or exceeding 128 characters
- **THEN** the command fails validation with exit code `1`

### Requirement: Graceful Quota Pause and Auto-Resume Lifecycle
`agent-bus quota pause [--reason <text>] [--resume-after <seconds>] [--requeue-claimed]` SHALL transition the Session to `status = 'paused_quota'`, optionally return its in-flight claimed tasks back to `queued`, preserve liveness across `heartbeat` while paused, and restore `status = 'idle'` when `resume_after` elapses or `agent-bus quota resume [--model <new_model>]` runs.

#### Scenario: Pause Session and requeue in-flight claimed tasks
- **WHEN** a Session holding a `claimed` Role Queue task runs `agent-bus quota pause --reason "429 limit" --resume-after 300 --requeue-claimed`
- **THEN** its status becomes `paused_quota`, its claimed task returns to `queued`, and a `session.quota_paused` audit event is recorded

#### Scenario: Heartbeat preserves paused_quota before resume deadline
- **WHEN** a Session in `paused_quota` with a future `resume_after` timestamp sends `agent-bus heartbeat` without an explicit `--status`
- **THEN** `last_seen` and any held Project Master lease renew while `status` remains `paused_quota`

#### Scenario: Auto-resume after cooldown or explicit resume with new model
- **WHEN** `resume_after` has elapsed during `heartbeat` or `reap_stale`, or the Session runs `agent-bus quota resume --model gpt-5.4`
- **THEN** `status` transitions to `idle` (or `online` on explicit resume), `quota_reason` and `resume_after` clear, and `model` updates if supplied

### Requirement: Quota- and Model-Filtered Role Queue Claims and Spool Wakes
Role Queue matching in `claim` and spool wake emission SHALL exclude Sessions in `paused_quota`. When a `task.assign` specifies `--require-model <pattern>`, Role Queue claims and queue spool wakes SHALL match only Sessions whose `model` matches `<pattern>` (case-insensitive exact match or trailing `*` prefix match).

#### Scenario: Paused Harness is skipped in queue wake and rejected on claim
- **WHEN** a `claude` Session is in `paused_quota` and a `pi` Session is `online` for the same role, and a task is sent to `queue:any/worker`
- **THEN** only the `pi` Session receives a spool wake and a `claim` attempt by the `claude` Session returns no task

#### Scenario: Model-pinned task matches only matching Session model
- **WHEN** a `task.assign` is sent to `queue:any/reviewer --require-model gemini-*` while an `agy` Session (`model=gemini-3.1-pro`) and an `opencode` Session (`model=gpt-5.4`) are online
- **THEN** only `agy` receives the queue spool wake and can claim the task, while `opencode` claims nothing

### Requirement: Local Filesystem and SQLite Task Handoff on Quota Pause
`agent-bus handoff-task <msg_id> [--to <queue|session>] [--require-model <pattern>] [--worktree <name>] [--fork <pack_id>]` (and `quota pause --requeue-claimed`) SHALL atomically return a claimed task to `queued` with its bound `worktree` and `context_pack_id`, transferring Worktree Workspace ownership and task-bound Leases to the next Session that claims the task without relying on vendor internals.

#### Scenario: Transfer Worktree Workspace, Leases, and Context Pack across Harnesses
- **WHEN** a `claude` Session pauses on quota after editing files in `wt-api` and runs `agent-bus handoff-task <msg_id> --to queue:any/worker --worktree wt-api --fork pack_1`
- **THEN** a `pi` Session claiming the task atomically receives `wt-api` ownership, task-bound Leases, and `pack_1` in the claimed envelope while preserving all uncommitted edits on disk
