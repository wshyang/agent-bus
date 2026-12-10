# Tasks

## 1. Schema, Paths & Worktree Binding
- [x] 1.1 Bump `SCHEMA_VERSION` 8 → 9 in `src/agent_bus/db.py`, adding `sessions.worktree_path`, `daemon_requests`, and `session_health` to BOTH `SCHEMA_SQL` and guarded `_migrate_v8_to_v9`.
- [x] 1.2 Add `daemon_lock_path(root)` under `bus_root()` in `src/agent_bus/paths.py`, and add `--worktree <path>` + once-only linked-worktree `cwd` auto-detection to `register_session` / `heartbeat` in `src/agent_bus/messaging.py` and `src/agent_bus/cli.py`.
- [x] 1.3 Update `openspec/config.yaml` read-only harness-store clause for 64 KB structured error tailing (keeping zero-`socket` hygiene in `tests/test_audit_hygiene.py` 100% untouched).

## 2. Worker Health Prober (`src/agent_bus/health.py`)
- [x] 2.1 Implement bounded worktree mtime scan (depth <= 3, <= 500 entries, skipping `.git`/`target`/`node_modules`/`build`/`dist`/`.venv`) and `holds_open_work()` (`status='busy'` or claimed message or `working`/`in_review` swarm task).
- [x] 2.2 Implement `pi`/`claude` JSONL transcript path resolver and 64 KB read-only tailer with offset cursor, shrink-to-EOF reset, partial-line preservation, structured-record-only classification (`quota_429`, `out_of_credits`, `network_timeout`, `api_5xx`), and retry-counter reset on success (never persisting raw transcript text).
- [x] 2.3 Implement edge-triggered `probe_worker_health()` updating `session_health` and sending deduplicated `urgent` alerts from `system:daemon` to live project leaders (or recording health-only when no live leader exists).

## 3. Optional Sidecar Daemon (`src/agent_bus/daemon.py`) & CLI
- [x] 3.1 Implement `daemon.py` (`flock` lockfile with `runtime_hash`, human-only `daemon start` / `stop` / `status` / stdout-only `launchd-plist`, non-blocking sweep loop running `reap_stale` + `tombstone_dead_sessions` + `monitor.emit_stall_nudges` + `probe_worker_health` + atomic `daemon_requests` drain + 7-day completed-request pruning).
- [x] 3.2 Add `agent-bus daemon start|stop|status|launchd-plist` in `src/agent_bus/cli.py` and surface `daemon`, `DAEMON_VERSION_DRIFT`, and `worker_health` warnings in `src/agent_bus/watch.py`.

## 4. Docs & Verification
- [x] 4.1 Update `skills/agent-bus/SKILL.md`, `README.md`, and `GLOSSARY.md`.
- [x] 4.2 Add tests in `tests/test_daemon_core.py` covering: serverless CLI operation when daemon is off, single-instance lock, human-only `daemon start`, `DAEMON_VERSION_DRIFT`, periodic reaping, atomic `daemon_requests` claim + 7d prune, hybrid worktree binding, edge-triggered `WORKER_STALLED` (no spam + no false positive when transcript grows), structured `WORKER_LOG_ERROR` (shrink reset, partial line, prose `"429"` ignored, 3-retry threshold + reset on success, no raw text stored), and stdout-only `launchd-plist`.
- [x] 4.3 Run full `pytest` suite including `tests/test_audit_hygiene.py`.
