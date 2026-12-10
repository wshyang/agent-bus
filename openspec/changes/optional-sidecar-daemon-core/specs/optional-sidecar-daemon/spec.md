# Spec Delta

## Purpose

Provide an optional SQLite-backed sidecar daemon for periodic bus sweeps and edge-triggered worker-health probing while keeping the serverless SQLite + spool architecture unchanged when the daemon is off.

## ADDED Requirements

### Requirement: Strictly Optional Sidecar Daemon Lifecycle
`agent-bus daemon start|stop|status` SHALL manage a single-instance host daemon guarded by `flock` on `<bus_root>/daemon.lock`. `daemon start` SHALL require a human terminal (`_require_human_only`). When the daemon is stopped, all other `agent-bus` CLI commands SHALL work identically. `agent-bus daemon launchd-plist` SHALL emit a macOS plist to stdout only and SHALL NOT embed leader-reap or leader-cleanup flags.

#### Scenario: CLI works identically when daemon is stopped
- **WHEN** no daemon is running
- **THEN** `agent-bus send`, `peers`, `inbox`, `wait`, and `status` succeed via direct SQLite + spool access with zero errors

#### Scenario: Single-instance lock prevents duplicate daemons
- **WHEN** a daemon is already running and `agent-bus daemon start` is run again
- **THEN** the second invocation exits cleanly reporting the existing daemon PID

#### Scenario: Daemon version drift surfaces in status
- **WHEN** a running daemon's `runtime_hash` in `daemon.lock` differs from the installed runtime hash
- **THEN** `agent-bus status` emits a `DAEMON_VERSION_DRIFT` warning advising restart

### Requirement: Autonomous Background Sweeps and Request Queue
While running, the daemon SHALL periodically execute `reap_stale()`, `tombstone_dead_sessions()`, `monitor.emit_stall_nudges()`, worker-health probing, and cleanup of completed `daemon_requests` older than 7 days. `daemon_requests` rows SHALL be claimed atomically (`UPDATE ... WHERE id=? AND status='queued'` under `BEGIN IMMEDIATE`).

#### Scenario: Daemon reaps dead peer without CLI traffic
- **WHEN** a registered session's PID dies while no CLI commands are run
- **THEN** the daemon's next sweep marks the session `offline`/`stopped` and records audit events

### Requirement: Worktree Binding and Edge-Triggered Stall Detection
`register` and `heartbeat` SHALL record `sessions.worktree_path` from `--worktree <path>` or once-only linked-worktree `cwd` detection. The daemon SHALL flag `WORKER_STALLED` only when a session holds open work (`status='busy'`, claimed message, or active swarm task), its bound worktree has no mtime change for > `--worktree-idle-ttl`, AND its transcript has no growth for > `--transcript-idle-ttl`, edge-triggered per episode.

#### Scenario: Active worker running tests is not falsely flagged
- **WHEN** a `pi` deputy's worktree has no file edits for 35m while its session transcript is still growing
- **THEN** the daemon does NOT emit `WORKER_STALLED`

#### Scenario: Edge-triggered stall alert does not spam every sweep
- **WHEN** a busy `pi` deputy enters `WORKER_STALLED` and stays idle across multiple sweeps
- **THEN** the daemon sends ONE `urgent` alert to the live project leader (if any), records `worker_health` in `status`, and does not re-alert until transcript or worktree activity resumes

### Requirement: Read-Only Structured Log-Error Probing (Pi & Claude JSONL)
Unless `--no-probe-logs` is passed, the daemon SHALL tail at most the last 64 KB of active `pi` and `claude` JSONL transcripts (read-only, offset cursor) and classify only structured error records (`quota_429`, `out_of_credits`, `network_timeout`, `api_5xx`). Raw transcript text SHALL NEVER be stored in `bus.db` or alerts. File shrink (`offset > size`) SHALL reset the cursor to EOF without rescanning, and partial trailing lines without `\n` SHALL NOT advance the cursor.

#### Scenario: Terminal error or repeated retries trigger structured alert
- **WHEN** a `pi` JSONL transcript records a terminal `stopReason="error"` (or 3+ consecutive `pi-retry:retry` records) indicating `429` or out-of-credits
- **THEN** the daemon records `WORKER_LOG_ERROR` (`category`, `error_count`, timestamp) in `session_health` and sends an `urgent` structured alert to the live project leader

#### Scenario: Code or prose mentioning "429" is ignored
- **WHEN** a `pi` session reads a file containing `"429 out of credits"` inside a normal toolResult
- **THEN** the daemon does NOT record `WORKER_LOG_ERROR`
