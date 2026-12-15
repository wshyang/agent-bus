# Reconcile session liveness with the stale-binding gate
Type: grilling
Status: resolved
Blocked by: none
Phase: 1

## Question
Does a verified request (including MCP wait) revive a session the stale-binding gate calls stale (cleanroom/src/service.ts:484), or must it re-register? See [Decide MCP tool surface](20-mcp-tool-surface.md), [Choose the managed-mode concurrency model](11-managed-concurrency.md), [Choose the delivery design](14-delivery-design.md).

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2. The gate is now cleanroom/src/service.ts:507-531 (the :484 line is gone).

Options weighed: A auto-revive any verified request, all kinds; B refuse all stale and re-register (re-register of an existing id is refused today, service.ts:107-108); C revive only if start verified; D hybrid by kind x sense with operator rebind and a `data.reason` field; Path C (below) record current behaviour and fix the persist block.

Attacks that landed on D: rebind with a new inc is out of scope (pre-empts the tombstone/resume decision and inventory I20/I21); `data.reason` changes the Fault envelope (common.ts:81-99) and is an oracle for unattested token holders; `session.revived`/`adapter.revived` audits are redundant (committed writes already audited) or add writes to the read path; "require fresh heartbeat after revive" is impossible (heartbeat is adapter-only, service.ts:382). New fact: the read path persists `seen` outside any transaction (service.ts:520-526 vs :763 `write || wait ? transaction : invoke()`), from a body read before the `ps` attest calls, so in standalone a concurrent CLI write can be overwritten (lost update; code-read, not reproduced).

Locked (Path C):
- Session kind (pull, incl. MCP and nested): any verified call revives a TTL-stale session. This is task 2.4 as shipped.
- Adapter kind: TTL-stale is refused except `heartbeat`, which revives.
- Stopped, unverified start (dead pid / pid reuse / incarnation change), unattested, legacy-zero start on non-recovery actions: refused "stale binding", code 2, no audit. No reason field.
- Tombstones stay unimplemented; `SESSION_TOMBSTONED` reserved for affirmative absence (spec ~:718-728). No rebind in phase 1.
- Ticket 20 constraint holds: MCP has no claim/leader/heartbeat tools, so revive gives MCP no workflow eligibility (see 37 for the claim exposure).
- 4.2 code change limited to the persist block service.ts:520-526: persist only when `at - me.seen >= 30000` (well under the 300000 TTL), inside `transaction(db, ...)`: re-read body, patch `seen` for that inc only, write.
- 4.2 tests (both modes where applicable): adapter TTL-refuse then heartbeat revives; second read within 30 s leaves `seen` unchanged; CLI session silent >5 min can claim; concurrent standalone write plus stale-session read loses nothing. Existing heartbeat/identity/recovery tests cover stopped, unattested, legacy-zero.

Residual risks: liveness `at` is wall-clock (Date.now) while leases are mono (2.2 PARTIAL); a reparented MCP relay fails self-or-descendant and reads as "stale binding"; lost-update fix unexecuted until 4.2 lands; tests could not run under the agent sandbox (ps lookup of foreign processes hidden).

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- STRUCK: "a concurrent CLI write can be overwritten (lost update)". Standalone `open()` takes dirLock (storage.ts:294-295) held until close (bin/bus.ts:329-332), including the ps attest; managed is one synchronous process. The transaction is defence-in-depth; the concurrency test is a regression test that passes before and after.
- Throttle order: compute `due = at - me.seen >= 30000` first, then set `me.seen = at`, then persist if due (today seen is set before the write, service.ts:520-521).
- Put the seen persist after the restart block; skip it if the restart ran (restart write already serialises seen, service.ts:540-543).
- UPDATE only, never INSERT OR REPLACE. The snapshot-only fixes at service.ts:499-505 (expires reset, lease filter, backfill) are not persisted on this path.
- The throttled persist runs on every verified session call, reads and writes, before the receipt lookup (service.ts:588), so replays keep seen.
