# Tasks

## 1. Path & Gitignore Helpers
- [x] 1.1 Add `detect_toplevel`, `detect_work_root`, `handoff_dir`, `ensure_agent_bus_gitignored` to `src/agent_bus/paths.py`.
- [x] 1.2 Add `stage_handoff(name, data, work_root)` to `src/agent_bus/firewall.py`.

## 2. CLI Wiring & Docs
- [x] 2.1 Add `stage-artifact --handoff` and best-effort gitignore ensure on `register` in `src/agent_bus/cli.py`.
- [x] 2.2 Document the `.agent-bus/handoff/` discipline in `skills/agent-bus/SKILL.md`.

## 3. Tests & Verification
- [x] 3.1 Unit tests: gitignore append/idempotent/existing-entry/no-git-no-touch, toplevel from subdir, linked-worktree toplevel, handoff staging path, CLI `--handoff` end-to-end, register auto-gitignore.
- [x] 3.2 Run full pytest including `tests/test_audit_hygiene.py`.
