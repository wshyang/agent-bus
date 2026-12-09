# Tasks

## 1. Schema Migration Seam & Project Identity

- [x] 1.1 Update `src/agent_bus/paths.py` (`detect_project`, `worktrees_dir`) to resolve `git rev-parse --git-common-dir` first and add `0700` `worktrees/` dir setup; verify with unit tests in `tests/test_worktrees.py` covering main repo, linked worktree, relative `.git` output, and non-git `_global`.
- [x] 1.2 Add ordered `MIGRATIONS` runner in `src/agent_bus/db.py` (`worktrees` table + `idx_worktrees_active_name`); verify clean upgrade from existing v1 SQLite DBs with `python3 -m unittest tests/test_db_and_firewall.py -v`.

## 2. Worktree Provisioning, Lease Binding & Inspection

- [x] 2.1 Implement `src/agent_bus/worktrees.py` (`WorktreeError`, `create_worktree`, `list_worktrees`, `inspect_worktree`, `detect_worktree_conflicts`) supporting `share` (`--detach`), `branch` (`agent-bus/<project>/<name>`), atomic `--glob`/`--resource` Lease binding (with worktree rollback on `LeaseConflictError`), and cross-worktree modified-file overlap detection; verify creation, `LEASE_CONFLICT` rollback, `WORKTREE_CONFLICT`, and conflict reporting via `tests/test_worktrees.py`.

## 3. Dirty & Unmerged Safety Guard + Deregister Integration

- [x] 3.1 Implement `remove_worktree` in `src/agent_bus/worktrees.py` checking `git status --porcelain` and unmerged commits ahead of `base_ref`/`HEAD`, releasing `bound_leases_json` on removal, plus `--force` override and `git worktree prune`; verify `DIRTY_WORKTREE` blocks on tracked, untracked, and unmerged commits in `tests/test_worktrees.py`.
- [x] 3.2 Wire optional `--prune-worktrees` (clean-only) into `deregister_session` in `src/agent_bus/messaging.py`; verify default `deregister` preserves active/dirty worktrees in `tests/test_worktrees.py`.

## 4. CLI, Status Output, Docs & Hygiene Verification

- [x] 4.1 Add `agent-bus worktree create|list|inspect|conflicts|remove` subcommands and `WorktreeError` exit code `7` to `src/agent_bus/cli.py`, and display active worktrees in `src/agent_bus/watch.py`; verify CLI JSON/text outputs via `tests/test_worktrees.py`.
- [x] 4.2 Document `agent-bus worktree` workflow in `README.md` and `skills/agent-bus/SKILL.md`, then run `python3 -m unittest discover -s tests -v` to confirm all existing, hygiene, and new worktree tests pass.
