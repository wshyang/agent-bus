# Specify the board snapshot read set
Type: grilling
Status: resolved
Blocked by: none
Phase: 1

## Question
Per [Decide TUI board views](22-tui-board-views.md): which read commands make one TUI/console snapshot (board, peers/status, leader.status, lease.list, context.list, tasks.list, stalls/escalations), and how many requests per 1 s poll are acceptable in managed mode?

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2.

Options weighed: A compose existing reads (status, leader.status, lease.list, tasks.list, context.list, board pages); B one read returning one snapshot; C B plus audit-based change detection (optimisation only); D tiered poll (1 s status/board/leader, 10 s the rest).

Measured (managed daemon with helper attestation, darwin-arm64, n=20): one RPC ~150-200 ms; seven sequential reads 1066-1275 ms, parallel 842-871 ms. So A and D overrun a 1 s tick; reaching the newest 100 posts needs a walk of 20-post oldest-first pages (messaging.ts:157,174). An owner caller is refused by `board` ("session required", messaging.ts:98).

Attacks that landed on the B draft: the draft payload fails the strict render schema (render.ts:74, `unrecognized_keys`); a new view scope cannot pass both modes (`grant.view` is managed-only, service.ts:100); Ink and the live poll are phase 2+ (proposal.md:18, roadmap :13,15), so phase 1 has no tick to test; frozen-reads amendment has precedent (describe, wait: 9d946dd, 9770a14), not an open question.

Locked (B, amended):
- Read set: one read, `board-snapshot`, owned by `builtin:views` (not kernel), access read, no mcp flag. It disappears with `-builtin:views` / `--no-extensions`. `ViewDef.reads` = ["board-snapshot"]. Amend `FROZEN_READS` per the describe/wait precedent; D10 amendment owed.
- Payload: `{now, snapshot}`, `snapshot` exactly the render.ts:74 schema. Mono deadlines (leader, leases) converted in the handler to `now + (expires - mono)`. Peer rows carry `stopped` and `inc`; leader row carries `inc`. Posts newest 100; packs ids + manifest name/kind, at most 50, no verifyPack per call. No run/unread/overdue/blockers/unfilled fields (renderer uses stalls, progress, peer count only, render.ts:499).
- Identity: default scopes (owner, session). No `requiredPeer`; provenance relative to the caller's peer when one exists, else `attested`/`unverified`. Live-poller identity (session heartbeat side effect, see 36) goes to the phase-2 Ink lane (39).
- Budget: phase 1 asserts exactly one read per dump, zero wait, zero describe in the loop. The 1 s poll contract (at most 1 RPC per tick, hard cap 2 incl. one retry, at most 1 in flight, `busy` = skipped frame) is recorded for the phase-2 Ink lane.
- 7.1 acceptance: read-set test written first; `snapshot.parse(handler output)` succeeds for owner and session profiles; 120-post / 60-pack fixture asserts the 100 / 50 bounds; one read per dump.
- 7.3 acceptance: `board --dump-frame WxH --view <name>` frames compared across modes with `now` injected and ids normalised (raw snapshots differ across modes).
- 7.4: CLI.md wording for --view and determinism after 7.3.

Residual risks: timings from one machine; builtin-owned snapshot reading kernel state is plausible, not executed; session-profile dumps still rewrite `seen` (throttled by 36's fix).

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- Name is `board-snapshot` (hyphen). A dotted `board.*` action turns `board` into a CLI group (commands.ts:27-33,85) and breaks `bus board --dump-frame` with "subcommand required" (verified in memory). Registration: def plus handler import in registry.ts (load.ts:391 derives names from staticDefs), `builtin:views` entry in BUILTIN_CAPABILITIES (ext/context.ts:534), FROZEN_FORMS and FROZEN_READS amended; FROZEN_GROUPS unchanged.
- Byte budget: output JSON < 200000 bytes (service cap service.ts:670, tighter than wire 220 KB). Posts newest-first, each body cut to 2048 chars, stop before 150000 encoded bytes. 7.1 fixture adds 100 posts with 60 KB bodies; dump must still succeed.
- 7.3: in managed mode send one warm-up read after daemon start before the compared dump (first managed request runs and persists daemonRestart, service.ts:533-545).
