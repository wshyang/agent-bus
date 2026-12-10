# Tasks

## 1. Bounded Housekeeping Engine (`src/agent_bus/housekeeping.py`)
- [x] 1.1 Create `src/agent_bus/housekeeping.py` implementing execution-time 3-lock verification (`verify_leader_housekeeping_request`), positive `pid_start` + positive `comm` allowlist + shared-PID guard, two-tick non-blocking `start_reap_peer` / `advance_pending_kills` (`SIGTERM` -> later-tick re-verify -> `SIGKILL`, single PID only, injectable seams), `prune_worktree` (bus-level `force=False`, `--merged-into`, never primary checkout), and `prune_targets` (non-symlink `target/` + immediate-subdir mtime check inside linked project worktrees).

## 2. Daemon Integration & CLI
- [x] 2.1 Wire `reap_peer`, `prune_worktree`, `prune_targets`, and `advance_pending_kills` into `src/agent_bus/daemon.py` gated by `--allow-leader-reap`, `--allow-leader-cleanup`, `--reap-grace-seconds`, and `--stale-target-hours` on `daemon start` (opt-in defaults `False`), sending concise outcome `notice` replies to `requester_session`.
- [x] 2.2 Add `daemon reap-peer`, `daemon prune-worktree`, `daemon prune-targets` (enqueue + exit 0 with request id) and human-only `gc --reap-hung [--project <slug>] [--dry-run]` / `gc --prune-targets --project <slug> [--older-than-hours 24] [--dry-run]` in `src/agent_bus/cli.py`.

## 3. Docs & Adversarial Security Tests
- [x] 3.1 Update `skills/agent-bus/SKILL.md` and `README.md` with daemon opt-in flags, honest trust boundary, and human-only `gc` commands.
- [x] 3.2 Add adversarial tests in `tests/test_daemon_housekeeping.py` covering: disabled-by-default rejection (`LEADER_REAP_DISABLED`), execution-time stale-epoch / non-leader / `role=subagent` rejection, cross-project refusal, `agy` host / `zsh` `comm` / undecodable `pid_start` / shared-PID refusal, two-tick non-blocking `SIGTERM` -> `SIGKILL` + PID-reuse abort before `SIGKILL`, dirty/unmerged worktree refusal, primary checkout refusal, symlinked `target/` refusal, stale `target/` dry-run vs prune, and `HUMAN_ONLY` on direct `gc --reap-hung` / `gc --prune-targets`.
- [x] 3.3 Run full `pytest` suite including `tests/test_audit_hygiene.py`.
