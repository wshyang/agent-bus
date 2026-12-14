# Proposal

## Why

Swarm token audit finding #8 (`/tmp/swarm-findings-table.md`): cacheRead is
92.7-95.8% of every headline total (pi 4.21B of 4.49B events = 94.2%, claude
95.8%, agy 92.7%). A bare "N billion tokens" therefore overstates billable use
~15-20x: the same audit's fresh+output is pi 280M, claude 113M, agy 240M.
Events and dollars measure different things — events (all token classes) track
quota, latency, and context pressure; fresh input + cacheWrite + output track
money — and reporting one number for both misleads every optimisation decision
built on it (return caps, lifetime budgets, model tiering all cite totals).

Today the bus cannot report either metric, and has no token vocabulary at all:

- `ledger.py:104-133` `_compute_rollup` counts task states only;
  `get_swarm_status` (`ledger.py:296-314`) returns that summary plus tasks.
  `swarm_runs`/`swarm_tasks` (`db.py:210-257`) have no usage or cost columns.
- `health.py` is flag-and-notify only (`health.py:1-5`): `session_health`
  (`db.py:343-355`) stores transcript offsets and error/stall counters from
  `tail_transcript_errors`; it parses no usage fields.
- `cli.py` has no stats/usage surface: `status` (`cli.py:664-666,1744-1746`)
  renders `build_status`/`format_status_text` (`watch.py:100,216`), and
  `swarm status` (`cli.py:514-515,1449-1459`) prints only done/active counts.
  (`quota pause|resume`, `cli.py:263-269`, is graceful pause, not token quota.)

## What Changes

Reporting only. This change defines the metrics and surfaces them; it adds no
ingestion and no schema. It consumes the `usage_events` ledger proposed by
`swarm-finding-03-pi-child-usage-logging` (`input`, `output`, `cache_read`,
`cache_write`, `cost_usd`, `turns`, per session/parent/project) and refines
that proposal's summary fields; if finding #3 changes shape, this aligns to it.

- **One canonical rollup** in `ledger.py` (beside `_compute_rollup`, e.g.
  `summarize_usage(rows)`), computed from components, never stored as a bare
  total:
  - `events = input + cache_read + cache_write + output` — quota / latency /
    context-pressure proxy. Never labelled "tokens billed".
  - `billable_tokens = input + cache_write + output` — dollar proxy: fresh
    (uncached) input, cache creation, and output are the priced classes;
    output is included (highest rate; the audit's fresh+output is a subset).
    Cache reads are excluded here but still priced by providers (~10x
    discount), so this stays a labelled proxy, not an invoice figure.
  - `fresh_output = input + output` — kept as an alias field for finding #3
    compatibility.
  - `cache_read_share = cache_read / events` (0 when `events=0`), plus the raw
    components `input`, `cache_read`, `cache_write`, `output` so any consumer
    can re-weight per model — token sums across models are volume, not money
    (finding #5: 10-40x $/M spread).
  - `cost_usd` summed only over records that report it, with `cost_records`
    coverage next to it; never derived from token counts (no price table here).
  - Coverage alongside every total: `records`, `sessions_with_usage`, and
    `unknown_spawns` (child sessions with no usage record, per finding #3), so
    "0" from no data never reads as "0 tokens spent".
- **Surfaces (all additive, JSON keys backward-compatible):**
  - `agent-bus status --json`: `build_status` (`watch.py:100-213`) gains a
    per-project `usage` block from the same rollup, guarded by table existence
    exactly as `worker_health` is (`watch.py:175-184`) — absent table or no
    records yields `usage: null` plus coverage, not an exception. `tui.py`
    consumes `build_status` and must tolerate the new key.
  - `agent-bus swarm status`: `get_swarm_status` summary gains the run-scoped
    `usage` block (via finding #3's session/parent linkage); unlinked usage is
    shown project-scoped and labelled as such, never silently attributed.
  - Text output (`format_status_text`, `swarm status` line) headlines both
    metrics, e.g. `usage events=4.49B (quota) billable=280M cacheRead=94%
    cost=$216.79 (n=…)` — never events alone under the word "tokens".
  - If finding #3's `usage summary` CLI lands, it emits these exact fields;
    this change does not create a second summary command.

## Capabilities

### New Capabilities
- `dual-metric-token-reporting`: canonical events-vs-billable token rollup with
  cacheRead share and coverage, surfaced on bus `status` and `swarm status`.

### Modified Capabilities
- None existing. `swarm-ledger-and-monitor` summaries gain one additive
  `usage` block; task-state rollup fields are unchanged.

## Impact

- Modules: `ledger.py` (`summarize_usage` + `get_swarm_status` summary),
  `watch.py` (`build_status` usage block, `format_status_text` line),
  `cli.py` (`swarm status` text line only; `status` already wires through).
  No `db.py` schema change, no `health.py` change (token parsing there would
  duplicate finding #3's ingestion), no adapter changes.
- Dependency: `swarm-finding-03` owns `usage_events` storage and reporting
  authorisation; without it this change shows coverage-only `null` usage.
  Consumers pick their metric explicitly: quota/budget work (finding #2)
  reads `events`, cost work (findings #1/#5) reads `billable_tokens` +
  `cost_usd` — a cacheRead-only reduction is a quota win, not a dollar win.
- Tests: rollup math fixture (input=10, cache_read=900, cache_write=30,
  output=60 → events=1000, billable_tokens=100, fresh_output=70,
  cache_read_share=0.9); zero-events share guard; guarded-read test with no
  `usage_events` table; `swarm status` text asserting both metrics appear;
  existing `status` JSON consumers unaffected (additive key).
- Out of scope: usage ingestion/emitters and backfill (finding #3; historical
  `--no-session` spend stays unknowable), budget enforcement (finding #2),
  per-model price tables or deriving dollars from tokens, any change to
  `quota pause|resume` semantics.
