# Proposal

## Why

Swarm token audit finding #10 (`/tmp/swarm-findings-table.md`): pi spool
writes almost never became turns — 825 spool delivery lines (330 normal
notices to listen-normal sessions) but exactly **1** injected wake-turn
(0.09M events) across 102 logs, because subagents default `listen=off`.
Historical cost is ~zero. The latent risk is accidental enablement: one
standalone wake on a long session costs a full-context turn (audit median
≈70k events; median swarm session 389 turns, finding #6), and spool mail
arrives continuously whether or not anyone is listening.

Today `listen=off` for pi subagents is a default, not a guardrail. Every
enable path in `adapters/pi/index.ts` can flip a subagent on:

- `session_start` (`index.ts:438-449`): `AGENT_BUS_LISTEN=normal|all`
  wins over the `isSubagent` (`AGENT_BUS_SUBAGENT=1` or `!ctx.hasUI`)
  default, even when no role override accompanies it — an env leak from a
  listening parent/host process registers the child `role=subagent,
  listen=normal` (`index.ts:464-465`) and starts the watcher.
- `refreshListenState` (`index.ts:106-115`): unconditionally adopts
  whatever `listen_mode` the DB row holds (e.g. a CLI
  `agent-bus listen normal` flip), checked on every flush
  (`index.ts:139-141`).
- `/bus-listen` (`index.ts:696-719`): accepts `normal|all` with no
  subagent check and starts spool watching immediately.
- `startSpoolWatching` (`index.ts:375-383`) checks only
  `listenMode !== "off"` — no final choke-point guard.

## What Changes

Pi adapter only (`adapters/pi/index.ts`). No bus-core, spool, or other
harness changes (findings #11/#12 cover claude/agy wakes).

- **Subagent pin (captured once at `session_start`).** Compute
  `pinnedOff`: true when the session is a subagent (`AGENT_BUS_SUBAGENT=1`
  or `!ctx.hasUI`) *without* a deliberate paired override. The paired
  override already sanctioned by `isolate-subagent-registration` —
  explicit `AGENT_BUS_LISTEN` **and** explicit `AGENT_BUS_ROLE` naming a
  non-subagent role (e.g. `worker`) — is preserved unchanged, as is an
  explicit `AGENT_BUS_MODE=subagent-host` at start. An unpaired
  `AGENT_BUS_LISTEN` leak on a subagent session is ignored: register
  `role=subagent, listen=off`, no watcher.
- **Pin enforced at all three enable paths:**
  - `refreshListenState`: never adopt `listen_mode != off` from the DB
    while pinned (still adopt `off`).
  - `/bus-listen normal|all`: refuse with a warning notify while pinned;
    `/bus-listen off` always allowed.
  - `startSpoolWatching`: early-return while pinned (choke point, so no
    future caller can bypass the pin).
  - Escape hatch is deliberate, never accidental: restart the session
    with the paired `AGENT_BUS_LISTEN` + `AGENT_BUS_ROLE=worker` env, or
    `AGENT_BUS_MODE=subagent-host`.
- **Long-session piggyback.** Add an adapter-local `agent_start` counter
  (reset at `session_start`). Past a named constant threshold (proposed
  initial default: 100 turns in one pi process lifetime — a proposal
  default to tune at apply time, not an audit-derived value), non-urgent
  deliveries use `triggerTurn: false` so spool mail piggybacks on the
  next real turn instead of spawning a standalone ~70k-event turn.
  Urgent/steer delivery is unchanged. No new config surface.
- **Preserved behaviour:** the `subagent-host` queue-wake exception
  (`index.ts:140-141,160-166`), spool writes/targeting on the bus side
  (pinned sessions still accumulate readable inbox mail; only live
  injection is gated), compact/model `post_action` handling, and the
  explicit paired-override spec scenario.

## Capabilities

### New Capabilities
- `pi-listen-off-guardrail`: pi subagents cannot be flipped to
  listen-on by env leak, DB refresh, or `/bus-listen`; long pi sessions
  piggyback non-urgent wakes instead of spawning standalone turns.

### Modified Capabilities
- None existing. `isolate-subagent-registration` scenarios are preserved
  verbatim, including the explicit `AGENT_BUS_LISTEN` +
  `AGENT_BUS_ROLE=worker` override.

## Impact

- Module: `adapters/pi/index.ts` only (`listenMode` init/`session_start`,
  `refreshListenState`, `startSpoolWatching`, `/bus-listen`, plus the
  `agent_start` counter + delivery trigger in `flushDeliveries`).
  `src/agent_bus/messaging.py:set_listen_mode` deliberately unchanged —
  an operator CLI flip on its own session is deliberate; the pi pin stops
  a *subagent pi process* from adopting it. Bus-core rejection for
  `role=subagent` rows is a possible follow-up, out of scope here
  (would affect agy/claude deliberate flips).
- Tests (`tests/test_subagent_isolation.py` pi-driver cases): non-UI +
  unpaired `AGENT_BUS_LISTEN=normal` → `subagent/off`, no watcher;
  `AGENT_BUS_SUBAGENT=1` + unpaired listen → `off`; DB flip to `normal`
  on a pinned session → stays `off`, no delivery turn; `/bus-listen
  normal` on pinned session → refused, stays `off`; paired
  `LISTEN=normal`+`ROLE=worker` → `worker/normal` still listens
  (existing case unchanged); past-threshold normal spool mail →
  `triggerTurn:false`, urgent mail → still steer/`triggerTurn:true`.
- Known limit (shortcut): the turn counter is process-local and resets
  on restart/resume, so a resumed long session counts from zero until
  the next apply-time review; upgrade path is a persisted turn/context
  count from whoami if resume behaviour matters.
- Out of scope: claude digest gating (#11), agy waiter/Stop-hook (#12),
  `leader.changed` flap dedupe (#13), wake-cost accounting (#2/#8),
  any change to spool targeting in `spool.py`.
