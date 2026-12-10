# Proposal

## Why

Sandboxed project coordinators (such as `agy` in Standard Sandbox Mode) cannot terminate hung `pi`/`claude` worker processes or prune merged worktrees and stale Rust/Node build `target/` directories without per-command `BypassSandbox` approvals. Building on `optional-sidecar-daemon-core`, this change adds bounded, policy-gated reaping and clean-worktree/stale-target housekeeping executed asynchronously by the optional host-side daemon (plus human-only `gc` CLI equivalents when the daemon is off).

## What Changes

- **3-Lock Policy-Gated Peer Reaping (`reap_peer`):**
  - Enforced at **execution time** in the daemon: (1) human explicitly opted in at `daemon start` (`--allow-leader-reap`), (2) `requester_session` holds the live `project_leaders` lease for the target's project with matching `leader_epoch` and `role != 'subagent'` (policy gate + epoch fencing under same-UID `/tmp` `0700` trust boundary), and (3) target is a same-project registered peer (`pi`/`claude`/`opencode`, never `agy` or `human:*`), with **positive** `pid_start_time(pid) == stored_start`, **positive** allowlisted `comm`, and **no other live session sharing that PID**.
  - Signals single registered owner PID only (never `killpg`, never parent `zsh`), non-blocking across sweep ticks (`SIGTERM` now → re-verify positive `(pid, pid_start, comm)` on a later tick after `--reap-grace-seconds` → `SIGKILL`).
- **Bounded Clean-Worktree & Stale-`target/` Cleanup (`prune_worktree`, `prune_targets`):**
  - Requires `--allow-leader-cleanup` at `daemon start` plus the same execution-time leader + epoch gate.
  - `prune_worktree`: clean, already-merged linked worktrees only via bus-level `remove_worktree(..., merged_into=ref, force=False)` (never primary checkout; dirty/unmerged/squash-unmatched trees refused).
  - `prune_targets`: non-symlink `target/` directories inside linked project worktrees whose `target/` + immediate-subdir mtime is older than `--stale-target-hours` (default `24h`; never primary checkout).
- **Async CLI & Human-Only `gc` Equivalents:**
  - `agent-bus daemon reap-peer <sid> --epoch <N>`, `daemon prune-worktree <name> --merged-into <ref> --epoch <N>`, `daemon prune-targets --project <slug> --epoch <N> [--dry-run]` enqueue into `daemon_requests` and exit `0` with request id; daemon replies with a `notice` to `requester_session` on completion/rejection.
  - Human-only direct CLI (`_require_human_only`): `agent-bus gc --reap-hung [--dry-run]` (evaluates `WORKER_STALLED` inline) and `agent-bus gc --prune-targets --project <slug> [--older-than-hours 24] [--dry-run]`.

## Capabilities

### New Capabilities
- `daemon-bounded-housekeeping`: Execution-time 3-lock-gated reaping of hung `pi`/`claude`/`opencode` owner PIDs and bounded cleanup of clean/merged worktrees and stale `target/` directories, plus human-only `gc` equivalents.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Depends on: `optional-sidecar-daemon-core` (`SCHEMA_VERSION = 9`, `src/agent_bus/daemon.py`, `src/agent_bus/health.py`, `daemon_requests`).
- Modules: new `src/agent_bus/housekeeping.py`, updates to `src/agent_bus/daemon.py`, `src/agent_bus/cli.py`, `skills/agent-bus/SKILL.md`, `README.md`.
- No SQLite schema migration beyond v9.
