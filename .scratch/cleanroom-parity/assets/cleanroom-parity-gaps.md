# Clean-room parity gaps vs union of (orig Python agent-bus + TS port + cleanroom spec)

User decision (2026-12-14): schema incompatibility is ACCEPTED. Clean-room may
keep its own schema (whole-project JSON aggregate in SQLite); v14 compat and
v1->v14 migrations are NOT required for parity. Everything else below is in scope.

Context: specs = 11 capability specs in openspec/changes/greenfield-agent-bus-typescript/
+ Agent-Bus-TypeScript-SPEC.md (origin: /tmp/ab-spec extraction of the cleanroom zip).
Scores from 3-way assessment: orig quality4/err4/edge4.5/design4/features5;
port 2.5/3/4/3/5; cleanroom 5/4.5/3.5/concept5-scale2/features2.

## A. Spec-level gaps (spec deliberately excludes/narrows orig/port behavior)

A1. PID-ancestor attestation (orig trust.py: verify_caller ancestor-walk depth32,
    attest_mint ppid==owner, TTL10s single-use) replaced in spec by provisioned
    principals/tokens/signatures. Sibling-session limitation semantics gone.
    (Already brainstormed: your spawn-helper + SO_PEERCRED/SO_PEERPIDFD direction.)

A2. Daemon internals (orig/port daemon.py/daemon.ts): daemon_requests polling
    table, runtime_hash drift detection, two-tick reap (SIGTERM then SIGKILL
    re-verify), --allow-leader-reap opt-in. Spec replaces with managed socket
    worker; launchd-plist is name/shape only ("printing config never installs").

A3. Exit 124 (orig cli.py:859 wait timeout). Spec exit classes 0-7 only; no 124
    anywhere in 11 specs. Wait-timeout collapses into generic failure.

A4. Spool mechanism: NDJSON hint files under /tmp/agent-bus-$UID with durable
    byte cursor + 1.5s coalescing waiters. Spec: "spool cursor shall not be
    durable state"; replaced by DB hints/pull. 1500ms survives only as listed default.

A5. Port delivery mechanism: polyglot bin/agent-bus launcher + Python fallback
    after cutover; zero runtime dependencies (port + orig). Spec's launcher
    requirement is generic conformance; internal 1:1 snake_case mirroring
    explicitly non-mandated. Cleanroom uses zod as sole runtime dep.

A6. TUI: orig curses board (--tui/--dump-frame). Spec keeps board --tui/--dump-frame
    as view surfaces, explicitly no curses pixel parity.

A7. Headless: orig `headless claude` defaults to --permission-mode bypassPermissions.
    Spec explicitly rejects/narrows this default (intentional exception).

A8. Context-pack snapshot: orig hardlinks pack files (0400); spec requires
    independent copy instead (behavior change, orig bug dispositioned).

## B. Impl-level gaps (cleanroom code under-delivers even its own spec / orig features)

B1. Refused/disabled in cleanroom impl: waves, worktrees, headless, GC refused;
    leader/lease/swarm/tasks fenced to standalone, disabled in managed mode;
    claim/fanout/cancel standalone-partial only. Exits 0-6 (no 7 dirty-worktree).
    Orig/port have all of these working (waves+leases+worktrees, daemon, model switch).

B2. Host adapters synthetic-only: decoders synthetic.{pi-v3,claude-display,
    opencode-local,agy-headless}; no real-host profiles; evidence
    installed_harness_versions_verified:[], legacy_observed:false, rollout:hold.
    Orig adapters are real (pi extension 839L, claude/agy hooks, opencode plugin);
    port mirrors them (pi 1021L).

B3. Surface stubs: TUI stub; status=monitor=escalations same impl; context packs =
    8192B DB blob with hash(kind+"\n"+body) dedup vs orig 0400 files + --fork +
    stopped-resume; model desired-only (no applied generation, pi-only switch v10
    in orig/port); MCP only status/inbox/send/ack.

B4. Known cleanroom bugs (from assessment):
    - work.ts:15 overlap() prefix-before-* only: 'a?c' vs 'abc' false-negative,
      '*foo' vs 'bar*' false-positive. (Orig leases.py:38 _segment_overlap exact DP.)
    - service.ts:425 truncateSync at >65000 rows wipes hint file after rows
      deleted at :429 DELETE FROM hint.
    - work.ts:315-321 deps DFS uses global seen set, no stack: cycle not passing
      through edited ref accepted.
    - observation seen Map clear-all at 2048; mcp.ts:92 op default "read".

B5. Platform: cleanroom pinned Linux x86-64 + Node exactly v24.22.3 + /usr/bin/flock
    + /proc-only owner(). (Local copy now has macOS testability shims in
    agent-bus/cleanroom/PORTING.md; production pin unchanged.)

## Ask

Per gap: verdict (adopt orig/port behavior as-is / adapt to cleanroom architecture /
formally reject with decision record), effort + risk, dependencies between gaps.
Then a phased parity plan: quick wins first, structural work later, verification
gates per phase (tests, fault-injection, real-host profiles). Flag anything
misclassified or missing. Schema compat (v14) is out of scope per user decision.
