# Design

## Context

See `proposal.md` for motivation. Today `src/agent_bus/paths.py` detects the repository slug via `git rev-parse --show-toplevel`, and `src/agent_bus/db.py` holds `SCHEMA_VERSION = 1` with no incremental migration runner. All `agent-bus` Python code MUST remain pure Python 3 stdlib with zero `shell=True` subprocess calls (`tests/test_audit_hygiene.py`).

## Goals / Non-Goals

**Goals:**
- Provide one deep Module `src/agent_bus/worktrees.py` behind a narrow Interface (`create_worktree`, `list_worktrees`, `inspect_worktree`, `detect_worktree_conflicts`, `remove_worktree`, `WorktreeError`) that encapsulates Git worktree CLI invocation, atomic Lease binding (`bound_leases_json`), symlink-safe `/tmp/agent-bus-$UID/worktrees/` path validation, and dirty/unmerged safety checks.
- Introduce a versioned schema `MIGRATIONS` seam in `src/agent_bus/db.py` (`SCHEMA_VERSION` `1 -> 2` for `worktrees`) that composes cleanly across independent OpenSpec changes.
- Fix `detect_project()` in `src/agent_bus/paths.py` so linked worktrees share the main checkout's project slug.

**Non-Goals:**
- Automatic Git merging or rebasing of worker branches into `main` (left to human/Project Master).
- Spawning Harness processes inside newly created Worktree Workspaces.

## Decisions

1. **Git Common-Dir Resolution in `paths.detect_project()`**
   - *Choice*: Run `git -C <cwd> rev-parse --git-common-dir` first; resolve relative outputs against `<cwd>`; if the resolved directory name is `.git`, take `resolved.parent.name` (and for bare repos `<name>.git`, strip `.git` only if needed or take `resolved.name`), falling back to `--show-toplevel` then `_global`.
   - *Alternative*: Hashing the remote origin URL. Rejected because local-only Git repos have no remote URL and hashes produce unreadable project slugs.
   - *Locality*: Contained inside `src/agent_bus/paths.py`.

2. **Deep Module `src/agent_bus/worktrees.py` + `WorktreeError` (Exit Code `7`)**
   - *Choice*: Hide all `git worktree` argv commands (`subprocess.run(["git", ...], check=False, timeout=15)`), status/ahead probing (`git status --porcelain`, `git rev-list --count <head>..<wt_head>`), and `0700` workspace directory validation behind 4 entry points + `WorktreeError(code, message)`.
   - *Alternative*: Letting callers or adapters invoke `git worktree` directly. Rejected because every caller would duplicate dirty/unmerged safety guards, symlink checks, and SQLite bookkeeping.

3. **Schema Migration Seam (`MIGRATIONS` in `src/agent_bus/db.py`)**
   - *Choice*: Replace the single `if ver < SCHEMA_VERSION:` block with ordered `(target_version, fn)` steps executed sequentially inside `BEGIN IMMEDIATE`, keeping each step idempotent via `PRAGMA table_info` / `CREATE TABLE IF NOT EXISTS`.
   - *Schema*:
     ```sql
     CREATE TABLE IF NOT EXISTS worktrees (
       id               TEXT PRIMARY KEY,
       project          TEXT NOT NULL,
       name             TEXT NOT NULL,
       mode             TEXT NOT NULL CHECK (mode IN ('share','branch')),
       path             TEXT NOT NULL,
       repo_root        TEXT NOT NULL,
       base_ref         TEXT NOT NULL,
       branch_name      TEXT,
       owner_session_id TEXT NOT NULL,
       bound_leases_json TEXT NOT NULL DEFAULT '[]',
       status           TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','removed')),
       created_at       INTEGER NOT NULL,
       removed_at       INTEGER,
       UNIQUE(project, name, status) -- or partial unique index WHERE status = 'active'
     );
     ```
   - *Note*: Use a partial unique index `CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_active_name ON worktrees(project, name) WHERE status = 'active'` so historical `'removed'` rows never block reusing a worktree name!

4. **Sandboxed Path Location (`/tmp/agent-bus-$UID/worktrees/<project>/<name>`)**
   - *Choice*: Store bus-managed Worktree Workspaces under `ensure_root(root) / "worktrees" / project / name` (`0700` dir, symlink-checked) rather than inside `<repo>/.git` or dot-directories inside the repo, avoiding Antigravity sandbox `Operation not permitted` failures on repo dot-dirs.
   - *Alternative*: `<repo>/.worktrees/`. Rejected per macOS sandbox dot-dir write constraints.

## Risks / Trade-offs

- **Risk**: `git worktree remove --force` fails if an open process holds a deleted directory handle on some filesystems, or leaves stale `.git/worktrees/<name>` metadata if the directory was manually deleted. → **Mitigation**: Always run `git worktree prune` after directory removal and verify path absence before marking `status = 'removed'`.
- **Risk**: Multiple OpenSpec changes bump `SCHEMA_VERSION` concurrently during parallel development. → **Mitigation**: Guard each migration step with `CREATE TABLE IF NOT EXISTS` / column-existence checks so out-of-order application can reconcile cleanly.
