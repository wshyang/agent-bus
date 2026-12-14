# Proposal

## Why

Swarm token audit finding #15 (`/tmp/swarm-findings-table.md`): cross-harness
bus traffic itself is cheap, so we deliberately **take no action on bus size**.

- 264 `task.assign` × ~1.6KB avg body ≈ 0.42MB total.
- 271 `task.result` × ~2.3KB avg body ≈ 0.62MB total.
- 710 notices total (queued/board mail, findings #14 — by design never or
  rarely injected as turns).

Contrast finding #1: a single in-harness subagent return is median 593KB
(mean 876KB) — roughly 370 assigns or 380 results in one message. The token
cost in this swarm comes from in-harness fanout (return size #1, child
lifetime #2, unlogged pi children #3, redundant siblings #4) and from what a
wake turn re-reads (#6, #10–#13), not from moving ~1–2KB bus envelopes.

Optimising bus bytes (compression, envelope slimming, batching, size caps)
would spend behaviour-changing effort on a rounding error and risks making
the cheap coordination layer slower or less inspectable. The positive
recommendation is the opposite: **coordination belongs on the bus rather
than in-harness fanout.** Cross-harness assigns/results via `agent-bus`
cost ~1–2KB of routing; the same work fanned out as in-harness subagents
risks #1–#5. Prefer bus direct/queue handoffs across harnesses, and reserve
in-harness subagent fanout for genuinely intra-harness work.

## What Changes

- None. No code, config, schema, CLI, adapter, or documentation-of-behaviour
  changes. This change only records the no-action decision and its guardrails.
- Explicit non-goals: no bus-message compression or batching, no envelope/
  schema slimming for size, no new per-message byte/token budget, no limits
  on assign/result/notice counts.
- Standing guardrail (existing convention, unchanged): keep messages concise
  inline (assigns ≲4KB, `task.result` ≲8KB); pass large logs/diffs/briefs via
  `agent-bus stage-artifact` + `--artifact <path>`, never inline. A result
  should carry a verdict + artifact path, not the full payload (cf. #1).

### Revisit triggers

Reopen and re-measure bus traffic (avg/p95 body bytes and counts per kind,
per harness) if any trigger fires:

- Typical (`p95`) inline assign bodies exceed ~4KB, or `task.result` bodies
  exceed ~8KB, sustained — i.e. the existing inline guidance stops holding.
- Traffic grows ~10× the audited baseline (264 assigns / 271 results /
  710 notices per comparable window) *and* bus bytes approach ~1% of fresh
  (`fresh + output`) spend, mirroring the #9 negligible-cost bar.
- Senders start embedding full logs/diffs/returns inline instead of artifact
  paths — recreating finding #1 on the bus (KB bodies becoming MB bodies).
- A harness starts spending a model turn per bus notice by default
  (listen-on fanout), making per-message cost tokens/context, not bytes.
  That is a wake-cost problem (#10–#13), not a bus-size problem — route the
  reopened work there, not to envelope slimming.

Until a trigger fires, "bus traffic is cheap — leave it alone, route through
it" is the standing answer for this finding.

## Capabilities

### New Capabilities
- None.

### Modified Capabilities
- None.

## Impact

- Modules: none. Storage: none. Behaviour: none.
- Routing preference (non-code): cross-harness coordination via the bus;
  in-harness fanout only where a harness-native subagent is actually needed.
- Effort: redirected to findings #1 (return caps) + #3 (child logging),
  #2 (child budgets), #4/#5/#7 (fanout scope, model tiering, context packs),
  per the audit priority order.
- Out of scope: #1–#14 and #16, each handled (or likewise deliberately not
  handled) by its own change; wake/turn costs of bus mail are #10–#13.
