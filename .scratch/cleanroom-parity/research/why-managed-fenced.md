# Why is managed-mode workflow fenced? (ticket 03)

## Verdict: deliberate scope cut (spec-gated), with a real but unimplemented safety backlog behind it

Not "unfinished by accident", and not a discovered race. The spec and CLI table
deliberately define managed v1 as pull-only messaging and defer claims, leases, leader,
swarm and model to later, separately tested profiles. The fence is the
implementation of that table. The spec also lists specific managed-recovery
requirements (generation-revoked leases, recovery-required attempts) that the
fenced code does NOT implement, so unfencing needs real work, not a regex delete.

## Evidence (all under ~/Downloads/agent-bus/cleanroom)

The fence, src/service.ts:447-453:
`if (store.m.mode === "managed") check(!/^(claim|release-claim|fanout|cancel|swarm[.]|tasks[.]|lease[.]|leader[.]|model[.])/.test(k) && !a["to"]?.startsWith("queue:"), "managed workflow disabled")`.
It sits first in `invoke()`, before `scope()`, so it applies to every principal.

CLI.md operation table (the authoritative statement of intent):
- `| claim, release-claim, fanout, cancel | Partial role queues | Disabled | No |`
- `| leader claim/status/checkpoint/release/transfer, lease acquire/renew/release/list/check | Fenced pilot | Disabled | No |`
- `| swarm init/status/close, tasks add/list/update/verify | Pilot | Disabled | No |`
- `| model | Desired state only, no applied-host validation | Disabled | No |`
The fence regex matches this table row for row. `queue:` sends are the producer side of claim.

Agent-Bus-TypeScript-SPEC.md:
- :26 "ship managed delivery as pull-only. An optimized push profile is a later, per-host release gate."
- :1395-1398 "Managed v1 SHALL be pull-only ... Managed flags that cannot preserve semantics fail explicitly and block rollout to dependent adapters ... Role claims, managed swarm progress, automatic admission, recovery and external effects SHALL each be enabled only after their own tests; initial MCP messaging is not managed swarm parity."
- :1548 "FX cases gate later capabilities, not features claimed in managed messaging v1."
- :1481 (task 8.1) "Gate managed messaging on ... Gate later push/swarm and managed external effects separately."
- :1291 "Managed v1 SHALL disable landing, destructive cleanup, workspace reuse and unattended recovery at the shared service boundary, including generic dispatch paths." (same "disable at the shared service boundary" pattern; queue sends count as dispatch paths).
- :1324 destructive maintenance "unavailable in managed v1".

RELEASE.md:36 (work-queues-and-review row, known gaps): "No managed claims, optimized attempt admission or DAG scheduler."

Recovery requirements that gate re-enabling (SPEC :791-800):
- "invalidate prior managed leases on restart and conservatively revalidate on uncertain host suspend/clock continuity"
- "Before serving managed claim/result requests after restart, retain interrupted attempts as recovery-required."
- "Require authorized recovery, new fence and fresh isolated workspace ... no implicit same-attempt adoption"
- "Use daemon-controlled monotonic time within a generation."

Tests: tests/release.test.ts:6-17 "crossed Unix socket sends no business operation, disabled managed routes"
asserts on a managed root that `claim` and `send queue:any/dev` exit 2 and `daemon prune-targets` exit 2.
That is the ONLY test of the fence. It checks claim and queue: send only; no test hits
fanout, cancel, swarm.*, tasks.*, lease.*, leader.* or model.* in managed mode.
grep for "workflow disabled" in tests/ and evidence/ finds nothing. No test pins the
error text. evidence/ (red-*/green-*, scenarios.tsv, result.json) has no managed-workflow
scenario; scenarios.tsv:176-178 only names later-profile dispatch ("Interrupted later-profile dispatch").
Standalone coverage of the fenced ops lives in the non-managed labs (e.g. work/e2e tests).

Git: cleanroom/ is untracked (`?? ./`), so no blame or history for the line.
`git log -S"managed workflow disabled"` finds nothing. The zip was not extracted; its
SPEC.md duplicate (cleanroom/Agent-Bus-TypeScript-SPEC.md) already answers the question.
No commit message, DESIGN.md text, or code comment states a race rationale
(DESIGN.md mentions managed only as the single-aggregate transaction trade-off at :6).

## Technical assessment: is anything actually unsafe in managed mode?

Things that make managed safer than feared:
- Single writer: the daemon owns SQLite; `transaction()` (storage.ts:285) is `BEGIN IMMEDIATE`, and
  `service()` loads the project aggregate inside `invoke()` (service.ts:~476), so claim, lease and leader
  read-modify-write are serialized exactly as in standalone. No new race class from concurrency itself.
- Receipts (service.ts:503-512, 598-605) give idempotent retry for any write op, covering reply loss
  after commit (fault("committed"), tested in release.test.ts:19+).
- Hints are advisory, written in the same tx and flushed after commit (service.ts:554, 622-630); a flush
  failure is swallowed and the durable row remains.

Gaps that remain if the regex is simply removed (these are the real hazards):
1. Wall-clock time. work.ts uses `at = Date.now()` for claim expiry (`m.until = at + 900000`), leader
   expiry (`s.expires = at + 120000`) and lease expiry (`at + 1800000`). SPEC :798 requires daemon monotonic
   time and lease invalidation on restart/suspend. A clock step or laptop sleep can extend or kill a lease/leader
   epoch. Standalone has the same flaw but a single short-lived process; a long-lived daemon makes it live.
2. No generation fence. Leases/leader/claims are stored in the project aggregate and survive a daemon restart as
   valid. The spec says a restart must revoke managed leases and mark interrupted attempts recovery-required.
   `m.claim = p.inc` has no attempt/generation fence, so a restarted daemon would honour pre-crash claims.
3. Liveness without an adapter. `live()` is `!stopped && at - p.seen <= 300000 && verified(p)` (domain.ts:189).
   In managed mode heartbeat is "Adapter only" (CLI.md) and generic MCP/CLI clients are "pull clients, not
   wakeable workers" (SPEC :797); a leader or claimant that cannot heartbeat would be reaped as dead
   after 5 minutes or hold a claim for 15 minutes while idle.
4. Verified-host check: every write by a session peer requires `verified(me)` ("host exited", service.ts:593),
   and managed principals are bound through tokens, so the pid/start evidence that fencing relies on is
   weaker across a Unix-socket boundary (ticket-01 Q12 already plans kernel-pid-at-accept for the daemon).
5. Pull-only contract. `claim` auto-admits work and `cancel`/`task.cancel` and `fanout` generate mail to many
   recipients; SPEC says managed v1 must not cause automatic model turns. These ops themselves only write mail,
   but they are the producer side of an admission loop that v1 has no gate for.

Per action:
- claim / queue: send / release-claim: HIGH. No generation fence or attempt id (item 2), wall-clock 15 min
  claim (1), no recovery-required state. Double-run after a daemon restart is the main risk.
- fanout: LOW-MEDIUM. Pure batch of sends in one tx with receipt; main risk is that the slices target queue:
  addresses (needs claim) and batch rollback is only transactional, not recovery-aware.
- cancel: MEDIUM. Only task.assign mail from the sender; depends on claim semantic for in-flight work.
  Cancelling an interrupted managed attempt must be recovery-required, not implicit.
- leader.*: HIGH. Epoch increments are atomic, but the 120 s expiry uses wall clock, renewal needs a heartbeat
  the managed client lacks (3), and no restart revocation (2).
- lease.*: HIGH. Same as leader; also the 30 min wall-clock lease with conflict check only covers lease table,
  not workspaces (SPEC :1291 bans workspace reuse in managed v1).
- swarm.* / tasks.*: HIGH. Depend on leader epoch and attempt fences; SPEC says "managed swarm progress" needs its own tests.
- model.set: LOW. `desired` state only, human-only, pi targets; "no applied-host validation", so it is
  inert without host adapters. Fenced for consistency with "managed flags that cannot preserve semantics fail explicitly".

## What would be needed to unfence (feeds parity map)
1. Daemon-generation field stored on claims/leases/leader; bump on start; treat older generation as expired/recovery-required.
2. Monotonic (daemon-clock) expiry, or revalidate wall-clock on suspend.
3. Adapter-heartbeat requirement or explicit pull-client semantics for leader/claim holders.
4. Per-action managed scenario tests (MV-04/MV-05-style: crash after claim commit, restart, retry, no double claim).
5. Replace the single regex with the per-action capability matrix the spec asks for (SPEC :1396 "publish command-by-mode-by-ingress ... matrices"), and extend release.test.ts beyond claim/queue:.

## Confidence / unchecked
Zip not extracted (duplicates repo SPEC). No git history exists for cleanroom/. Technical risks are from reading
service.ts/work.ts, not from running managed-mode experiments.
