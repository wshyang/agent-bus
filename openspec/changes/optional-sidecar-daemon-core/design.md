# Design: optional-sidecar-daemon-core (Ponytail Refined)

## Context
Refined after adversarial ponytail review against `main @ 617e077`:
- Cut `AF_UNIX` socket entirely: `daemon_requests` in SQLite + `<bus_root>/daemon.lock` covers every op with zero `socket` imports (100% preserving `test_audit_hygiene.py`), zero macOS 104-byte path limits, and identical behavior inside/outside sandboxes.
- Cut audit-log rotation from core (append-only audit is a feature).
- Scoped JSONL log tailing to `pi` + `claude` (since `agy` and `opencode` store transcripts in SQLite `.db`, not JSONL).

## Decisions

### 1. Schema Migration (`SCHEMA_VERSION` 8 → 9) in `src/agent_bus/db.py`
Update **both** `SCHEMA_SQL` (for fresh DBs) and guarded `_migrate_v8_to_v9` (for upgrades):
- Add `worktree_path TEXT` to `sessions`.
- Add `daemon_requests` table:
  ```sql
  CREATE TABLE IF NOT EXISTS daemon_requests (
      id                TEXT PRIMARY KEY,
      project           TEXT NOT NULL,
      requester_session TEXT NOT NULL,
      leader_epoch      INTEGER,
      action            TEXT NOT NULL,
      payload_json      TEXT NOT NULL DEFAULT '{}',
      status            TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued','running','done','rejected','failed')),
      result_json       TEXT,
      error_code        TEXT,
      error_message     TEXT,
      created_at        INTEGER NOT NULL,
      completed_at      INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_daemon_requests_status ON daemon_requests(status, created_at);
  ```
- Add `session_health` table (trimmed to minimal ponytail columns):
  ```sql
  CREATE TABLE IF NOT EXISTS session_health (
      session_id          TEXT PRIMARY KEY,
      project             TEXT NOT NULL,
      transcript_path     TEXT,
      transcript_offset   INTEGER NOT NULL DEFAULT 0,
      transcript_last_chg INTEGER,
      stalled_since       INTEGER,
      stall_alerted       INTEGER NOT NULL DEFAULT 0,
      error_category      TEXT,
      error_count         INTEGER NOT NULL DEFAULT 0,
      consecutive_retries INTEGER NOT NULL DEFAULT 0,
      error_alerted       INTEGER NOT NULL DEFAULT 0,
      updated_at          INTEGER NOT NULL
  );
  ```

### 2. Optional Sidecar Daemon (`src/agent_bus/daemon.py`)
- **Paths (`src/agent_bus/paths.py`):** `daemon_lock_path(root)` under `bus_root(root)` (honors `AGENT_BUS_DIR`, never hardcoded `/tmp`).
- **Single-instance lock & status:** `flock(LOCK_EX | LOCK_NB)` on `daemon.lock` writing JSON `{pid, pid_start, version, runtime_hash, started_at, flags}`. `daemon status` reads `daemon.lock` + checks `is_pid_alive(pid, pid_start)` directly (no RPC needed).
- **`runtime_hash`:** SHA-256 over sorted `(relpath, bytes)` of `src/agent_bus/*.py` + `bin/agent-bus` (mirroring `watch.find_skill_drift`).
- **`daemon start`:** Guarded by `_require_human_only()` so sandboxed agents cannot start a sandbox-scoped daemon. All tuning flags live on `daemon start` only: `--foreground`, `--sweep-interval 15`, `--worktree-idle-ttl 1800`, `--transcript-idle-ttl 600`, `--no-probe-logs`. Background mode spawns `[sys.executable, <bin/agent-bus>, "daemon", "start", "--foreground", ...]` (self-invocation, not a harness CLI).
- **`daemon launchd-plist`:** Emits macOS `com.agent-bus.daemon` plist to **stdout only** (no `--install`), never embedding `--allow-leader-*` flags.
- **Sweep loop (non-blocking):** Runs every `--sweep-interval` seconds:
  1. `reap_stale(conn)` + `tombstone_dead_sessions(conn)`
  2. `monitor.emit_stall_nudges(conn)`
  3. `probe_worker_health(conn, ...)`
  4. Drain `daemon_requests` (atomic claim `UPDATE daemon_requests SET status='running' WHERE id=? AND status='queued'` under `BEGIN IMMEDIATE`; core supports `action='sweep'`, housekeeping change adds reap/prune actions; send concise result `notice` back to `requester_session` via `send_message(..., from_session="system:daemon", allow_offline=True)` if online).
  5. Prune `daemon_requests` with `status IN ('done','rejected','failed')` older than 7 days (`604800s`).

### 3. Worktree Binding & Health Prober (`src/agent_bus/health.py`)
- **Worktree binding (zero per-sweep `git` calls):**
  - On `register_session` / `heartbeat`, accept optional `worktree_path`: if provided, `Path(p).expanduser().resolve()` when it exists (else warn to stderr and store raw). If omitted on `register_session`, run linked-worktree check once (`git -C <cwd> rev-parse --git-dir` vs `--git-common-dir`) and store `cwd` in `sessions.worktree_path` if linked.
  - At probe time, resolve bound worktree as: active `worktrees` table row owned by `session_id`, else `sessions.worktree_path`.
- **Bounded worktree mtime scan:** Max depth 3, max 500 entries, skipping `.git`, `target`, `node_modules`, `build`, `dist`, `.venv`.
- **`holds_open_work(conn, session_id)`:** True if `status == 'busy'` OR any `messages` row has `claimed_by == session_id` and `state == 'claimed'` OR any `swarm_tasks` row has `assignee == session_id` and `status IN ('working', 'in_review')`.
- **Transcript locator (`pi` & `claude` JSONL only):**
  - `pi`: `sessions/*/*_<native_id>.jsonl` under `SessionStores.pi_dir`
  - `claude`: `projects/*/<native_id>.jsonl` under `SessionStores.claude_dir`
  - `agy` / `opencode`: SQLite `.db` stores (skipped by JSONL tailer; rely on worktree/heartbeat signals).
- **64 KB read-only tailer:**
  - If `file_size < transcript_offset` (compaction/truncation): reset `transcript_offset = file_size`, do NOT rescan.
  - Read from `max(transcript_offset, file_size - 65536)` to `file_size`; discard any trailing partial line without `\n` and advance `transcript_offset` only through the last `\n`.
  - Match **structured error records only** (unknown shapes ignored, false-negative safe):
    - `pi`: `message.stopReason == "error"` / `errorMessage` (terminal) OR `customType == "pi-retry:retry"` (alert only when `consecutive_retries >= 3`; reset `consecutive_retries = 0` and `error_alerted = 0` on next non-error assistant message).
    - `claude`: `isApiErrorMessage == True` or `type == "system"` error subtype.
  - Classify error string into `{quota_429, out_of_credits, network_timeout, api_5xx, harness_error}`; never store raw text.
- **Edge-triggered alerts:** Alert once when entering `WORKER_STALLED` (`stall_alerted: 0 -> 1`) or `WORKER_LOG_ERROR` (`error_alerted: 0 -> 1`); re-arm only when activity/success resumes. Send `urgent` `notice` from `system:daemon` to live `project_leaders` holder (if no live leader, update `session_health` only — `status` still surfaces it under `worker_health`).
