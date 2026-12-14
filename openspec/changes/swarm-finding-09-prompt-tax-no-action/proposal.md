# Proposal

## Why

Swarm token audit finding #9: the per-child prompt tax — the input/context a
child starts with before doing any work — is negligible, so we will
deliberately **not** optimise it.

- Agy: child first-call input median 17,781 tokens (roots 14,209), × 111
  kids ≈ 2M fresh tokens in total.
- Claude: per-kid `cacheCreate` median 273k looks large, but it is lifetime
  context *growth* over the child's life, not the starting prompt tax.
- Measured impact: ~0.1% of swarm spend. Even halving every starting prompt
  would save ~0.05% — below noise next to findings #1/#2/#6 (subagent return
  size, unbounded child lifetime, orchestrator sessions that never reset),
  which are orders of magnitude larger.

Optimising prompt tax would spend behaviour-changing effort (trimmed system
prompts, shared-prompt caching, per-child prompt budgets) on a rounding
error, and risks degrading instruction quality for children. The correct
allocation is to spend that effort on #1/#2/#6 instead.

## What Changes

- None. This is a recorded no-action decision: no code, config, schema,
  spawner, prompt, or documentation-of-behaviour changes.
- Explicit non-goals (do not do these under finding #9):
  - No trimming/minifying of child system prompts or skill lists.
  - No shared/cached-prompt infrastructure to dedupe starting prompts.
  - No per-child prompt-size budget or first-call input cap in any spawner.
  - No context-pack work justified by prompt tax. Context packs (#7) stand
    or fall on duplicated re-reads across siblings, not on prompt tax.
- Existing usage logs are sufficient to re-measure this finding; no new
  instrumentation is added for it.

### Revisit triggers

Reopen this decision and re-measure first-call input (median per child,
per harness) if any of these becomes true:

- Median first-call input exceeds 50k tokens for children on any harness
  (vs. 17,781 measured for agy children).
- Prompt tax rises above ~1% of total fresh (`fresh + output`) spend over a
  representative audit window (vs. ~0.1% measured).
- A harness changes its starting-prompt composition materially (e.g. much
  larger injected instruction/skill context by default), or fanout scale
  grows enough that prompt tax becomes a material absolute cost.
- Cache-write pricing/structure changes such that starting-prompt writes
  dominate the billable (fresh) spend rather than cache reads.

Until a trigger fires, "prompt tax is negligible — ignore it" is the
standing answer for this finding.

## Capabilities

### New Capabilities
- None.

### Modified Capabilities
- None.

## Impact

- Modules: none.
- Storage: none.
- Behaviour: none. Children keep starting with their current prompts.
- Effort: redirected to findings #1 (return caps), #2 (child lifetime
  budgets), and #6 (session hygiene), per the audit priority order.
- Out of scope: findings #1–#8 and #10–#16, each handled (or likewise
  deliberately not handled) by its own change.
