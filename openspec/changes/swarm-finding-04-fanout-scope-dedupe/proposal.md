# Proposal

## Why

Swarm token audit finding #4 (`/tmp/swarm-findings-table.md`): overlapping/redundant
fanout siblings dominate spend — agy family `645673d6` spent 1.78B events, 96% in 24
children, with seven `auth-*` siblings each running 405–676 calls on one decomposition
(halving that redundancy alone ≈ 800M events); Claude spawned 154 `ecc:gan-planner`
calls → 78 planner kids in one parent; pi spawned `inspector` 2,488/3,618 times.
The bus's own fanout is not immune: `sharded-fanout-and-cancel` made dispatch atomic
and checks glob overlap only on the `--wave --worktree-per-slice` path
(`waves.prepare_wave_fanout` → `SLICE_OVERLAP`), but plain
`fanout_tasks` (`src/agent_bus/messaging.py`) accepts arbitrary `--slice` labels or a
bare `--count` with no declared scope and no dedupe across fanouts — nothing stops
issuing the same decomposition twice to the same target.

## What Changes

- Require a declared scope per slice on multi-slice fanouts: new repeatable
  `--scope <glob>[:ro]` flag on `agent-bus fanout`, parallel 1:1 with `--slice`,
  threaded through `fanout_tasks(..., scopes=...)` in `messaging.py`. A scope is a
  file glob (default read-write) or the same glob/label suffixed `:ro` for read-only
  research/inspection slices. `--count > 1` without scopes is rejected
  (`SCOPE_REQUIRED`); `--count 1` / single slice is exempt. Mismatched
  scope/slice counts are rejected (`SCOPE_COUNT_MISMATCH`) before any row is written.
- Enforce disjoint write scopes inside the existing fanout transaction, reusing
  `leases.patterns_conflict("glob", a, b)`: two read-write slices whose scopes
  overlap are rejected atomically with `SLICE_OVERLAP` (zero slices, zero board post),
  lifting the wave-only check to every fanout. Read-only slices may overlap anything;
  exact duplicate scope+fingerprint (below) is still deduped. The wave/worktree path
  keeps its existing check and behaviour (no double error).
- Hash-dedupe tasks across fanouts: per-slice fingerprint =
  `sha256(project | to_target | normalized subject | normalized scope | mode)`
  (subject normalized by stripping the `[i/N: …]` slice suffix `fanout_tasks`
  appends). Before inserting, look up open (`queued`/`claimed`/`delivered`) slices
  in the same project with the same fingerprint; a hit rejects the whole batch with
  `DUPLICATE_TASK` naming the existing `fanout_id`/message id — the caller cancels
  or awaits the prior fanout instead of re-issuing it. Terminal slices never block
  a legit re-run. This complements, and does not replace, `--idempotency-key`
  (same-caller retry replay) in `sharded-fanout-and-cancel`.
- Persist scope: add `messages.slice_scope TEXT` via the same table-rebuild
  migration seam as `sharded-fanout-and-cancel` (`db.py`), set per slice, shown in
  the fanout board post body next to `SLICES:`; the `task.fanout` audit record gains
  `scopes` and dedupe-hit fields so the swarm ledger can measure redundancy removed.
- Keep the existing 1-implementer + verifier pattern as the cheap default:
  `--verifier` is unchanged and recommended in help text; no new flag for it.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `task-fanout` (from `sharded-fanout-and-cancel`): multi-slice fanouts must declare
  disjoint per-slice scopes, and exact-duplicate slices against still-open fanouts
  are rejected with `DUPLICATE_TASK`.

## Impact

- Modules: `src/agent_bus/messaging.py` (`fanout_tasks` validation + fingerprint
  lookup inside its transaction, before board/slice inserts),
  `src/agent_bus/cli.py` (`--scope`, help text), `src/agent_bus/db.py`
  (`slice_scope` migration), `src/agent_bus/leases.py` reused as-is
  (`patterns_conflict`); `skills/agent-bus/SKILL.md` + `README.md` updated.
- Storage: additive `messages.slice_scope` column; no existing column changes.
- Compatibility: breaking only for `--count > 1` scope-less fanouts (now rejected
  with a named error) and for exact-duplicate re-issues against open fanouts;
  single-slice, idempotent-retry, and wave/worktree fanouts are unchanged.
  Callers with legitimately identical parallel reads use distinct `:ro` scopes.
- Tests: extend `tests/test_fanout_and_cancel.py` (or a sibling
  `test_fanout_scope_dedupe.py`): overlapping write scopes rejected atomically;
  `:ro` overlap allowed; duplicate fingerprint vs open slice → `DUPLICATE_TASK`
  with prior `fanout_id`; same task allowed after prior slice is terminal;
  `--count 2` without scopes → `SCOPE_REQUIRED`; wave-path regression unchanged.
- Out of scope: in-harness spawners the bus does not mediate (pi
  `extensions/subagent`, Claude/agy native swarm/planner kids — findings #2/#3/#5
  cover budgets, child logging, and model tiering there); semantic/embedding
  near-duplicate detection (exact normalized hash only); context-pack attachment
  per slice (finding #7; `--fork`/`context_pack_id` already exists).
