# Proposal

## Why

Swarm token audit finding #16 (`/tmp/swarm-findings-table.md`): dead or
failed spawns are negligible in token terms, so we deliberately **take no
token action on them**.

- Claude: 8/171 kids empty (4.7%) — 1 turn, 0 tokens each, so no context
  was ever billed for them.
- Agy: 76/13,017 calls failed (0.58%) — failed calls recorded no spend.

Measured token impact is ~zero. The only real cost of a dead spawn is
**latency**: the wall-clock spent discovering the child is empty (or the
call failed) before the work is respawned or reported. That is a
reliability/latency concern, not a token one, and it is orders of
magnitude below findings #1–#3 (verbatim subagent returns, unbounded
child lifetimes, unlogged pi children) in the audit priority order.

Adding spawn preflight checks, empty-child detectors, or retry budgets
justified by tokens would spend behaviour-changing effort on a rounding
error. Existing usage logs already show these failures are token-free.

## What Changes

- None. No code, config, schema, spawner, or behaviour changes. This
  change records a no-action decision for tokens only.
- Latency-only note: if dead spawns ever become a user-visible delay,
  fix them under a separate latency/reliability change — do not frame
  or fund that work from this token finding, and do not let a fix here
  justify retry storms (retrying a token-free failure is still free of
  tokens, but must stay bounded in wall-clock).
- Explicit non-goals (do not do these under finding #16):
  - No spawn validation/preflight or empty-child detection for tokens.
  - No retry/backoff/budget policy in any spawner justified by tokens.
  - No new telemetry for dead/failed spawns; existing logs suffice.

### Revisit triggers

Reopen and re-measure (token spend attributed to empty/failed attempts,
per harness) if any trigger fires:

- Dead/failed-attributed spend exceeds ~1% of fresh (`fresh + output`)
  spend over a representative audit window (vs. ~0 measured), mirroring
  the #9 negligible-cost bar.
- Empty claude kids rise materially above 8/171, or agy failures above
  76/13,017, *sustained and no longer token-free*.
- Failures stop being 1-turn/0-token: partial turns before failure start
  billing real context (material median context per failed call/child).
- A harness starts charging for a failed attempt (prompt/cacheWrite on
  first call) even when the child ends up empty.
- Dead-spawn detection latency becomes dominant wall-clock in fanouts —
  reopen as a latency/reliability change, not a token change.

Until a trigger fires, "dead/failed spawns cost ~zero tokens (latency
only) — no token action" is the standing answer for this finding.

## Capabilities

### New Capabilities
- None.

### Modified Capabilities
- None.

## Impact

- Modules: none. Storage: none. Behaviour: none.
- Effort: redirected to findings #1 (return caps) + #3 (child logging),
  #2 (child budgets), per the audit priority order.
- Out of scope: findings #1–#15, each handled (or likewise deliberately
  not handled) by its own change.
