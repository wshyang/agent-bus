# Proposal

## Why

Swarm token audit finding #3 (`/tmp/swarm-findings-table.md`): pi child spend is
completely unlogged — 3,618 spawned tasks and 2,534 pi subagent bus sessions left
zero usage records, so the logged 4.49B events / $216.79 is parent-only and true
pi swarm spend is unknowable. No per-child budget (findings #2/#5) can be enforced
for pi children while this blind spot exists.

Root cause is two-sided:

- **Outside this repo:** the pi subagent spawner
  (`~/.pi/agent/extensions/subagent/index.ts:389`) launches children with
  `--no-session`, so no session file persists for later audit. It already
  accumulates per-child `input/output/cacheRead/cacheWrite/cost/turns/
  contextTokens/model` in memory (`index.ts:465-471`) but only displays it; at
  parent exit the numbers are discarded and never reported anywhere.
- **Inside this repo:** the bus has nowhere to put such a report even if one
  arrived. `sessions` (`db.py:19-51`, schema v12) has no parent or usage columns,
  `register_session` (`messaging.py:283`) accepts no parent link, the pi adapter
  (`adapters/pi/index.ts`, `session_start`) only registers `role=subagent
  listen=off` plus heartbeat, and `ledger.py` tracks swarm task state, not spend.
  "0 tokens" is therefore indistinguishable from "never logged".

## What Changes

Repo-side only: give the bus a place to accept, authorise, store, and roll up
child-usage reports. The spawner-side emitter is an external prerequisite (see
Out of scope), not part of this change.

- **Parent linkage:** `sessions.parent_session_id` (nullable) and
  `register --parent <session-id>`. The pi adapter passes
  `AGENT_BUS_PARENT_SESSION` through when the spawner sets it (with
  `AGENT_BUS_SPAWN_ID`); unset env leaves registration byte-identical to today.
- **Usage ledger:** new `usage_events` table — `id`, `project`, `session_id`
  (child), `parent_session_id`, `spawn_id`, `agent`, `model`, `input`, `output`,
  `cache_read`, `cache_write`, `cost_usd`, `turns`, `context_tokens`, `source`
  (`self` | `parent`), `created_at`. Indexes on `(project, parent_session_id)`
  and `session_id`. No FK on parent/child: `--no-session` children are ephemeral
  and may deregister before/at report time.
- **Report path:** `agent-bus --session <reporter> usage report --spawn-id <id>
  --parent <session-id> --agent <name> --model <provider/id> --input <n>
  --output <n> --cache-read <n> --cache-write <n> --cost <usd> --turns <n>
  --context-tokens <n>`. Two accepted sources: child self-report (pi adapter,
  best-effort on `session_shutdown`/`agent_settled` when stats are available,
  fire-and-forget like heartbeat) and parent-spawn report (the external
  extension, after child close, using the fields it already aggregates).
  Authorisation reuses the owner-tree rule behind `SESSION_IN_USE`
  (`messaging.py:361-380`): only the named session's owner process or its direct
  adapter child may report for it; a descendant shell or unrelated session
  reporting under someone else's parent is rejected. Negative/non-integer counts
  are rejected. `spawn_id` is the idempotency key: a duplicate report returns
  the existing row and never double-counts.
- **Read path:** `agent-bus usage summary [--session|--parent|--project]`
  (JSON with `--json`), rolled up in `ledger.py`. Per finding #8 it reports both
  metrics — `events` (input+cacheRead+cacheWrite+output, quota/latency proxy)
  and `fresh_output` (input+output, billable proxy) — plus cost, turns, report
  count, and `unknown_spawns`: child sessions with a parent set but no usage
  event, so unlogged children stay visible instead of silently reading as zero.

Out of scope: editing the external subagent extension to emit reports or drop
`--no-session` (separate lane; this change defines the contract it calls);
per-child/per-fanout budget enforcement (later change consuming this ledger);
backfill — historical `--no-session` spend is unknowable and stays unlogged;
non-pi harnesses (contract is harness-agnostic, pi is the first consumer).

## Capabilities

### New Capabilities
- `pi-child-usage-logging`: Parent-linked child session registration and a
  durable, idempotent usage-report ledger with spend rollups.

## Impact

- Modules: `db.py` (schema v12 → v13: guarded migration adding
  `sessions.parent_session_id` and `usage_events`, following the
  `_migrate_v9_to_v10` pattern), `messaging.py` (`register_session(parent=...)`,
  `record_usage`), `ledger.py` (usage rollup), `cli.py` (`register --parent`,
  `usage report|summary`), `adapters/pi/index.ts` (env passthrough on register;
  best-effort self-report on shutdown).
- Storage: additive only; pre-v13 DBs migrate in place, no data rewritten.
- Security: usage figures are self-reported telemetry. The owner-tree check
  stops one session fabricating spend under another's parent, but `cost_usd` is
  reporter-supplied and unaudited against the provider bill.
- Tests: backend unit tests for migration, duplicate `spawn_id` idempotency,
  spoofed/descendant-shell reporter rejection, non-negative validation, and
  summary math (`events` vs `fresh_output`, `unknown_spawns`); acceptance is a
  parent-spawn report fixture landing under the parent in `usage summary`
  without double-counting on re-report.
