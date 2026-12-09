# Proposal

## Why

Antigravity native `/swarm` lets parallel authors work concurrently in isolated `share` or `branch` working copies with automatic cleanup, whereas `agent-bus` currently relies solely on cooperative glob Leases inside a single checkout. Furthermore, `agent-bus` derives project slugs from `git rev-parse --show-toplevel` basename, causing linked Git worktrees to register under mismatched project names unless `--project` is supplied on every command.

## What Changes

- Update project detection so the main checkout and every linked Worktree Workspace resolve to the same canonical project slug via Git's common directory.
- Add `agent-bus worktree create`, `list`, `inspect`, `conflicts`, and `remove` subcommands to provision and manage `share` (detached) and `branch` (`agent-bus/<project>/<name>`) Worktree Workspaces under `/tmp/agent-bus-$UID/worktrees/<project>/<name>`.
- Fuse physical Worktree Workspaces with logical `agent-bus` Leases: `worktree create` optionally acquires `--glob` and `--resource` Leases atomically (released on removal), and `worktree conflicts` detects overlapping modified file paths across active worktrees before merge time.
- Enforce a safety guard that refuses to delete dirty or unmerged Worktree Workspaces (exit code `7`, `DIRTY_WORKTREE`) unless `--force` is explicitly provided.
- Surface active Worktree Workspaces and cleanliness state in `agent-bus status` and optionally clean up clean owner worktrees during `deregister`.

## Capabilities

### New Capabilities
- `worktree-isolation`: Canonical project detection across linked Git worktrees plus safe lifecycle management (`create`, `list`, `inspect`, `remove`) for `share` and `branch` Worktree Workspaces.

### Modified Capabilities
<!-- None: existing capabilities have no prior OpenSpec specs yet. -->

## Impact

- Affected Modules: `src/agent_bus/paths.py`, `src/agent_bus/db.py`, `src/agent_bus/messaging.py`, `src/agent_bus/watch.py`, `src/agent_bus/cli.py`, and new `src/agent_bus/worktrees.py`.
- Storage & CLI: Adds `worktrees` table in SQLite `bus.db`, `worktree` CLI subcommand group, exit code `7` (`WorktreeError`), and `SKILL.md` / `README.md` documentation updates.
- Compatibility: Additive and backward-compatible; existing single-checkout Lease workflows continue unchanged.
