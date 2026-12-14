# Cleanroom parity — route map (APPROXIMATION of /wayfinder)

NOT produced by the wayfinder skill. claude:06f22ff3 does not have it installed; only the
agent-bus definition ~/.local/lib/agent-bus/skill-definitions/wayfinder.json exists
(source github mattpocock/skills @8497ce4, skills/engineering/wayfinder). This map applies
the method as described there (a shared map of decision tickets, resolved one at a time)
from memory of its intent, not its text.

Inputs: /tmp/cleanroom-parity-review.md (verified), /tmp/cleanroom-parity-gaps.md.

## Destination
Cleanroom (~/Downloads/agent-bus/cleanroom) matches the union of orig Python + TS port + cleanroom
spec behavior, in BOTH standalone and managed mode, on pinned Linux x86-64 / Node v24.22.3.
Out of scope: schema compat (v14 / migrations).
Done = every gap row is closed by code+test, or by a signed decision record.

## Decision tickets (resolve before the checkpoint that needs them)
- D1 [blocks CP0] Wait-timeout exit code: 124 (orig compat, spec amend) vs a new class inside 0-7. Rec: 124.
- D2 [blocks CP0] Formal rejects: sign records for A5 polyglot/Python fallback, A6 curses parity, A7 bypassPermissions default, A2 daemon_requests table, A4 durable byte cursor, A8 hardlink. Rec: reject all six.
- D3 [blocks CP0] <root>/hints: wire a consumer, or remove the writer. Rec: decide with D6. Interim: keep, add rotation.
- D4 [blocks CP1] Managed-mode concurrency model: daemon single-writer serializes all workflow ops (rec), vs per-op locks.
- D5 [blocks CP2] Attestation helper: python3 stdlib vs static C binary vs native addon. Prefer SO_PEERPIDFD when kernel >=6.5? Rec: C helper, with python as prototype.
- D6 [blocks CP3] Delivery: socket subscribe/push in managed mode; what standalone wait uses. Rec: push + DB reread; standalone keeps poll.
- D7 [blocks CP4] Headless: ship at all? Default permission mode? Rec: ship, acceptEdits default, worktree-only.
- D8 [blocks CP5] Real-host profile capture: which installed versions, who records transcripts, privacy scrub.
- D9 [any] Who owns the integrator/verifier roles (author != verifier).

## Route (dependency order). Each checkpoint has an entry gate and an exit gate.
CP0 Quick wins (S).
  Entry: D1, D2, D3 resolved.
  Work: exit code; model.applied/failed/cleared handlers; split status/monitor/escalations;
        seen-map LRU; overlap segment DP (optional); hint rotation; decision records; close DFS + MCP-op tickets.
  Exit: npm run check clean; a red-then-green test per item; 39+ pass on pinned Linux.
CP1 Unfence managed workflow (M/H).
  Entry: CP0 exit, D4.
  Work: lift service.ts:447 fence one action at a time (claim, release-claim, fanout, cancel,
        lease, leader, swarm, tasks, model, queue: sends).
  Exit: shared scenario table passes identically in both modes; kill/restart fault-injection
        on claim/lease/leader epoch shows no double-claim and no stale-epoch write.
CP2 Identity + daemon safety (M/M).
  Entry: CP1 exit (managed is the real target), D5.
  Work: peercred at accept bound to principal pid+start; runtime_hash drift; two-tick reap with reverify.
  Exit (Linux): fork+parent-exit, pid reuse, pidns pid=0 reject, reap aborts on pid reuse.
CP3 Delivery + surfaces (M).
  Entry: CP1 exit, D6.
  Work: push wait; MCP tool expansion; file-backed packs 0400 + --fork + stopped-resume; TUI view; quota args.
  Exit: wake latency <= the 1500ms coalesce budget; no lost wake under crash (extend the existing crash test).
CP4 Git plumbing (L/H).
  Entry: CP1 + CP2 exit, D7.
  Work: worktree create/remove/conflicts, wave open/fanout/integrate/land, exit 7, gc, headless, handoff-task.
  Exit: fixture repos prove dirty/unmerged refusal, SLICE_OVERLAP, LEASE_CONFLICT, ff-only land, conflict abort.
CP5 Real hosts (L/H).
  Entry: CP3 exit (adapters need push), D8.
  Work: real profiles for pi/claude/agy/opencode from captured transcripts.
  Exit: evidence/result.json lists verified versions, legacy_observed:true, rollout hold->canary.

## Obstacles
- Managed fence is coarse (one regex); unfencing may expose ordering bugs hidden by standalone-only tests.
- Seatbelt sandbox breaks the test suite (env-only); CI must run on unsandboxed Linux.
- Pinned runtime: macOS shims can mask Linux-only behavior (/proc owner(), flock). Every exit gate is re-run on Linux.
- Same-UID model caps the value of CP2. Do not overspend there.

## Fog (unknowns to scout first)
- F1 Why was managed workflow fenced: unfinished, or a known race? Read the spec/DESIGN rationale before CP1.
- F2 Intended consumer of <root>/hints (external adapter?). Feeds D3/D6.
- F3 Kernel version on the target hosts (SO_PEERPIDFD availability). Feeds D5.
- F4 How much of orig wave/worktree semantics the cleanroom spec already re-specifies vs omits. Feeds CP4 size.
- F5 Real host transcript formats drift since the synthetic decoders were written. Feeds CP5.

## Chosen first checkpoint
CP0, after resolving D1+D2+D3. In parallel, scout F1 (cheap, and it de-risks CP1, the largest unknown).
