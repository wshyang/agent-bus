# Tasks

## 1. Schema Migration & Validation Boundaries

- [x] 1.1 Update `src/agent_bus/__init__.py` (`ALLOWED_SESSION_STATUSES` including `paused_quota` and `stopped`) and add the `sessions` table-rebuild + `messages.required_model` / `messages.handoff_meta_json` migration in `src/agent_bus/db.py`; verify zero data loss and clean `PRAGMA foreign_key_check` on an existing v1 DB in `tests/test_model_and_quota.py`.
- [x] 1.2 Add `validate_model` / `model_matches` in `src/agent_bus/identity.py` and `--require-model` envelope validation in `src/agent_bus/firewall.py`; verify exact, prefix `*`, and invalid slug rejection in `tests/test_model_and_quota.py`.

## 2. Quota Pause & Auto-Resume Lifecycle

- [x] 2.1 Implement `pause_quota` and `resume_quota` in `src/agent_bus/messaging.py`, plus `paused_quota` preservation & `resume_after` auto-resume in `heartbeat_session` and `src/agent_bus/liveness.py` (`reap_stale`); verify requeueing, heartbeat preservation, and auto-resume in `tests/test_model_and_quota.py`.

## 3. Model- & Quota-Aware Queue Filtering & Stateful Handoff

- [x] 3.1 Update `claim_queue_task` in `src/agent_bus/messaging.py` and `emit_spool_notifications` in `src/agent_bus/spool.py` to exclude `paused_quota` Sessions and enforce `required_model` matching; verify heterogeneous Harness routing in `tests/test_model_and_quota.py`.
- [x] 3.2 Implement `handoff_task` in `src/agent_bus/messaging.py` and atomic Worktree/Lease ownership transfer on `claim_queue_task`; verify cross-harness handoff preserving uncommitted worktree edits in `tests/test_model_and_quota.py`.

## 4. CLI, Adapters, Status Display & Docs

- [x] 4.1 Wire `--model` (`register`, `listen`), `--require-model` (`send`), `quota pause|resume`, and `handoff-task` into `src/agent_bus/cli.py`, display model/quota status in `src/agent_bus/watch.py`, and pass `AGENT_BUS_MODEL` in `adapters/pi/index.ts`, `adapters/opencode/index.js`, `adapters/agy/hooks/bus-hook.py`, and `adapters/claude/bin/bus_monitor.py`; verify end-to-end CLI tests in `tests/test_model_and_quota.py`.
- [x] 4.2 Document `model` and `quota` commands in `skills/agent-bus/SKILL.md` and `README.md`, then run `python3 -m unittest discover -s tests -v` to verify all unit and audit hygiene tests pass.
