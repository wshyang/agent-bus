# Spec Delta

## Purpose

Ensures linked Git worktrees resolve to the same canonical project identity as the main checkout and provides safe `share` and `branch` Worktree Workspace lifecycle management for parallel Sessions.

## ADDED Requirements

### Requirement: Common-Directory Project Identity Across Linked Worktrees
Project detection SHALL resolve the Git common directory before falling back to the working tree root so the main repository checkout and every linked Worktree Workspace derive the exact same project slug without passing `--project` explicitly. Non-Git directories SHALL continue resolving to `_global`.

#### Scenario: Main checkout and linked worktree share one project slug
- **WHEN** a Session registers from a main checkout at `/repos/my-app` and another Session registers from a linked worktree at `/tmp/agent-bus-1000/worktrees/my-app/wt-1`
- **THEN** both Sessions detect the identical project slug `my-app`

#### Scenario: Relative common directory resolves against target working directory
- **WHEN** Git reports a relative common directory path such as `.git` or `../.git` for a target directory
- **THEN** project detection resolves the path relative to that target directory and derives the parent repository name

#### Scenario: Non-Git directory falls back to global project
- **WHEN** project detection runs inside a directory with no Git repository ancestor
- **THEN** project detection returns `_global`

### Requirement: Provisioning Share and Branch Worktree Workspaces
The bus SHALL provide `agent-bus worktree create <name> [--mode share|branch] [--base-ref <ref>]` to provision an isolated Worktree Workspace under the local bus root (`0700` parent directory) and record ownership in the `worktrees` registry. `share` SHALL create a detached worktree at `base_ref`, while `branch` SHALL create branch `agent-bus/<project>/<name>`.

#### Scenario: Create detached share worktree
- **WHEN** a registered Session runs `agent-bus worktree create ui-slice --mode share`
- **THEN** a detached Git worktree is created under `/tmp/agent-bus-$UID/worktrees/<project>/ui-slice` and registered as `active`

#### Scenario: Create dedicated branch worktree
- **WHEN** a registered Session runs `agent-bus worktree create api-slice --mode branch --base-ref main`
- **THEN** a Git worktree is created on branch `agent-bus/<project>/api-slice` from `main` and registered with `base_ref` and `branch_name`

#### Scenario: Reject duplicate active worktree held by another live Session
- **WHEN** Session B runs `agent-bus worktree create ui-slice` while live Session A already owns an active `ui-slice` worktree in the same project
- **THEN** the command fails with `WORKTREE_CONFLICT` and exits with code `7`

### Requirement: Dirty and Unmerged Worktree Deletion Guard
`agent-bus worktree remove <name>` and optional `deregister` cleanup SHALL refuse to delete any Worktree Workspace containing uncommitted tracked/untracked changes or commits ahead of `base_ref` not reachable from the main repository `HEAD`, failing with `DIRTY_WORKTREE` (exit code `7`) unless `--force` is passed.

#### Scenario: Block removal when uncommitted or untracked files exist
- **WHEN** a Worktree Workspace contains a modified tracked file or untracked file and `agent-bus worktree remove` runs without `--force`
- **THEN** the workspace directory is preserved, the command fails with `DIRTY_WORKTREE`, and exits with code `7`

#### Scenario: Block removal when unmerged commits exist on branch worktree
- **WHEN** a `branch` Worktree Workspace has commits not reachable from the main repository `HEAD` and `agent-bus worktree remove` runs without `--force`
- **THEN** the branch and directory are preserved, the command fails with `DIRTY_WORKTREE`, and exits with code `7`

#### Scenario: Clean worktree removal prunes Git metadata and audits removal
- **WHEN** `agent-bus worktree remove ui-slice` runs on a clean Worktree Workspace with no unmerged commits
- **THEN** the directory is removed, `git worktree prune` runs, the registry row transitions to `removed`, and a `worktree.removed` audit event is recorded

#### Scenario: Force removal overrides dirty guard with audit trail
- **WHEN** `agent-bus worktree remove ui-slice --force` runs on a dirty Worktree Workspace
- **THEN** the worktree is removed and the `worktree.removed` audit event records `forced: true`

### Requirement: Worktree Inspection and Status Integration
The bus SHALL provide `agent-bus worktree list`, `agent-bus worktree inspect <name>`, and `agent-bus status` integration displaying active Worktree Workspaces, their `mode`, `path`, `owner_session_id`, and live cleanliness state (`clean` or `dirty`).

#### Scenario: List active worktrees in JSON
- **WHEN** `agent-bus worktree list --json` runs in a project with active Worktree Workspaces
- **THEN** it outputs each worktree's `name`, `mode`, `path`, `branch_name`, `owner_session_id`, and cleanliness status

#### Scenario: Deregister preserves active worktrees by default
- **WHEN** a Session runs `agent-bus deregister` without `--prune-worktrees`
- **THEN** any Worktree Workspaces it created remain intact on disk and in the registry so uncommitted work is never lost

### Requirement: Atomic Lease Binding and Cross-Worktree Overlap Detection
`agent-bus worktree create` SHALL accept optional repeatable `--glob <pattern>` and `--resource <name>` flags to acquire Leases atomically in the same transaction (releasing bound Leases on removal). `agent-bus worktree conflicts` SHALL detect overlapping modified file paths across active project Worktree Workspaces.

#### Scenario: Fail atomically on conflicting Lease during worktree creation
- **WHEN** Session B runs `agent-bus worktree create wt-db --glob "src/db/**" --resource pg:5463` while Session A holds a Lease on `pg:5463`
- **THEN** the command fails with `LEASE_CONFLICT` (exit code `4`) and creates no Git worktree or registry entry

#### Scenario: Detect overlapping modified files across active worktrees
- **WHEN** two active Worktree Workspaces `wt-1` and `wt-2` both modify `src/common.py` relative to their `base_ref`
- **THEN** `agent-bus worktree conflicts --json` reports `src/common.py` with both `wt-1` and `wt-2`
