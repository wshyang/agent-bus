# Proposal

## Why

Swarm token audit finding #13 (`/tmp/swarm-findings-table.md`): leader-election
flaps wake peers urgently — `leader.changed` urgent ×36, duplicate
"Master changed" subjects ×11 (×2 variants), 36 `leader.changed` spool lines
to listen-normal pi sessions. Urgent delivery is a mid-turn steer in pi, so
every flap buys each peer a full-context re-orientation turn (~70k events at
audit median session context, finding #6) plus possible rework against a
master who may already have changed again.

Responsible chain today — no dedupe or coalescing anywhere:

- `src/agent_bus/leader.py:123-186` `_broadcast_leader_changed`: every
  takeover in `claim_leader` (dead PID / expired TTL / offline / force,
  `leader.py:439`) inserts a **fresh** `leader.changed` row per peer at
  hardcoded priority `'urgent'` (`leader.py:164`, subject `leader.py:144`)
  and appends a spool wake. Nothing checks for an existing unacked
  `leader.changed` for that peer, so a holder ping-ponging (or repeated
  failing claims) mints N rows/peers that all say successively staler epochs.
- `src/agent_bus/spool.py:285`: `interrupt = (priority == "urgent")` — the
  urgent INSERT therefore always produces an interrupt spool record.
  `leader.changed` is also in `URGENT_DEFAULT_KINDS`
  (`src/agent_bus/__init__.py:60-62`), so the generic send path defaults it
  urgent too (`firewall.py:46-49`).
- `adapters/pi/index.ts:199-203,183`: `rec.interrupt || priority=="urgent"`
  flushes immediately as `deliverAs:"steer"` mid-turn (contract at
  `index.ts:13-15`). Its `seenIds` dedupe (`index.ts:193-194`) keys on
  message id, and every flap has a new id — useless against flaps.
  Claude (`bus_monitor.py:265`) and opencode (`index.js:232`) wake on the
  same `interrupt||urgent` spool fields, so they inherit the steer.

A `leader.changed` notice is never itself task-blocking: epoch fencing
(`verify_leader_epoch`, `leader.py:94-119`) rejects stale-master operations
regardless of when a peer reads the notice, and the new master adopts open
waves/mail at takeover (`leader.py:341-411`). Blocking items discovered
during adoption (`blocker`/`decision.needed`/`task.cancel`) keep their own
urgent priority. So this kind needs exactly one coalesced, latest-wins
digest per peer — not a steer per flap.

## What Changes

Notification layer only. Election, TTL, epoch monotonicity, and adoption
are unchanged — flaps may still occur; they stop costing steer turns.

- **Emit normal, not urgent** (`leader.py:_broadcast_leader_changed`):
  insert `priority='normal'`; remove `"leader.changed"` from
  `URGENT_DEFAULT_KINDS` (`__init__.py:60-62`) so any other emitter gets
  the same default. Spool `interrupt` (`spool.py:285`) then derives
  `false` automatically: pi takes its existing normal path (1.5s coalesced
  `followUp` digest at turn-end, `index.ts:14,183`), claude/opencode spool
  consumers likewise stop interrupting. No `spool.py` change.
- **Latest-wins dedupe at emission**, per peer, keyed on
  (project, peer, kind=`leader.changed`, `state='queued'`):
  - Existing queued row with the **same holder+epoch** → true duplicate:
    skip insert and spool entirely.
  - Existing queued row with an **older epoch** (flap moved on before the
    peer consumed it) → UPDATE in place (`subject`, `body`, `leader_epoch`,
    `created_at`, priority normal; id/thread/state preserved) and append
    one fresh spool wake for the peer. One pending row per peer, always
    naming the current master; consumed (`delivered`/`acked`) rows are
    never rewritten — those cases insert a new normal row as today.
  - Recipients unchanged (all live non-holder peers, `leader.py:137-140`);
    `notified_sessions` includes a peer exactly when a row was inserted or
    updated+spooled, excludes true-duplicate skips. Subject/body format
    unchanged. No schema change (`leader_epoch`, state CHECK, and
    `idx_messages_kind_state` already support this).
- **Pi adapter guard** (`adapters/pi/index.ts` `scheduleDelivery`): a
  `leader.changed` spool record never takes the steer branch, even if a
  legacy/other-emitter record arrives `interrupt||urgent` — it falls
  through to the coalesced `followUp` path. Also key `seenIds` on
  `id@created_at` instead of bare `id`, so the respool of an updated-in-place
  row (same id, bumped `created_at`) re-schedules a digest fetch instead of
  being suppressed as seen; exact re-reads still dedupe. Digest content is
  fetched from the inbox at flush (`index.ts:143-157`), so the peer sees
  the latest master either way.

Non-goals: no takeover debounce/delay (a flapping project must still get a
live master and monotonic epochs immediately), no TTL/liveness/`force`
changes, no removal of `leader.changed` from the kind vocabulary, no
changes to `blocker`/`decision.needed`/`task.cancel` urgency, no
claude/opencode adapter edits (they inherit `interrupt=false`).

## Capabilities

### New Capabilities
- `leader-change-flap-dedupe`: takeover broadcasts are `normal` priority,
  coalesced latest-wins per peer while unacked, and delivered as turn-end
  digests — never mid-turn steers.

### Modified Capabilities
- None existing. First-claim (epoch 1, no broadcast) and epoch fencing /
  `STALE_EPOCH` behaviour are preserved verbatim.

## Impact

- Modules: `src/agent_bus/leader.py` (`_broadcast_leader_changed` insert →
  dedupe/update-or-insert at normal priority), `src/agent_bus/__init__.py`
  (`URGENT_DEFAULT_KINDS`), `adapters/pi/index.ts` (`scheduleDelivery`
  kind guard + seen key). `messaging.py`/`spool.py`/claude/opencode
  unchanged — `wait_for_messages` coalescing already handles normal mail.
- Storage: none. Unconsumed flap bursts collapse from N rows+spool lines
  per peer to 1 (audit baseline: 36 urgent events, 11 duplicate subjects).
- Tests: `tests/test_leader_failover.py:139-143` flips — worker receives
  `leader.changed` at normal priority (fetch without `urgent_only`),
  spool record has `interrupt=false`, `notified_sessions` still lists the
  worker. New cases: two rapid takeovers before the peer reads → exactly
  one queued `leader.changed` row naming the latest holder/epoch;
  re-broadcast of same holder+epoch → still one row, peer absent from
  `notified_sessions`; after the peer acks, the next takeover inserts a
  fresh row; pi-driver case — urgent-flagged `leader.changed` spool
  record delivers `followUp`, not `steer`, and same-id/newer-`created_at`
  respool is not seen-suppressed. Existing fencing/adoption cases pass
  unchanged.
- Out of scope: findings #10–#12 (other wake paths), wake-cost accounting
  (#2/#8), and election-flap root causes (holder churn itself).
