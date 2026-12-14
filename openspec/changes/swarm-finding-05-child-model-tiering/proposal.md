# Proposal

## Why

Swarm token audit finding #5 (`/tmp/swarm-findings-table.md`): the premium model tier is
used for children by default, at a measured 10-40x $/M spread (pi: $0.009-0.032 free/flash
vs $0.117-0.40 paid). Pi agents mostly run `muse-ember-1.1:max` including worker/inspector;
Claude kids mostly ran opus despite defs saying researcher=haiku, worker/reviewer=sonnet.

Two existing changes do not cover this, and this proposal extends rather than replaces them:

- `model-quota-routing` tags already-registered Sessions with an optional `--model`
  (`register_session`, `messaging.py:283-305`) and filters Role Queue claims by
  `--require-model <exact_or_prefix*>`, plus `paused_quota` exclusion and `handoff-task`.
  That routes work to *named peers that claim queue tasks*. Harness-spawned children
  (`role=subagent`, `listen=off`, pi `--no-session`, native Claude Task kids) never claim,
  so routing metadata never reaches them.
- `pi-fleet-model-switch` can centrally set a live pi Session's model (`desired_model` +
  spool `set_model`, idle-gated `applyPendingModel` at `adapters/pi/index.ts:266-299`),
  but `check_model_switch_target` hard-rejects `role=subagent` (`firewall.py:160-164`) and
  every target must be a live registered Session. A short-lived child's tier must be chosen
  at spawn, before its first turn — a post-registration spool switch races turn one.

The actual spawn points inherit premium silently. Pi: the subagent spawner falls back to
the *parent's* model and thinking level when an agent def pins none
(`~/.pi/agent/extensions/subagent/index.ts:391-396`, dispatch defaults from parent
`ctx.model`), and 10 pi agent defs pin `meta/muse-ember-1.1:max` outright (worker,
inspector, reviewer-tier1, ...). Claude: defs on disk are already right (researcher=haiku,
worker/reviewer/inspector=sonnet) yet kids ran opus, so an invocation-level override beats
the def; the bus-owned path is no better — headless `_spawn` passes no `--model` at all
(`headless.py:82-89`), inheriting the session default.

## What Changes

Spawn-time tiering for children only. Parents/orchestrators keep their configured model;
nothing here retargets a live peer Session.

- **Tier rule:** a child with no explicit per-spawn model runs the cheap/fast tier for its
  harness with thinking/effort capped at medium (`THINKING_LEVELS`, `firewall.py:132`).
  Cheap reads first, mechanical gates second, implementation third:
  researcher/inspector/reviewer-tier1/housekeeper -> cheap tier; worker/debugger ->
  mid tier (sonnet class, not the free floor, so code quality does not regress);
  planner/architect/arbiter/gap-closer/reviewer-tier2 keep their def tier when spawned
  as deciders, not as default children. An explicit per-spawn model always wins and is
  the opt-in premium path. Model refs reuse `<provider>/<id>[:thinking]` validated by the
  existing `validate_model_switch_ref` (`firewall.py:144-154`); no pricing table is kept —
  tier is a configured slug per harness, chosen from models the registry/auth already has.
- **Pi spawner (primary enforcement, outside this repo):** the dispatch-default fallback
  stops inheriting the parent's model/thinkingLevel; it falls back to a configured
  child-tier default (spawner config / `AGENT_BUS_CHILD_MODEL`), thinking clamped to
  <= medium. Launch args (`--model`, `--thinking`) set the tier before turn one — no
  spool race. An agent def's pinned `model:` still wins over the fallback, so defs are
  retargeted to their tier via the existing `~/.pi/agent/agents/retarget_models.py`
  (dry-run by default, JSONL-logged): off `muse-ember-1.1:max` for worker/inspector/
  reviewer-tier1 etc., `:max` suffixes dropped or clamped to `:medium`.
- **Claude (defs already correct; fix the override):** no def changes except capping
  `effort: high` to medium/low on cheap-tier roles. Bus-owned enforcement lands in-repo:
  headless `_spawn` gains an explicit `--model` from worker config (today only smuggled
  via `extra_args`), defaulting to the mid/cheap tier per role. Native Task kids cannot be
  forced by the bus; the contract is "spawn with no model override so the def wins", and
  violation is visible in reported child model (see Verification), not silently absorbed.
- **Escalate only on failure:** a child returning `blocked`/`failed`, or breaching its
  budget (finding #2, separate change), is respawned *fresh* one tier up (cheap -> mid ->
  premium def), thinking cap raised only then. At most one escalation per task by default;
  a second failure returns to the parent as a blocker. No mid-flight `setModel` on
  children: `check_model_switch_target` keeps rejecting `role=subagent` for fleet switch.
- **Reuse, not new routing:** queue-routed work pins tier with the existing
  `--require-model <prefix*>` from `model-quota-routing` (e.g. a haiku/flash prefix), and
  `paused_quota`/`handoff-task` stay the quota escape hatch. No new message fields, no
  schema change. The tier slug is spawner/parent-process config, never taken from an
  untrusted message body — same spending-authority rule as fleet switch.

## Capabilities

### New Capabilities
- `child-model-tiering`: spawn-time cheap-tier default with thinking cap for
  harness-spawned children, per-role tier map, and escalate-on-failure respawn.

### Modified Capabilities
- None functionally. `model-quota-routing` (`sessions.model`, `--require-model`,
  `paused_quota`) and `pi-fleet-model-switch` (desired-model spool, subagent rejection)
  are reused as-is; this change fills the spawn-time gap between them.

## Impact

- In-repo: `src/agent_bus/headless.py` (explicit `--model` in `_spawn`, worker config),
  `adapters/pi/index.ts` (no new switch path; the adapter already reports the live model
  at register, `index.ts:471-474`, and on `model_select`, `index.ts:510-520` — that
  reporting is the audit trail), tier-clamp helper reusing `firewall.py` validators, and
  tests: thinking above medium is clamped/rejected for a child default, headless spawn
  carries `--model`, and an explicit per-spawn override passes through untouched.
- Outside this repo (explicit lanes, like findings #01/#03): pi subagent spawner fallback
  + thinking clamp, pi agent-def retargeting via `retarget_models.py`, Claude agent-def
  effort caps. This change cannot land from the repo alone.
- Verification: a fanout fixture's children report the cheap/mid-tier model at <= medium
  in their usage records (finding #03's ledger, separate change), and a def pinning
  `:max`/premium without an explicit override is caught by the clamp test. If native
  Claude kids still report opus, that is a spawner-side override bug, surfaced by the
  report — not papered over by bus-side switching.
- Risk: cheap-tier quality/availability regression on worker tasks — mitigated by the
  mid tier for implementers and escalate-on-failure. A missing/unauthed cheap model must
  fail loud (`MODEL_NOT_FOUND`/`NO_AUTH`, as fleet switch already does), never silently
  fall back to the parent's premium model — that fallback is the bug being removed.
- Out of scope: live-switching subagents via fleet model-switch; changing parent/
  orchestrator session models; per-child lifetime budgets (finding #2) and child usage
  logging (finding #3, consumed here for verification only); maintaining a $/M price
  table; unifying pi/claude/agy spawners.
