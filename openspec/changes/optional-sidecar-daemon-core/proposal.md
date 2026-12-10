# Proposal

## Why

Multi-harness waves (`agy`, `claude`, `pi`, `opencode`) currently rely on lazy sweeps triggered only when a CLI command runs, and have no proactive background health probing to detect stalled worktrees or workers hitting quota/credit/network errors in their session logs. Any daemon must remain **strictly optional** so the existing serverless SQLite WAL + `/tmp` spool architecture continues working identically when the daemon is off, with zero `socket` imports and zero sandbox friction.

## What Changes

- **Optional SQLite-backed sidecar daemon (`agent-bus daemon start|stop|status|launchd-plist`):**
  - Strictly optional single-instance host daemon guarded by `flock` on `<bus_root>/daemon.lock` (storing PID, `pid_start`, version, `runtime_hash`, and launch flags).
  - **One transport, zero sockets:** Uses `bus.db` (`daemon_requests` table, schema v9) for all async requests from both sandboxed (`agy`) and unsandboxed (`pi`/`claude`/terminal) callers, and reads `daemon.lock` directly for `daemon status`. Preserves the zero-`socket` invariant in `tests/test_audit_hygiene.py`.
  - `daemon start` is human-only (`_require_human_only`) so sandboxed agents cannot spawn a sandbox-scoped daemon.
  - `daemon launchd-plist` prints a macOS `launchd` user-agent plist to **stdout only** (no `--install`, never embeds leader-delegation flags).
  - `agent-bus status` surfaces `daemon` state and `DAEMON_VERSION_DRIFT` when the running daemon's `runtime_hash` differs from the installed runtime.
- **Autonomous background sweeps:**
  - Periodically runs `reap_stale()`, `tombstone_dead_sessions()`, `monitor.emit_stall_nudges()`, worker-health probing, and 7-day cleanup of completed `daemon_requests` rows.
- **Worktree binding & edge-triggered worker health probes (flag & notify only):**
  - Resolves linked-worktree binding once at `register`/`heartbeat` time (via explicit `--worktree <path>` or linked-worktree `cwd` detection, stored in `sessions.worktree_path`; daemon never shells out to `git` per sweep).
  - Detects `WORKER_STALLED` (edge-triggered per episode: holds open work + bounded worktree mtime unchanged > `--worktree-idle-ttl` + transcript unchanged > `--transcript-idle-ttl`; re-arms only after activity resumes) and `WORKER_LOG_ERROR` (`pi` + `claude` JSONL read-only 64 KB tail with offset cursor matching structured error records only; never copies raw transcript text; `--no-probe-logs` disables).
  - Surfaces findings under `worker_health` in `status` and sends an `urgent` alert to the live project leader (if any) without auto-killing.

## Capabilities

### New Capabilities
- `optional-sidecar-daemon`: Optional SQLite-backed sidecar daemon (`start|stop|status|launchd-plist`), periodic sweeps, worktree binding, and edge-triggered read-only worker-health probing (`WORKER_STALLED` / `WORKER_LOG_ERROR`).

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Storage: `src/agent_bus/db.py` (`SCHEMA_VERSION` 8 → 9: `sessions.worktree_path`, `daemon_requests`, `session_health` in both `SCHEMA_SQL` and guarded `_migrate_v8_to_v9`).
- Modules: new `src/agent_bus/daemon.py`, `src/agent_bus/health.py`, updates to `src/agent_bus/paths.py`, `src/agent_bus/messaging.py`, `src/agent_bus/watch.py`, `src/agent_bus/cli.py`.
- Invariant amendment: `openspec/config.yaml` expands the read-only harness-store clause to allow 64 KB structured error tailing of `pi`/`claude` JSONL transcripts (never writing there, never copying raw text). Zero `socket` imports — `test_audit_hygiene.py` network bans stay 100% intact.
- Docs: `skills/agent-bus/SKILL.md`, `README.md`, `GLOSSARY.md`.
