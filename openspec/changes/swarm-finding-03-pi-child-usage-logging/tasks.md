# Tasks

## 1. Schema v13
- [x] 1.1 `db.py`: bump `SCHEMA_VERSION` 12 → 13; guarded migration adding `sessions.parent_session_id` and `usage_events` (UNIQUE `(project, spawn_id)`, indexes `(project, parent_session_id)` + `session_id`, no FKs), following the existing `_migrate_v9_to_v10` pattern.

## 2. Core bus
- [x] 2.1 `messaging.py`: `register_session(..., parent_session_id=None)`; `register --parent` CLI passthrough; unset parent = byte-identical behaviour.
- [x] 2.2 `messaging.py`: `record_usage(...)` — non-negative-int validation, owner-tree authorisation (`self` = child owner/direct adapter child; `parent` = recorded parent), `spawn_id` idempotency inside one `BEGIN IMMEDIATE` tx.
- [x] 2.3 `ledger.py`: usage rollup (`events`, `fresh_output`, cost, turns, counts) + `unknown_spawns` computation.

## 3. CLI & adapter
- [x] 3.1 `cli.py`: `usage report` and `usage summary [--session|--parent|--project] [--json]` subcommands; exit codes via existing `FirewallError` codes.
- [x] 3.2 `adapters/pi/index.ts`: pass `AGENT_BUS_PARENT_SESSION`/`AGENT_BUS_SPAWN_ID` on register when set; best-effort self-report on `session_shutdown`/`agent_settled` when stats available (fire-and-forget, never blocks shutdown).

## 4. Tests & docs
- [x] 4.1 Backend tests: v12→v13 migration preserves rows + re-run no-op; duplicate `spawn_id` no double-count; spoofed/descendant-shell reporter rejected; negative counts rejected; summary dual-metric math; `unknown_spawns` lists unlogged child.
- [x] 4.2 Acceptance fixture: parent-spawn report lands under parent in `usage summary`; re-report does not double-count.
- [x] 4.3 `skills/agent-bus/SKILL.md`: document `register --parent`, `usage report|summary`, dual metrics, and that historical `--no-session` spend stays unlogged.
- [x] 4.4 `openspec validate swarm-finding-03-pi-child-usage-logging --strict` passes; full `pytest` green incl. `tests/test_audit_hygiene.py`.
