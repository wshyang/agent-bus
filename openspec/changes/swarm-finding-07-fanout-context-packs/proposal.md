# Proposal

## Why

Swarm token audit finding #7 (`/tmp/swarm-findings-table.md`): kids rediscover context
instead of receiving it — only **6 context packs vs 264 `task.assign`s** on the bus;
agy children ran at a median 216k ctx/call, each sibling re-reading the same trees.

The mechanism exists and is unused. `context-pack-and-resume` shipped
`src/agent_bus/context_packs.py` (`create_context_pack` / `get_context_pack` /
`list_context_packs` / `resolve_fork_pack`), the `context_packs` table
(`id, project, name, creator_session, summary, summary_bytes, files_json,
artifacts_json, created_at`; `src/agent_bus/db.py`), and a single opt-in `--fork
<pack_id|@alias>` on `send`/`post`/`fanout` (`src/agent_bus/messaging.py`,
`cli.py`) that stamps one shared `messages.context_pack_id` and artifact paths on
every slice. An active run's `original-request` pack already rides each fanout
slice as a bare `REQUEST_PACK:` line (`ledger.active_request_pack`), but is never
promoted to `context_pack_id`. Three gaps keep packs at 6/264:

- **Opt-in only.** A plain `send task.assign` / `fanout` without `--fork` starts cold;
  nothing attaches the sender's latest pack or the active request pack by default.
- **One pack for all slices.** `fanout_tasks` resolves `fork_ref` once and writes the
  same `pack_id` + `artifacts_json` on every slice (messaging.py fanout loop), so
  slice-specific findings/file excerpts cannot be targeted per slice/scope.
- **Id, not content.** The envelope/digest carries only `CONTEXT_PACK: <id>`
  (`firewall.py`); the kid must spend a turn on `context show` and reading artifacts
  before starting. `context create --files` is stored as labels in `files_json`
  only — unlike `--artifact`, files are never bundled read-only into the pack, so
  a pack is not self-contained across harnesses/worktrees.

## What Changes

- **Auto-attach by default (opt-out).** In `send_message` (`task.assign` only) and
  `fanout_tasks`, when no `--fork` is given, resolve in order: (1) the active run's
  request pack (`ledger.active_request_pack`, already fetched in fanout), else
  (2) the sender's `sessions.last_context_pack_id` via existing `resolve_fork_pack`.
  A hit attaches exactly as explicit `--fork` does today; no hit proceeds packless
  (no new error, backward compatible). New `--no-context` on `send`/`fanout`
  suppresses auto-attach. Explicit `--fork` always wins.
- **Per-slice packs.** `fanout --fork` becomes repeatable: one value = shared pack
  for all slices (unchanged behaviour); N values = positional 1:1 with
  `--slice`/`--count` order. Threaded as `fork_refs: list[str] | None` through
  `fanout_tasks` (single `fork_ref` kept as the shared case); each slice row and its
  `swarm_tasks.context_pack_id` (via `sync_tasks_on_fanout`) gets its own pack.
  Count mismatch with slice count → `FORK_COUNT_MISMATCH`, rejected inside the
  existing fanout transaction with zero slices/board post written. If finding #4
  (`--scope <glob>[:ro]`, `messages.slice_scope`) lands first, slice packs bind to
  scope order; this change does not depend on it (positional slices suffice).
- **Excerpt in the envelope.** One shared helper in `context_packs.py`
  (e.g. `pack_envelope_lines(pack)`) renders `CONTEXT_PACK: <id> (<name>)` plus the
  summary truncated to a new `CONTEXT_EXCERPT_BYTES` (default 1536, in
  `__init__.py` beside `CONTEXT_PACK_LIMIT_BYTES = 8192`) with a
  `[… truncated; agent-bus context show <id>]` notice, used by both the fanout
  slice body and the `firewall.py` digest so the kid starts warm with zero extra
  turns. Full summary and bundled artifacts remain one `context show` away;
  excerpt never breaches the 4096-byte inline limit.
- **Self-contained packs.** `context create --files <paths…>` bundles files through
  the same validated read-only path as `--artifact` (`_bundle_file_readonly`,
  `0400`, copy-fallback), appended to `artifacts_json` alongside the existing
  `files_json` labels; a missing/unreadable file fails creation loudly instead of
  silently dropping. Pre-existing packs keep label-only `files_json` (no migration).
- **Project guard.** `resolve_fork_pack`'s bare `ctx_…` path currently returns a
  pack from any project. Explicit `--fork` for a pack in another project →
  `CONTEXT_PACK_PROJECT_MISMATCH` (exit 2, nothing dispatched); auto-attach silently
  skips a cross-project candidate instead of leaking it.
- **Measurable attach rate.** The `task.fanout` / assign audit record gains
  `context_pack_id`(s) and `context_source` (`explicit|auto-request|auto-last|none`),
  so pack-attached assigns vs total assigns (today 6/264) is queryable from the
  ledger without new tables.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `context-forking-and-resume` (from `context-pack-and-resume`): packs auto-attach
  to `task.assign`/`fanout` (opt-out `--no-context`), fanout accepts one pack per
  slice, a bounded summary excerpt rides the envelope, `--files` bundle read-only,
  and cross-project forks are rejected.
- `task-fanout` (from `sharded-fanout-and-cancel`): slices may carry distinct
  `context_pack_id`s; `FORK_COUNT_MISMATCH` aborts the batch atomically.

## Impact

- Modules: `src/agent_bus/context_packs.py` (excerpt helper, project guard, `--files`
  bundling), `src/agent_bus/messaging.py` (`send_message` auto-attach,
  `fanout_tasks(fork_refs=…)` per-slice `pack_id`/artifacts, audit fields),
  `src/agent_bus/firewall.py` (digest excerpt line), `src/agent_bus/cli.py`
  (repeatable `--fork`, `--no-context`), `src/agent_bus/__init__.py`
  (`CONTEXT_EXCERPT_BYTES`); `skills/agent-bus/SKILL.md` + `README.md`. Reuses
  `ledger.active_request_pack` / `sync_tasks_on_fanout` as-is.
- Storage: none. No new table or column — reuses `context_packs`,
  `messages.context_pack_id`, `swarm_tasks.context_pack_id`,
  `sessions.last_context_pack_id`.
- Compatibility: additive. Single `--fork`, packless dispatch, idempotent-retry
  replay, and wave/worktree fanouts behave as today; only the default gains a pack
  when one already exists, and `--fork` count must now match slice count when >1.
- Tests: extend `tests/test_context_and_resume.py` (auto-attach from request/last
  pack; `--no-context` suppresses; cross-project explicit rejected / auto skipped;
  excerpt truncated within inline limit; `--files` bundled `0400`, missing file
  fails) and `tests/test_fanout_and_cancel.py` (per-slice packs land on the right
  slice rows/`swarm_tasks`; mismatch → `FORK_COUNT_MISMATCH` with zero rows;
  single shared `--fork` regression; wave-path regression).
- Out of scope: generating pack content (no repo crawling/ranking — the leader
  still authors summary + files once; the bus slices and delivers them);
  in-harness spawners the bus does not mediate (pi/claude/agy native kids —
  findings #1–#5); scope declaration/dedupe itself (finding #4, this change only
  binds packs to its slices); pack TTL/GC and the 8192-byte summary cap;
  `compact-on-result` interplay (orthogonal post-result action).
- Expected effect (audit estimate, not a promise): the duplicated first-reads
  behind the 216k ctx/call median shrink to one `context create` per fanout plus
  a ≤1536-byte excerpt per slice; success is measured by the new audit
  `context_source` attach rate, not headline event totals.
