# Design: pi-child-usage-logging

## Schema v13 (this change reserves v13)

- `sessions.parent_session_id TEXT NULL` — guarded `ALTER TABLE` in the
  `_migrate_v9_to_v10`-style migration chain in `db.py` (current `SCHEMA_VERSION = 12`).
- `usage_events`: `id TEXT PK`, `project`, `session_id` (child), `parent_session_id`,
  `spawn_id`, `agent`, `model`, `input`, `output`, `cache_read`, `cache_write`
  (INTEGER ≥ 0), `cost_usd` (REAL ≥ 0), `turns`, `context_tokens`, `source`
  (`self`|`parent`), `created_at`.
  - UNIQUE `(project, spawn_id)` — the idempotency backstop; `record_usage`
    checks-then-inserts inside the same `BEGIN IMMEDIATE` transaction.
  - Index `(project, parent_session_id)` and `session_id` for rollups.
  - No FKs: `--no-session` children are ephemeral and may be gone by report time.

## v13 collision with swarm-finding-02

`swarm-finding-02-child-lifetime-budgets` also proposed schema v13 for a
`--max-turns` column. Resolution: **v13 = this change** (ledger first — budget
enforcement in #02/#05 needs these numbers anyway). #02's column lands as v14
when implemented; update its proposal at scaffold time.

## Report path

- CLI: `agent-bus --session <reporter> usage report --spawn-id … --parent …
  --agent … --model … --input/--output/--cache-read/--cache-write/--cost/--turns/--context-tokens`.
- `messaging.record_usage(...)`: validate non-negative ints → authorise →
  idempotency check → insert. Authorisation reuses the owner-tree rule behind
  `SESSION_IN_USE` (`messaging.py:361-380`): reporter must be the child session's
  owner (or its direct adapter child) for `source=self`, or the recorded parent
  for `source=parent`. Everything else rejected (`USAGE_REPORTER_UNAUTHORISED`).
- Two producers, one intake: pi adapter best-effort self-report on
  `session_shutdown`/`agent_settled` when stats exist (fire-and-forget like
  heartbeat; missing stats simply produce no row → child shows in
  `unknown_spawns`), and the external subagent extension parent-spawn report
  (separate lane, out of scope here) using fields it already aggregates.

## Read path

`ledger.py` rollup behind `agent-bus usage summary [--session|--parent|--project] [--json]`:
`events` and `fresh_output` per finding #08's dual metric, cost/turns/counts,
plus `unknown_spawns` (sessions with parent set, zero usage rows). Stick to the
existing ledger/status JSON conventions; no new output format inventions.

## Explicit non-goals

No budget enforcement (#02/#05 consume this ledger later), no emitter changes in
`~/.pi/agent/extensions/subagent/`, no backfill of historical `--no-session` spend.
