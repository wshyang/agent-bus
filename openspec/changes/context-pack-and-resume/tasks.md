# Tasks

## 1. Schema Migration & Context Pack Module

- [x] 1.1 Update `src/agent_bus/paths.py` (`context_packs_dir`), `src/agent_bus/__init__.py` (`ALLOWED_SESSION_STATUSES` including `stopped`, `DEFAULT_RESUME_TTL = 86400`), and add `context_packs` + `sessions` `stopped` columns/constraint migration in `src/agent_bus/db.py`; verify idempotent migration in `tests/test_context_and_resume.py`.
- [x] 1.2 Implement `src/agent_bus/context_packs.py` (`create_context_pack`, `get_context_pack`, `list_context_packs`, `resolve_fork_pack`) with `<= 8192` byte firewall summary enforcement and safe hardlink-vs-copy `0400` bundling; verify size cap, read-only perms, and `@alias` resolution in `tests/test_context_and_resume.py`.

## 2. Resumable Stopped Slots & `--fork` Dispatch

- [x] 2.1 Update `register_session`, `deregister_session` (`--purge`, `--resume-ttl`), and `reap_stale` in `src/agent_bus/messaging.py` and `src/agent_bus/liveness.py` to preserve `@alias` Stopped Slots and return `resume_brief` on reclamation; verify Mention queueing while `stopped` and slot reclamation in `tests/test_context_and_resume.py`.
- [x] 2.2 Add `--fork <pack_id|@alias>` support to `send_message` and `post_board_message` in `src/agent_bus/messaging.py` and wire `context create|show|list` + `--fork` / `--purge` / `--resume-ttl` into `src/agent_bus/cli.py`; verify CLI JSON/text outputs in `tests/test_context_and_resume.py`.

## 3. Antigravity Stop-Hook Continuation & Documentation

- [x] 3.1 Update `adapters/agy/hooks/bus-hook.py` `Stop` handler to drain unread `urgent` + `normal` mail when `!continuationActive` and `listen_mode != 'off'`; verify mid-turn `normal` continuation and `continuationActive=true` guard in `tests/test_spools_and_wait.py`.
- [x] 3.2 Document `context` packs, `--fork`, and `stopped` slot resumption in `skills/agent-bus/SKILL.md` and `README.md`, then run `python3 -m unittest discover -s tests -v` to confirm all tests and audit hygiene checks pass.
