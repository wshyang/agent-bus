# Spec Delta

## Purpose

Tracks structured Swarm Ledger goals and workstream slice progress per project and provides deterministic Coordination Stall detection with cooldown-deduplicated single-member unstick nudges.

## ADDED Requirements

### Requirement: Project Swarm Run and Workstream Slice Ledger
`agent-bus swarm init|title|close|status` and `agent-bus tasks add|update|list` SHALL maintain active project `swarm_runs` (`title`, `goal`, `status`) and `swarm_tasks` across lifecycle states (`pending`, `working`, `in_review`, `waiting_on_peer`, `blocked`, `done`, `failed`, `cancelled`). When an active run exists, `fanout`, `claim`, `reply`, and `cancel` SHALL update linked slice states automatically.

#### Scenario: Initialize swarm run and auto-track Fanout slice lifecycle
- **WHEN** `agent-bus swarm init --title "Auth Refactor" --goal "Extract verifier"` is active and a Fanout slice is dispatched, claimed, and answered with `task.result`
- **THEN** the slice registers as `pending`, transitions to `working` with `owner_session_id = claimer` on `claim`, and transitions to `done` (or `in_review` when review is requested) on `reply`

#### Scenario: Track explicit waiting_on_peer dependency and status rollups
- **WHEN** a Session runs `agent-bus tasks update <task_id> --state waiting_on_peer --waited-on @peer-b`
- **THEN** `agent-bus swarm status --json` reports `waiting_on_peer` for that workstream slice alongside `$done/$total` and `blocked` counts

### Requirement: Deterministic Semantic Coordination Stall Detection
`agent-bus monitor` SHALL inspect live project state and deterministically report five Coordination Stall classes: `WAIT_CYCLE`, `ALL_IDLE_OPEN_WORK`, `UNACKED_DELIVERY`, `UNSTAFFED_QUEUE`, and `ORPHANED_ESCALATION`. Detection thresholds (`--idle-threshold`, `--ack-threshold`, `--queue-threshold`) SHALL be configurable and side-effect free.

#### Scenario: Detect circular peer wait deadlock
- **WHEN** slice 1 owned by `@w1` is `waiting_on_peer` on `@w2` and slice 2 owned by `@w2` is `waiting_on_peer` on `@w1`
- **THEN** `agent-bus monitor --json` reports a `WAIT_CYCLE` finding naming `@w1` and `@w2`

#### Scenario: Detect unstaffed Role Queue when matching host is quota-paused
- **WHEN** `queue:claude/worker` holds a `queued` task past `--queue-threshold` and the only `claude` Session is in `paused_quota`
- **THEN** `agent-bus monitor --json` reports an `UNSTAFFED_QUEUE` finding naming `queue:claude/worker`

#### Scenario: Detect unacked delivered message or mention on live Session
- **WHEN** a live Session has a `delivered` direct message or `board_mentions` entry unacked longer than `--ack-threshold`
- **THEN** `agent-bus monitor --json` reports an `UNACKED_DELIVERY` finding targeting that silent Session

### Requirement: Cooldown-Deduplicated Single-Member Unstick Nudge
When `agent-bus monitor --notify` runs, each unresolved Coordination Stall finding SHALL identify one `unstick_target` Session (live Project Master for `WAIT_CYCLE`/`ALL_IDLE_OPEN_WORK`/`UNSTAFFED_QUEUE`, or the silent recipient for `UNACKED_DELIVERY`) and emit at most one `@mention` Board Post nudge per `(project, stall_fingerprint)` within `--cooldown` seconds (default `600`).

#### Scenario: Deduplicate repeated nudges within cooldown window
- **WHEN** `agent-bus monitor --notify --cooldown 600` runs twice within 60 seconds for the same `UNACKED_DELIVERY` finding
- **THEN** the first run posts one `@mention` Board Post to the silent recipient and the second run suppresses the duplicate nudge

#### Scenario: Re-notify once cooldown expires or fingerprint changes
- **WHEN** the cooldown window elapses while the stall remains unresolved, or a new stall fingerprint appears
- **THEN** `agent-bus monitor --notify` emits a fresh Board Post nudge to the single `unstick_target`

### Requirement: Independent Verifier Gate Before Slice Completion
When an active swarm run or Fanout slice configures `--verifier <queue|@alias>`, `reply --kind task.result` SHALL transition the slice to `in_review` and enqueue a review `task.assign` linking the slice's worktree, result artifact, and Context Pack to the Verifier. `agent-bus tasks verify <task_id> --approve | --requeue --reason <text>` SHALL move the slice to `done` or return it to `working`.

#### Scenario: Worker completion routes through Verifier Gate
- **WHEN** a worker submits `reply --kind task.result` for a slice configured with `--verifier queue:any/reviewer`
- **THEN** the slice transitions to `in_review` and the Verifier queue receives a review `task.assign` with the result artifact and worktree reference

#### Scenario: Verifier approves or requeues slice with feedback
- **WHEN** a Verifier runs `agent-bus tasks verify <task_id> --approve` or `--requeue --reason "missing edge test"`
- **THEN** `--approve` marks the slice `done`, whereas `--requeue` returns it to `working` and wakes the slice owner with the feedback reason

### Requirement: Full-Swarm Coordinator Failover Continuity
When `agent-bus leader claim` executes a takeover (`epoch + 1`), Project Master failover SHALL update any active `swarm_runs.leader_epoch` to the new Epoch and include the active Swarm Ledger summary (`done`, `total`, `in_review`, `blocked`) and active Worktree Workspaces in the takeover result so the backup Coordinator resumes without state loss.

#### Scenario: Backup Coordinator inherits live Swarm Ledger on master crash
- **WHEN** a Project Master dies with 2 `working` and 1 `in_review` slices in the active Swarm Ledger and a backup Session runs `agent-bus leader claim`
- **THEN** the takeover result reports `epoch = 2`, updated `swarm_runs` leadership, slice counts, and active Worktree Workspaces
