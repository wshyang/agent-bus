# Design: daemon-bounded-housekeeping (Ponytail Refined)

## Context
Refined after adversarial ponytail review against `main @ 617e077`:
- Honest trust boundary: `daemon_requests` lives in same-UID `bus.db` (`0700` dir). Lock 2 is **policy gate + execution-time epoch fencing** (NOT cryptographic authentication).
- Reap signals the single registered owner PID (`sessions.pid`), never `killpg`, never parent `zsh`, and refuses if multiple live sessions share that PID (protects `opencode` server / `agy` host).
- Non-blocking two-tick reap (`SIGTERM` now, `SIGKILL` on a later sweep tick after grace window) so the sweep loop never blocks.

## Decisions

### 1. Dedicated `src/agent_bus/housekeeping.py` Module
Injectable `signal_fn`, `pid_start_fn`, `comm_fn`, and `rmtree_fn` seams so unit tests never signal real processes or delete outside `TemporaryDirectory`.

### 2. Execution-Time 3-Lock Verification (`verify_leader_housekeeping_request`)
1. **Lock 1 (Daemon Opt-In Policy):** Daemon must have been started by the human with `--allow-leader-reap` (for `reap_peer`) or `--allow-leader-cleanup` (for `prune_worktree` / `prune_targets`). If `--project <slug>` was pinned at `daemon start`, `req.project` must match.
2. **Lock 2 (Execution-Time Leader + Epoch Fence):**
   - Evaluate `get_leader_status(conn, req.project, now)` at **execution time** (not enqueue time).
   - Require `leader["alive"]`, `leader["holder_session_id"] == req.requester_session`, `int(leader["epoch"]) == int(req.leader_epoch)`, and requester `role != "subagent"`.
3. **Lock 3 (Positive Target Identity & Scope):**
   - **For `reap_peer`:**
     - Target row in `sessions` with `project == req.project`, `session_id != req.requester_session`, `harness in ("pi", "claude", "opencode")`.
     - Shared-PID guard: reject (`TARGET_PID_SHARED`) if any OTHER live (`status NOT IN ('offline','stopped')`) session shares `sessions.pid`.
     - Positive `pid_start` guard: require `stored_start` non-empty and `!= "unknown"`, AND `pid_start_fn(pid)` non-`None` and `== stored_start` (closing `is_pid_alive`'s fail-open).
     - Positive `comm` guard: require `comm_fn(pid)` non-`None` and in per-harness allowlist (`pi -> {"pi","node","bun"}`, `claude -> {"claude","node"}`, `opencode -> {"opencode","node","bun"}`; never `zsh`/`bash`/`sh`/Antigravity).
     - **Two-tick non-blocking execution:**
       - Tick 1: send `SIGTERM` to single `pid` (never `killpg`), record `(session_id, pid, pid_start, harness, deadline=now + grace_seconds, req_id)` in daemon's in-memory `pending_kills`.
       - Later tick (`now >= deadline`): if PID already exited, mark `offline` + `done`; else re-verify positive `(pid, pid_start, comm)` and send `SIGKILL`, mark `offline` + `done`. Record `daemon.peer.reaped`.
   - **For `prune_worktree`:**
     - Requires `merged_into` ref; verifies target is a linked worktree of `req.project` (never primary checkout); calls `worktrees.remove_worktree(..., merged_into=ref, force=False)` (bus-level `force=False`; squash-merged branches fail closed safely).
   - **For `prune_targets`:**
     - Enumerates linked worktrees of `req.project` (excluding primary checkout).
     - Checks `<worktree>/target` (`not is_symlink()` and `is_dir()`) using mtime of `target/` and its immediate children (`os.scandir`, fast — no recursive multi-GB walk; check-then-rmtree TOCTOU on regenerable build artifacts is explicitly accepted).
     - Deletes only if newest mtime is older than `stale_target_hours` (default `24h`) and not `dry_run`.

### 3. CLI & Async Outcome Delivery (`src/agent_bus/cli.py`)
- All daemon policy/tuning flags live on `daemon start` only: `--allow-leader-reap`, `--allow-leader-cleanup`, `--reap-grace-seconds 10`, `--stale-target-hours 24`.
- Leader subcommands enqueue into `daemon_requests` and exit `0` printing `<request_id>`:
  - `agent-bus daemon reap-peer <session_id> --epoch <N> [--reason TEXT]`
  - `agent-bus daemon prune-worktree <name> --merged-into <ref> --epoch <N>`
  - `agent-bus daemon prune-targets --project <slug> --epoch <N> [--dry-run]`
- On completion/rejection, daemon sends a concise `notice` from `system:daemon` back to `requester_session` (if online).
- Human-only direct `gc` commands (`_require_human_only`):
  - `agent-bus gc --reap-hung [--project <slug>] [--dry-run]` (runs `WORKER_STALLED` probe inline, reaps verified hung `pi`/`claude`/`opencode` peers).
  - `agent-bus gc --prune-targets --project <slug> [--older-than-hours 24] [--dry-run]`.
