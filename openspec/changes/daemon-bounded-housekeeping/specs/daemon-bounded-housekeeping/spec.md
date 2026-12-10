# Spec Delta

## Purpose

Enable bounded, execution-time 3-lock-gated process reaping and clean-worktree/stale-target housekeeping via the optional sidecar daemon, plus human-only direct `gc` equivalents.

## ADDED Requirements

### Requirement: Execution-Time 3-Lock Gate for Peer Reaping
The daemon SHALL execute a `reap_peer` request ONLY when all three locks pass at execution time: (1) daemon launched with `--allow-leader-reap`, (2) requester holds the live `project_leaders` lease for the target's project with matching `leader_epoch` and `role != 'subagent'`, and (3) target is a same-project `pi`/`claude`/`opencode` session with positive `pid_start` equality, positive allowlisted `comm`, and no other live session sharing `sessions.pid`.

#### Scenario: Disabled by default rejects leader reap request
- **WHEN** the daemon is running without `--allow-leader-reap` and a live project leader enqueues `reap_peer pi:hung`
- **THEN** the daemon marks the request `rejected` (`LEADER_REAP_DISABLED`), sends no signal, and notifies the requester

#### Scenario: Target agy host, zsh shell, undecodable pid_start, or shared PID is refused
- **WHEN** a `reap_peer` target is an `agy` session, has `comm='zsh'`, has `pid_start_time(pid) is None`, or shares its PID with another live session
- **THEN** the daemon rejects the request and sends no signal

#### Scenario: Non-blocking two-tick SIGTERM then SIGKILL
- **WHEN** all 3 locks pass for `pi:hung`
- **THEN** the daemon sends `SIGTERM` to the single owner PID (never `killpg`), returns to its sweep loop without sleeping, re-verifies positive `(pid, pid_start, comm)` on a later tick after `--reap-grace-seconds` before any `SIGKILL`, marks `pi:hung` offline, and records `daemon.peer.reaped`

### Requirement: Bounded Clean-Worktree and Stale-Target Cleanup
When launched with `--allow-leader-cleanup`, the daemon SHALL execute leader `prune_worktree` requests ONLY for clean, merged linked worktrees via bus-level `remove_worktree(..., merged_into=ref, force=False)` (never primary checkout), and `prune_targets` ONLY for non-symlink `target/` dirs inside linked worktrees of that project whose `target/` + immediate-subdir mtimes are older than `--stale-target-hours` (default 24h).

#### Scenario: Dirty or unmerged worktree is refused
- **WHEN** a live project leader requests `prune_worktree wt-dirty --merged-into main` and `wt-dirty` has uncommitted edits or unmerged commits
- **THEN** the daemon marks the request `rejected` (`WORKTREE_NOT_CLEAN_OR_MERGED`) and deletes nothing

#### Scenario: Stale target directory inside linked worktree is pruned
- **WHEN** a linked worktree of `AAI3` has a non-symlink `target/` whose directory and immediate subdirs are untouched for >24h
- **THEN** `prune_targets` removes that `target/` directory, leaves primary checkout's `target/` untouched, and records `daemon.targets.pruned`

### Requirement: Async Outcome Notification and Human-Only GC Equivalents
`daemon reap-peer`, `daemon prune-worktree`, and `daemon prune-targets` SHALL enqueue into `daemon_requests` and exit `0` printing the request id; the daemon SHALL send a `notice` to `requester_session` with the outcome. `agent-bus gc --reap-hung [--dry-run]` (evaluating `WORKER_STALLED` inline) and `agent-bus gc --prune-targets --project <slug> [--older-than-hours 24] [--dry-run]` SHALL require a human terminal (`HUMAN_ONLY`, exit 2 for agents).

#### Scenario: Agent cannot invoke direct human gc reap
- **WHEN** an agent session runs `agent-bus gc --reap-hung`
- **THEN** the command fails with `HUMAN_ONLY` (exit 2) and sends no signal
