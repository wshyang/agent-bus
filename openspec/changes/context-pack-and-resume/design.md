# Design

## Context

See `proposal.md` for motivation. Unlike AGY's internal `fork` (which copies conversation transcripts inside one vendor runtime), `agent-bus` operates across heterogeneous Harnesses (`pi`, `claude`, `agy`, `opencode`) where raw JSONL transcripts are mutually incompatible and exceed firewall limits.

## Goals / Non-Goals

**Goals:**
- Implement `src/agent_bus/context_packs.py` (`create_context_pack`, `get_context_pack`, `list_context_packs`, `resolve_fork_pack`) behind a narrow pure-stdlib Interface.
- Support resumable `status = 'stopped'` alias slots across restarts (`register_session`, `deregister_session`, `reap_stale`) while preserving `leader_epoch` and active Worktree Workspaces.
- Fix AGY mid-turn wake gaps in `adapters/agy/hooks/bus-hook.py` (`Stop` draining `urgent` + `normal` while respecting `continuationActive` and `listen_mode`).

**Non-Goals:**
- Parsing or migrating proprietary Harness transcript files (`claude` `.jsonl` vs `agy` protojson vs `pi` trees).
- Spawning external Harness CLI processes to auto-revive a `stopped` slot (external supervisor or user restarts the Harness; `agent-bus` preserves and restores its bus slot).

## Decisions

1. **Zero-Copy Hardlink Bundle (`os.link` + `EXDEV` Fallback + `0400` Mode)**
   - *Choice*: Copy/link verified `--artifact` files into `/tmp/agent-bus-$UID/context-packs/<pack_id>/` (`0700` dir) using `os.link(src, dst)` first, falling back to `shutil.copy2(src, dst)` if `OSError(errno.EXDEV)`, then `os.chmod(dst, 0o400)` so forked workers cannot accidentally mutate shared read-only artifacts. Enforce `<= 8192` byte UTF-8 summary cap via `firewall`.
   - *Alternative*: Storing only raw paths in `artifacts_json`. Rejected because original workspace scratch files may be deleted or overwritten by later edits.

2. **Resumable `stopped` Slots & Alias Reclamation**
   - *Choice*: Coordinate with `model-quota-routing`'s `sessions` table rebuild (`status IN ('online','idle','busy','paused_quota','stopped','offline')`) and add `stopped_at INTEGER`, `resume_ttl INTEGER DEFAULT 86400`, `last_context_pack_id TEXT`.
   - *Lifecycle*:
     - If `alias IS NOT NULL` and `purge == False`: `reap_stale` (`dead_pid` / `stale_heartbeat`) and `deregister_session` transition `status -> 'stopped'` (`stopped_at = ts`), **keeping** active `worktrees` and `swarm_tasks` owned by the alias slot, while re-queueing only `claimed` queue tasks if `claim_expires_at` passes (or immediately on `deregister`).
     - When a new Harness session registers with `--alias <same>` while an existing `stopped` slot holds `<same>` (and `ts <= stopped_at + resume_ttl`), `register_session` atomically migrates unacked `messages.resolved_to`, `board_mentions.session_id`, `worktrees.owner_session_id`, and `swarm_tasks.owner_session_id` from `old_session_id` to `new_session_id`, marks `old_session_id` `'offline'`, and returns `resume_brief` (`migrated_messages`, `worktrees`, `latest_pack`, `tasks`).
   - *Alternative*: Reusing the previous `native_session_id`. Rejected because each restarted Harness conversation generates a fresh native UUID (`<harness>:<new_uuid>`).

3. **AGY `Stop` Hook Continuation**
   - *Choice*: Remove `--urgent-only` from the `Stop` branch in `adapters/agy/hooks/bus-hook.py` (keeping `continuationActive` guard and `listen_mode != 'off'`), so unread `urgent` and `normal` inbox/board-mention mail triggers one continuation turn while `low` priority remains pull-only.

## Risks / Trade-offs

- **Risk**: `os.link` creates a hardlink sharing the inode with the source file, so `os.chmod(dst, 0o400)` would also alter permissions on the source file if hardlinked directly to a workspace source file. → **Mitigation**: Only hardlink files already inside `/tmp/agent-bus-$UID/` (such as staged artifacts), and use `shutil.copy2` + `0o400` when `--artifact` points outside `bus_root` so workspace file permissions remain untouched.
- **Risk**: Two restarted sessions race to reclaim the same `stopped` `@alias`. → **Mitigation**: All alias reclamation and row migration executes inside one `BEGIN IMMEDIATE` transaction, so the first wins and the second sees a live conflict error.
