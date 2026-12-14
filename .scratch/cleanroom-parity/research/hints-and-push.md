# Hints consumer and push-delivery options (ticket 06)

Scope: read-only research. Paths are relative to `~/Downloads/agent-bus`. `CR` = `cleanroom/`. Spec text quoted from `CR/Agent-Bus-TypeScript-SPEC.md` (the "SPEC") and the openspec in `CR/Agent-Bus-TypeScript-Complete-OpenSpec.zip` (extracted to `$TMPDIR/cr`; cited as `openspec/<capability>/spec.md` and `design.md`, which live under `openspec/changes/greenfield-agent-bus-typescript/`).

## 1. Who is meant to consume `<root>/hints`

Finding: nothing in `CR/` reads the hints. The spec names the consumer: a per-session **waiter / adapter hint reader**, which is a notifier only. It is not a store and not a cursor.

Producer side, as built:
- `CR/src/domain.ts:358` calls `c.hint(p.id, ref)` for each recipient when `rank !== "low" && p.listen && !p.paused`. So low priority, listen-off and paused recipients never get a hint.
- `CR/src/service.ts:554-559` inserts into the `hint` table inside the business transaction (outbox pattern). `CR/src/storage.ts:43` is the schema. Its `sent` column is never set, because rows are DELETEd after the file append.
- `CR/src/service.ts:623-629`: `flush()` runs only after commit, and swallows errors because "durable hint remains".
- `CR/src/service.ts:410-431`: `flush()` takes up to 64 rows, appends `{v:1,id,seq}\n` to `hints/<hash(target)>` at mode 0600 with the directory at 0700, and DELETEs each row. If the file is over 65000 bytes it is truncated first, losing older hints (already logged in `assets/cleanroom-parity-gaps.md:66`).
- `CR/src/storage.ts:113,123` only allow-lists the `hints` dir in the root and validate it.
- `CR/tests/privacy.test.ts:72-92` is the only reader of the files. It checks the record contains the message id, no body, and size under 64 KB, and that a SIGKILL after commit (`AIR_TEST_FAULT=committed`) still yields a hint on the next write (`CR/tests/storage.test.ts:6-18` covers SQL rollback including hints).
- The outbox is replayed only on later writes. RELEASE.md says "Outbox replay is opportunistic on subsequent writes" and lists "hint cursor and recovery across all fault boundaries" as open acceptance work (`CR/RELEASE.md:34`).

Consumer side per spec:
- `openspec/operations-and-model-control/spec.md:91-93`: "A sleeping waiter SHALL hold no DB connection, ownership lock or executor slot; arm a hint reader, recheck durable authorized state through the current owner, and reconcile on reconnect or periodically within bounded policy after missed hints. Do not use a spool byte cursor as durable state or ACK."
- `openspec/messaging-and-board/spec.md:52`: "Spools SHALL be bounded wake hints, never the message store. Before marking anything for automatic delivery, the adapter SHALL recheck committed state, listen, filters, provenance, and current workflow applicability."
- `openspec/messaging-and-board/spec.md:66-73` (lost watch, spool replaced, retried notification): rebind or reconcile through the authorized bus service, and treat duplicate or partial hints as non-commands.
- `design.md` / SPEC:89: "Generate collision-resistant spool names from normalized session identifiers; adapters receive the resolved spool reference rather than compute a lossy filename. Pin a maximum event size, validate a versioned wake record... Partial lines survive until complete; truncation/replacement resets the cursor." The `v:1` record and `hash(target)` name implement this.
- SPEC:113 / `design.md:49`: "Use hook-local startup and reconciliation for watchers/waiters with core-owned atomic exclusivity... Never drain to unobserved stdout as delivery; SQLite remains authoritative."
- `openspec/sessions-and-adapters/spec.md:31,42-48`: adapters arm waiters locally with no model turn. Agy falls back to pull if a waiter cannot survive. Listen-off stops waiter work.

Adapters and packages today: there is no hint reader.
- `CR/adapters/sdk/host.ts:25-52` allows only the actions `inbox, heartbeat, status, ack, send, signal`, one host event per process. `adapters/sdk/channel.ts` is stdio NDJSON framing only. `adapters/sdk/activity.ts` is a 1 s `lstat` size poll of a harness transcript (`host.ts:21-27`), unrelated to hints. The same files are mirrored under `packages/{pi,claude,agy,opencode}/*.ts`, and their `manifest.json` grants carry no hints capability.
- `CR/HOSTS.md:7-10`: every host is "Pull". `CR/adapters/web/browser.ts:207` polls `refresh()` every 1500 ms, which is unrelated to the coalesce window.
- `CR/src/hub.ts:89` (1500 ms) is a rate-limit on live-session content waiters, not the wake coalescer.
- `CR/RELEASE.md:33` lists "waiter singleton" and "real lifecycle scheduling" as open work.

Conclusion: hints are write-only today and are designed for a not-yet-built waiter or adapter hint reader (standalone `bus wait`, and a later push-certified adapter). The spec requires that nothing depend on them for correctness.

## 2. What the spec requires

Wake delivery
- Three separate notions: durable events, local wake hints, model turns (SPEC:26).
- Managed v1 is pull-only: "Managed v1 SHALL have no automatic injection, interruption or turn, even from legacy hooks" (`openspec/messaging-and-board/spec.md:111`; SPEC:99). Push is "an optimized push profile... a later, per-host release gate" (SPEC:26).
- A push profile must prove (spec:113-118): one current delivery owner, a stable event/revision/recipient identity independent of owner and daemon epochs, durable host-admission dedupe across crashes, and either conditional admission or a durable authorization cutoff. "Without a proven contract stay pull-only."
- Hint observation may be at least once. Duplicate hints must not create duplicate work (SPEC:87,109; spec:120-122).
- `CR/CLI.md:14` marks `wait` as "Session, explicit pull".

Coalescing (SPEC:109; spec:52)
- Default 1,500 ms normal-batch window, anchored to first arrival so later arrivals cannot extend the deadline. Flush at a real turn boundary. It applies only on a later push-certified profile.
- Cancellation and safety alerts are never hidden by batching (SPEC:111). Urgent cancellation capacity is independent of normal batching (spec:118).
- Not implemented in `CR/src`: the only 1500 literal is `hub.ts:89`. `bus wait` has no coalescing.

Priority tiers (SPEC:101-107)
- Assignment or handoff: may start one idle turn.
- Active cancellation, blocking decision or blocker: may start an idle turn, and may interrupt if urgent and safe.
- Result, reply, query, notice, board mention, progress: piggyback or digest.
- Leadership revision: publish the current epoch, never a standalone turn.
- Low, listen-off, unverified, declined: never a turn, pull only.
- As built, tiers exist only as `urgent|normal|low` (`CR/src/domain.ts:57`). Defaults: urgent for kinds blocker, decision.needed and task.cancel; low for project-wide notices (`domain.ts:273-280`). A hint is skipped only for low priority. Hint records carry no kind or priority.

Queue fanout (SPEC:111, spec:82-86): wake a bounded number of currently eligible capacity holders, prefer one candidate per ready lane, and use a bounded fallback after a recorded unclaimed interval. Not implemented. Hints are per recipient only.

No-lost-wake after crash
- One transaction covers the business change, audit and wake intent. Spool emission cannot precede commit. A crash after commit replays an advisory hint without reconstructing the command (SPEC:87).
- Implemented as the outbox plus post-commit `flush` (`service.ts:623-629`). The hint is replayed on the next write that commits, not on read. A crash before any later write means no file entry, so a waiter relying only on hints can sleep through mail. The spec's answer is bounded periodic reconcile through the owner (`operations spec:92`), "File watching is an optimization; bounded reconciliation must preserve progress when watchers fail" (`design.md:87`).
- `truncateSync` at >65000 bytes (`service.ts:424`) and the multiple-hint-per-message case mean the file can lose entries. This is allowed only because pull is authoritative.

## 3. Clean-room `wait` and wire today

`bus wait` (`CR/bin/bus.ts:117-146`):
- Loops: `call({action:"inbox"})`, return if any message or error, else `sleep(250)` until `--timeout`. The timeout default is 30 s (`CR/src/commands.ts:159`; bus.ts falls back to 300).
- With `--parent` it checks `owner(parent)` each tick and fails exit 3 if gone.
- It never reads hints, takes no waiter lock, does not heartbeat, and does not check listen-off.
- The inbox filter at `CR/src/domain.ts:385-405` has no priority filter. Own, unacked low-priority mail therefore ends a wait; the orig excludes low (`messaging.py:3167`).
- It does not mark delivered. A wait without `--auto-ack` returns the same mail instantly each time.
- Timeout returns `{code:1,data:{messages:[]}}` (`bus.ts:145`), the same exit 1 as "managed unavailable" (`wire.ts:57-60`). This is gap A3, for which the charting session settled that the two must stay distinguishable.
- Standalone: each 250 ms tick does `open()` (dir lock, SQLite) and `close()` (`bus.ts:122-129`). No handle is held while sleeping, which satisfies "hold no DB connection" but costs about 4 open/lock/close cycles per second.
- Managed: each tick is a new Unix connection with a challenge/signature handshake and `inbox` through the single worker (`wire.ts:39-73,108-131`). It counts against the 24/32 pending cap and the 64-connection cap (`wire.ts:121,141`).

`wire.ts`:
- Strictly request/response, one request per connection: hello, signed proof, one request, `socket.end(reply)` (`wire.ts:108-131`). No streaming, subscribe or server-initiated frames.
- Timeouts block long-lived calls: the client destroys the socket at 2000 ms (`wire.ts:41`) and the server at 3000 ms (`wire.ts:137`, never cleared on a successful handshake, only on close). Frames are capped at 65536 bytes inbound and 220000 outbound.
- A failure after submit becomes "outcome unknown", before submit "managed unavailable" (`wire.ts:57-60`).
- The worker is the single SQLite owner (`wire.ts:78-92`). Any push design must keep that rule (`design.md:6`: "Managed listener owns no SQL handles, delegates ordered work to one worker").
- The MCP stdio bridge (`mcp.ts`, started at `bus.ts:112`) forwards over the same RPC, so it inherits the same pull-only model.

## 4. Orig delivery for comparison (`src/agent_bus`)

- Wake spool: `spool.py:26-55`. Each session gets an NDJSON file, `spools_dir/safe_spool_name(session)`, appended with O_APPEND at 0600. `append_spool(conn=...)` defers the write via `after_commit`, so it runs after commit (`spool.py:43-55`). The record is the full envelope metadata (id, kind, priority, `interrupt = (priority=="urgent")`, from, subject, and so on) (`spool.py:build_wake_record`). Low priority never spools (`spool.py:295-305`).
- Fanout: `emit_spool_notifications` (`spool.py:295-375`) covers direct/alias, board, queue and project targets. Queue targets are filtered by harness, role, model, `compact_claimable` and listen mode, and every eligible listener is notified. The clean-room spec instead asks for bounded nomination.
- Waiter exclusivity: `acquire_waiter_lock` is a non-blocking `flock` on a per-session file in `waiters/`; the `already_waiting` status is returned on contention (`spool.py:79-148`, `messaging.py:3049-3056`). `is_waiter_active` lets hooks detect a live waiter in under 1 ms.
- Kernel watcher: `SpoolWatcher` (`spool.py:152-240`) uses kqueue `EVFILT_VNODE` on the spool file for WRITE, EXTEND, DELETE, RENAME and ATTRIB, reopening on delete or rename. It falls back to 0.2 s sleeps when kqueue is absent. Production Linux x86-64 has no kqueue; an inotify equivalent would be needed.
- `wait_for_messages` (`messaging.py:3015-3250`):
  - Registers the watcher before the first DB check to avoid a race.
  - Re-queries only when an event fires, a heartbeat is due, a coalesce deadline passes, or a 5 s cap elapses.
  - Urgent mail drains immediately. Normal mail and eligible queue tasks start a `coalesce_ms` (default `DEFAULT_COALESCE_MS = 1500`, `__init__.py:16`) deadline anchored at first sight. On expiry it drains once with a coalesced digest (`firewall.py:450`).
  - Heartbeats the session, checks `parent_gone` via pid+start, and reports `listen_off`, `already_waiting`, `received` or `timeout` as statuses.
  - A 50 ms recheck handles a legacy sender that wrote the spool before COMMIT.
  - Drain marks messages delivered (`mark_delivered=True`).
  - Exit 124 on timeout (`cli.py:859`), the code the clean-room dropped (gap A3).
- Orig has a durable byte cursor, `read_spool_since` (`spool.py:242`); the clean-room spec forbids a durable cursor (gap A4, settled: clean-room wins, DB is truth, push-based wait).
- `port/` (TS port) ports these same names (`port/src/messaging.ts:86-94` imports `SpoolWatcher`, `append_spool` and others).

Parity gaps found while comparing: clean-room `wait` has no coalescing, no urgent-vs-normal split, no low-priority exclusion, no heartbeat, no listen-off or waiter-singleton handling, no mark-delivered, and no kernel-event wake (250 ms poll).

## 5. Design options

Constraints from the charting session (`issues/01`): A4 = no durable byte cursor, DB is truth, push-based wait; A3 = timeout distinguishable from unavailable; Q4 = both modes on Linux x86-64 Node v24, macOS dev only; and the spec's pull-authoritative, "managed v1 pull-only" posture (open question for the owner: does "push-based wait" in A4 override the spec's managed-v1 pull-only line for `wait` specifically? A blocking `wait` the user invokes is explicit pull by the spec, so the options below assume that reading).

Standalone `wait` options (no daemon, so no socket):

- S1. Hint-file watcher plus DB recheck. `wait` arms `fs.watch` (inotify on Linux, kqueue on macOS) on `hints/<hash(session)>` or the `hints` dir. On an event it opens the DB, runs `inbox`, and applies a 1500 ms first-arrival coalesce for normal mail. Urgent drains at once. Low is excluded. A 5 s reconcile tick covers missed events and the unflushed-outbox crash case. No DB handle is held while asleep.
  - Pros: no polling while idle, closest to orig and spec wording (`operations spec:92`), cheap to add, and it finally gives the hints a consumer.
  - Cons: `fs.watch` is lossy and platform-quirky (rename on truncate, directory vs file watch). It needs `hints/` to exist (created lazily at `service.ts:422`). The unflushed-outbox gap needs the periodic recheck anyway, and the 65000-byte truncate can drop events. It also needs the waiter singleton (a flock file, outside the allow-list at `storage.ts:113`) and an extension to the root allow-list.
- S2. Keep polling, make it smarter. Retain the DB poll but lengthen idle backoff (250 ms to 1-2 s), add the low filter, urgent/normal split, 1500 ms coalesce and heartbeat. Ignore hints.
  - Pros: smallest change, no new platform code, correctness independent of hints, and nothing is lost on crash.
  - Cons: still wakes SQLite at least once per second per waiter. The hints stay a dead feature (or are removed, which is a spec decision), and latency conflicts with the "push-based wait" intent of A4.
- S3. Hybrid: S1 as the wake source, a bounded S2 poll as the reconcile floor, with the hint record extended to carry `priority` and `kind` so urgent can bypass the batch without opening the DB (needs a `v:2` record; the spec requires the record to be versioned and validated). Most robust, most code.

Managed-mode push/subscribe options (daemon owns SQLite; waiters are clients):

- M1. Keep pull, make it a daemon-side long-poll. Add `wait` as a daemon command: the worker is asked once per tick (or on a daemon-internal wake) and the daemon holds the socket open up to `timeout`, replying with the inbox or an explicit `timeout` reply. Requires lifting the 2000/3000 ms socket timers for this action and a cap on parked waiters (separate from the 24/32 pending cap).
  - Pros: one connection per wait instead of 4 per second, no new protocol shape, fits request/response, and it works for MCP and CLI alike. The wait-timeout vs unavailable distinction becomes a real daemon reply (A3).
  - Cons: the daemon still needs an internal wake source (post-commit notify from the worker, or a worker poll). A parked connection holds one of 64. It is hostile to the "waiter holds no executor slot" rule only if parking is implemented in the worker; park in the listener, not the worker.
- M2. Subscribe frame: a second wire mode where, after the handshake, the daemon streams `{v:1,hint:{id,seq}}` frames per authorized session. The waiter treats each frame as a nudge and does a normal `inbox` pull. Reconnect plus periodic reconcile covers loss. The daemon coalesces for 1500 ms per recipient (first-arrival anchored) and sends urgent immediately.
  - Pros: true push, matches the spec's "arm a hint reader, recheck through the current owner, reconcile on reconnect", and the 1500 ms and priority tiers are enforced at one place (daemon), not per adapter. It reuses the hint outbox as the source.
  - Cons: new wire semantics (streaming, per-connection auth with token plus kernel peer pid per A1, backpressure, slow-consumer drop), the connection cap and the `lines()` 64 KB frame cap need review, and the spec requires a certified profile (stable identity independent of owner/daemon epoch, durable host-admission dedupe) before any model turn is triggered. A wait nudge that the user explicitly invoked is not a model turn.
- M3. Daemon writes the same hints files and the waiter uses S1. The daemon's `flush` already writes `hints/<hash>` (`service.ts:410`), and the CLI waiter on the same host watches it, then pulls over RPC.
  - Pros: no wire change, one waiter implementation for both modes, and it keeps the socket request/response only. The waiter holds no daemon slot while asleep.
  - Cons: the sandboxed-caller route is the open ticket ("Choose a route for sandboxed callers", `issues/01` A2), and a sandboxed client may not be able to read `hints/` or `bus.sock` at all. It carries the file-event lossiness of S1. Hint file names are `hash(target)`, so the waiter must know the target id derivation (spec says adapters should receive a resolved reference, not compute it; `session` profile would need to carry it).

Suggested pairings for the decision (no choice made here): S1 or S3 with M3 gives the least new surface and one waiter codepath; S2 with M1 gives the least platform risk; M2 is the largest and is best treated as the later push-certified profile the spec already defers.

## 6. Open items surfaced for the owner

1. Does A4 "push-based wait" cover managed v1 `wait`, given the spec's pull-only line for managed v1 automatic delivery? (This research assumes an explicit `wait` is pull.)
2. Should `wait` exclude low-priority mail and mark delivered, as orig did? Today it neither filters nor marks.
3. Keep the `hint` table's unused `sent` column, and fix the `truncateSync` data-loss, or drop both in favor of option M1/S2?
4. Heartbeat while waiting (orig did it every `heartbeat_interval`) is not in the clean-room `wait`; the spec says adapters heartbeat near 30 s (`sessions spec:31`).
5. Linux x86-64 is the production target: `fs.watch` on a directory vs a file, and `hints/` creation order, need a test (macOS kqueue behaviour does not predict inotify).

Sources: files cited inline above. Not read: `CR/tests/*` beyond the hint tests, `port/` internals beyond import names, and the adapter hook code outside `adapters/` and `packages/` (the real host hooks are not in this repo).
