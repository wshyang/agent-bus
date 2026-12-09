# Tasks

## 1. Schema Migration & Envelope Constants

- [x] 1.1 Update `src/agent_bus/__init__.py` (`ALLOWED_KINDS`, `URGENT_DEFAULT_KINDS`) and add `messages` table-rebuild migration in `src/agent_bus/db.py` (`'task.cancel'`, `'cancelled'`, `fanout_id`, `slice_index`, `slice_target`, `context_pack_id`, `verifier_target`, `cancelled_by`, `cancel_reason`); verify preservation of existing rows and foreign keys in `tests/test_fanout_and_cancel.py`.

## 2. Atomic Sharded Fanout

- [x] 2.1 Implement `fanout_tasks` in `src/agent_bus/messaging.py` (idempotency pre-check, brief artifact staging with rollback unlink on tx failure, public summary Board Post, N `task.assign` slices, `--epoch`, `--require-model`, `--fork`, and `--verifier` support); verify atomicity and retry replay in `tests/test_fanout_and_cancel.py`.

## 3. Scoped Cancellation & Reply Guard

- [x] 3.1 Implement `cancel_tasks` in `src/agent_bus/messaging.py` enforcing issuer / live Project Master (including post-failover `epoch + 1`) / human ownership, marking `queued` slices `cancelled`, emitting urgent `task.cancel` interrupts for `claimed`/`delivered` slices, and rejecting `task.result` replies on cancelled parents (`TASK_CANCELLED`); verify authorization, `STALE_EPOCH` fencing, and spool wakes in `tests/test_fanout_and_cancel.py`.

## 4. CLI Subcommands & Documentation

- [x] 4.1 Wire `agent-bus fanout` (`--fork`, `--verifier`, `--require-model`) and `agent-bus cancel` into `src/agent_bus/cli.py`, update `skills/agent-bus/SKILL.md` and `README.md`, and run `python3 -m unittest discover -s tests -v` to confirm all tests and hygiene checks pass.
