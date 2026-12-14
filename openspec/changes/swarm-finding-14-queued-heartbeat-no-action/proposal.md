# Proposal

## Why

Swarm token audit finding #14: queued mail, board mentions, and heartbeats
look like token waste by volume, but measured cost is ~zero. Deliberate
**no-action** is the correct call — the current design already spends no
model tokens on them.

- Queued mail: 600 notices queued; 445 are `low`-priority and are **never
  injected by design** (pull-only, zero wake cost). The remainder coalesce
  into a single digest per flush (1.5s window in the adapters), so N queued
  notices cost at most one small injected turn, not N turns.
- Board mentions: 553 board notices DB-wide, but only 369 mention rows
  across 17 sessions — a mention only ever reaches the sessions it names,
  and then only via the same coalesced digest path above.
- Heartbeats: every adapter renews presence on a 30s timer by exec-ing
  `agent-bus --session <id> heartbeat` (`adapters/pi/index.ts:38,489`,
  `adapters/claude/bin/bus_monitor.py:24,232`, `adapters/opencode/index.js:19,333`,
  `adapters/agy/hooks/bus-hook.py:147,191`). That is a local CLI/storage
  write — verified in adapter code — consuming **zero model tokens**.

"Optimising" this (dropping heartbeats, trimming the queue) would save
~nothing while breaking real behaviour: heartbeats keep presence and the
master lease alive. Token spend lives in findings #1/#2/#6, not here.

## What Changes

- **None.** No code, schema, config, adapter, or behaviour changes. This
  change records a decision only.
- Explicit non-goals (do not do these under finding #14):
  - No reducing/skipping the 30s heartbeat, and no jitter/batch tuning
    justified by tokens (it is a CLI exec, not a model call).
  - No cap, TTL, or pruning of the queued-mail spool justified by tokens.
  - No injection of `low` mail (it stays never-auto-injected), and no
    change to the coalesced-digest delivery for `normal` mail.
  - No cap/filter on board mentions justified by tokens.

Current design, kept as-is because it is already token-free by construction:

- `low` priority: never auto-injected (`adapters/pi/index.ts:191`,
  `adapters/opencode/index.js:221`, agy never `low` per
  `adapters/agy/hooks/bus-hook.py:11`); read only when a session pulls mail.
- `normal` priority: coalesced over a 1.5s window into one digest delivery.
- Heartbeat: CLI-only renew every 30s while a session is alive; no model
  round-trip in any adapter.

### Revisit triggers

Reopen and re-measure (injected-wake events per harness, not spool row
counts) if any becomes true:

- `low` mail starts being auto-injected, or digest coalescing is removed
  so queued notices become per-message turns.
- Standalone wake turns attributable to queued/board mail exceed ~1% of a
  harness's total events over a representative audit window.
- Board mentions broadcast beyond named sessions, or volume grows ≫369
  rows / 17 sessions in the measured window.
- Heartbeat stops being a local CLI exec — e.g. an adapter routes it
  through a model/hook turn — or its interval drops far below 30s at scale.
- A harness starts waking idle sessions per queued notice (cf. findings
  #10–#13, which own the wake-gating questions).

Until a trigger fires, "queued/board mail and heartbeats cost ~zero tokens —
leave as-is" is the standing answer for this finding.

## Capabilities

### New Capabilities
- None.

### Modified Capabilities
- None.

## Impact

- Modules: none. Storage: none. Behaviour: none.
- Effort: none spent here; token work stays with findings #1–#8, #10–#13.
- Out of scope: findings #1–#13 and #15–#16, each handled by its own change.
