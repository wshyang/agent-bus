# Tasks

## 1. Schema v3

- [x] 1.1 Add `swarm_runs.request_pack_id`, `swarm_runs.independent_verify`, `swarm_tasks.review_msg_id` to `SCHEMA_SQL` plus a `_table_columns`-guarded `_migrate_v2_to_v3` and `SCHEMA_VERSION = 3` in `src/agent_bus/db.py`; update `tests/test_model_and_quota.py` version assert; verify in `tests/test_team_protocol.py`.

## 2. Independence & Review Binding

- [x] 2.1 `model_vendor` + `MODEL_VENDOR_ALIASES` in `src/agent_bus/identity.py`; `is_independent`, `review_claimable` in `src/agent_bus/ledger.py`. — SUPERSEDED in part (design.md Decision 8, 2026-12-05): `is_independent` deleted; independence now by implementer_vendor snapshot (2026-12-13 audit).
- [x] 2.2 `sync_task_on_reply`: set `review_msg_id`, `REQUEST_PACK`/`CLAIM:` lines, implementer-pack drop, rework re-entry match.
- [x] 2.3 `verify_task` binding + ack; `update_task` guard; `init_swarm(request_text, independent_verify, root)`.

## 3. Messaging, Monitor, CLI

- [x] 3.1 `review_claimable` in `claim_queue_task`, `wait_for_messages`, `monitor` `UNSTAFFED_QUEUE`; `REQUEST_PACK` line in `fanout_tasks`.
- [x] 3.2 `swarm init --request-file --independent-verify` in `src/agent_bus/cli.py`.

## 4. Docs & Verification

- [x] 4.1 `skills/agent-bus/SKILL.md`, `README.md`, `GLOSSARY.md` (Model Vendor, Independent Verification, Original Request); `python3 -m unittest discover -s tests -v` green.
