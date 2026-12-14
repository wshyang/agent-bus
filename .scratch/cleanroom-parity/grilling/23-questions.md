# Ticket 23 questions: scope of spec-only features

Drafting half only. No pick, no weights. Paths relative to repo root unless noted. CS = cleanroom/Agent-Bus-TypeScript-SPEC.md. Inv = .scratch/cleanroom-parity/research/union-feature-inventory.md.

## 1. Facts

F1. Rows with no orig/port counterpart and no clean-room code, all `pending` (Inv:19, Inv:11): S22 dispatch playbook (CS:1095-1117), S23 per-attempt budgets (CS:1118) plus aggregate reservations (CS:1177), S24 finite review/rework traffic (CS:1129), S25 Plan Builder dispatch (CS:1194), L9 resumable wave checkpoints (CS:1248), L13 planner/lead separation + ACTIVE handoff + parking (CS:1256-1288), M37 escalation-only planner delivery (CS:907-946; Inv:102), A13 one-turn role intake (CS:766,992-1011,1152-1176; Inv:353), Q12 model tiers (CS:1370; Inv:277), U6 peer inspector/previews/drift (CS:577-605; Inv:302), U7 orig mission control (Inv:303), U8 write-enabled console (CS:606; Inv:304). Q12 and R18 are slice-ticket items, not named by ticket 23.
F2. Orig has none of role cards, ACCEPTED_PENDING, planner parking or budgets: grep of src/agent_bus for `ACCEPTED_PENDING|planner|budget|role.?card` returned no files. So these are spec-only in the strict sense (not just clean-room-only).
F3. Orig does have Builder dispatch outside core: tools/agent-bus-ui/server.py:722-740 (`/api/builder/tasks|retry|reassign`), builder roster at :911; stdlib loopback server, tokened URL, refuses to start if agent env vars set or stdin not a TTY, every mutation runs the CLI as `human:<user>` (tools/agent-bus-ui/README.md:1-40). Task depends-on exists in core CLI (src/agent_bus/cli.py:529,1498). Orig UI ~1000 lines Python (server.py) plus static/.
F4. Clean-room has a read-only web surface: cleanroom/packages/web/{main.ts 86 lines, browser.js 196, layout.js 10, index.html}; browser fetches `/projection` only (browser.js:74). Spec says v1 console is read-only (CS:606 and "absent from read-only v1").
F5. Clean-room role cards exist only as four tiny pack files, 145-198 bytes each (cleanroom/packs/handoff-kit/{planner,lead,deputy,verifier}.md; manifest sha256 in packages/handoff-kit/manifest.json). Build copies them (bin/build.ts:21-24). No code verifies digests, presents cards, or tracks acceptance (Inv:353 "intake/acceptance protocol absent"). Spec caps cards at 2,048 UTF-8 bytes, task delta 4,096 (CS role-context requirement ~1000).
F6. Handoff states in spec: OFFERED, ACCEPTED_PENDING, ACTIVE; ACTIVE commits atomically against accepted role descriptor, human-approved plan, live lead epoch (CS:~1170-1190, 1256-1288). Park = bus routing policy only, not process suspension. Neither viewing, ACK nor lease transfer accepts/parks. Existing leader epochs: standalone work.ts:144-181, managed fenced (service.ts:447-453).
F7. Budgets in spec: positive per-attempt budget pinned at dispatch; enforced vs advisory counters independent of claim TTL; unknown host usage must not read as hard stop or zero spend; aggregate reservations atomic with scope/attempt, persistent admission ID, charged across restart until trusted evidence; hard cost/token cap requires verified host-side enforcement (CS:1118,1177). Ticket 08 found host transcript formats differ per host and agy is unparseable (issues/01 summary in map.md), so host usage evidence is weak.
F8. Escalation-only planner delivery and push depend on a "push-certified profile"; spec keeps managed v1 pull-only (CS:907-946, 1395). Ticket 14 decided managed long-poll wait with 1500ms coalescing but explicit pull-only override (map.md). No profile is certified. So M37 cannot run as written without a push-certified host.
F9. Spec external-effect boundary: managed v1 disables landing, destructive cleanup, workspace reuse, unattended recovery (CS:~1290); Plan Builder commit must refuse before any roster/send effect when preview is stale.
F10. Settled rules that apply: parity = union incl. spec, features not JSON shapes (issues/01 Q2, Q3b); clean-room wins conflicts (Q3a); Q14 proof = scenario test per adopted row in both modes; Q15 spec amended per checkpoint; Q13 TUI is Ink in packages/, no JSX. Web console tech is not decided anywhere; A5 rejects a Python fallback, so orig Python server.py cannot be the vehicle.
F11. Sibling tickets: 22 TUI board views (claimed), 25 slice (blocked on 23), 12 sandboxed-caller route (resolved: MCP/hooks relay, no daemon_requests). No separate "Decide web console scope" ticket exists; Inv assigned U6-U8, S25 to that name, so ticket 23 is its only home.
F12. Count: ticket 23 touches at most 13 inventory rows (F1) of 263; all absent. Cost scale: orig UI 1,147 lines; clean-room web 292 lines; role-card protocol and budget ledger would need new durable tables plus service transitions.

## 2. Design tree

### Round 1 (answerable now; each is an independent per-feature depth call)

Depth vocabulary used below: OUT = not in destination (decision record); SPEC = keep in the spec doc only, no implementation, marked "future profile"; CORE = implement durable data + service transitions + CLI/MCP, tested in both modes; FULL = CORE plus surface (UI, adapter wiring).

**Q1. Role-card handoff states (A13, L13 part, CS:1152-1288).**
- A. OUT: drop from parity; amend spec to remove.
  Notes: matches orig (F2) so cheapest; contradicts issues/01 Q2 union-includes-spec unless owner overrides it; spec edit counts as Q15 amendment.
- B. SPEC: retained as documented future profile, no code; add decision record and mark rows `deferred-spec`.
  Notes: parity inventory stays honest; zero build; but spec scenarios stay untested, and Q14 "scenario test per adopted row" gets an explicit exception.
- C. CORE-lite: OFFERED/ACCEPTED_PENDING/ACTIVE as a durable state machine on the handoff message, atomic ACTIVE commit against epoch, plus card digest verification against the pack manifest (F5); no planner park, no budgets.
  Notes: needs new table or message state, managed unfence (CP1) first (F6); reuses existing epoch fences; roughly a new service module; tests in both modes.
- D. FULL: C plus per-role one-turn intake in each adapter (claude/pi/opencode/agy) with receipt.
  Notes: adapter work on four hosts, agy unverified (map.md ticket 08/17 deferred); touches the real-host checkpoint.

**Q2. Planner parking and planner/lead role separation (L13 rest, M37).**
- A. OUT or SPEC (same choice as Q1 A/B; parking is a routing policy label only, F6).
- B. CORE: record planner, lead, fallback, plan revision on the wave; "park-eligible" derived flag; routing policy skips planner for routine mail; no escalation wake.
  Notes: depends on Q1 = C or D (needs ACTIVE); depends on waves (ticket 07: wave open etc. absent; ticket 15/18 pending git scope).
- C. CORE + escalation packet (M37, 2,048-byte bounded) delivered by pull only.
  Notes: the spec's push wake stays out; answer recorded then applied once by successor (CS durable-decision scenario) requires a decision record table.
- D. CORE + push-certified wake.
  Notes: needs a certified push profile (F8); none exists; conflicts with managed pull-only unless the 14 explicit override is widened.

**Q3. Budgets (S23, S24 part).**
- A. OUT or SPEC.
- B. Advisory counters only: per-attempt budget stored with the task, shown in status, exhaustion records one blocker/checkpoint, no hard stop, usage "unknown" never zero.
  Notes: matches the spec's "advisory" classification (CS:1118) and F7 weak host evidence; small.
- C. B plus aggregate reservations with admission IDs, persistent across restart (CS:1177).
  Notes: needs new durable ledger and reconcile path; correctness hinges on managed single-writer receipts (ticket 11).
- D. C plus hard caps where host enforcement is verified (per-host).
  Notes: only hosts with verified enforcement; ticket 08 gives no verified host cap; likely inert until real-host checkpoint.

**Q4. Plan Builder dispatch (S25) and the orig Builder (F3).**
- A. OUT: no Builder in parity.
  Notes: drops an orig feature (U7/F3), conflicts with union rule unless recorded.
- B. SPEC only for the write-enabled Builder; CLI/MCP achieves dispatch (tasks add --depends-on, fanout) with no UI.
  Notes: depends-on exists in orig CLI (F3); dependency gating rests on ticket 03 unfence.
- C. CORE intent commit: typed dispatch intent pinned to run/plan/verifiers (CS:1194), stale-preview refusal before effects, idempotent dispatch IDs, exposed via CLI/MCP; no browser.
  Notes: reusable by any surface; needs the S22 playbook slice at least in part (Q5).
- D. FULL: C plus browser Builder.
  Notes: requires Q6 write console.

**Q5. Dispatch playbook, wave checkpoints, finite rework (S22, L9, S24).**
- A. OUT/SPEC.
- B. Checkpoints only (L9): lead records epoch, plan revision, tip, evidence, ownership, budget, open decisions by reference; successor revalidates.
  Notes: extends existing `leader checkpoint` (work.ts:178-181 body <=2048, no ledger path); small; depends on waves/worktrees decision.
- C. B plus playbook (lane record, recheck at dispatch, overlap refusal, idempotent dispatch).
  Notes: overlaps leases (lease glob overlap partial, L11) and waves; depends on Q4.
- D. C plus finite rework allowance and approved replan gate.
  Notes: needs plan-revision model that does not exist anywhere (orig lacks plans).

**Q6. Write-enabled web console (U8) vs read-only console (U6, U7).**
- A. Keep read-only v1 only; U8 OUT or SPEC. U6 inspector/previews/drift decided in Q7.
  Notes: matches spec v1 (CS:606) and current code (F4); no new auth surface.
- B. Add write controls through typed operations (trust, listen/filter, daemon start/stop, authorized GC), each bound to a human grant.
  Notes: needs a browser-to-human auth design (orig used tokened loopback plus TTY gate, F3); in managed mode actions must run via the unsandboxed daemon (issues/01 Q12); trust/GC are human-only features today.
- C. B plus Builder (Q4 D).
  Notes: largest surface; the spec calls this a "separately gated profile."

**Q7. Read-only console extras (U6) and orig mission-control parity (U7).**
- A. Keep current /projection console; extras SPEC only.
- B. Add peer inspector + evidence preview by opaque reference + readiness/maintenance preview + structured drift (CS:577-605), read-only.
  Notes: medium build in packages/web; touches trust/artifact scoping; preview must not ACK.
- C. B plus orig mission-control views (attention, runs, tasks, worktrees, leases, audit, artifacts, SSE events).
  Notes: SSE needs the delivery design (ticket 14); duplicates the Ink TUI views (ticket 22); decide overlap there.

### Round 2 (dependent)

**Q8. (if Q1 in {C,D} or Q2 in {B,C,D}) Handoff substrate: where does handoff state live?**
- A. New first-class handoff record table.
- B. State field on the existing `handoff-task` message/task (inventory S20 absent; adopt).
  Notes: B ties to S20 not yet built; A is independent but adds schema. Schema compat is out of scope (map Out of scope), so either is free of migration cost.

**Q9. (if Q1 in {C,D}) Card verification source.**
- A. Verify only bundled pack digests (manifest sha256, F5).
- B. A plus operator-approved local card set.
  Notes: B needs an approval flow and revocation; spec requires revoked/mismatched cards block intake.

**Q10. (if Q3 in {C,D}) Budget evidence trust.**
- A. Self-reported host counters only (always advisory).
- B. Require verified adapter evidence per host before treating as enforced; otherwise advisory.
  Notes: B couples to ticket 16 acceptance (live capture per host).

**Q11. (if Q4 in {C,D} or Q5 in {C,D}) Plan model.** Plans/revisions do not exist in orig or clean-room code.
- A. Plan = run record with revision counter, approved by human.
- B. Plan = reference to ledger file plus digest (matches `leader checkpoint --ledger`).
  Notes: A needs tables; B is file-backed, ties to ticket 21 packs.

**Q12. (if Q6 in {B,C}) Console auth/host.**
- A. Tokened loopback URL plus TTY/env gate (orig pattern, F3), served by the Node daemon or a package.
- B. Capability grant via the managed daemon (peer identity, issues/01 Q12).
  Notes: A reproduces orig; B fits managed model but a browser has no peer pid; token still needed.

**Q13. (if any CORE/FULL chosen above) Mode coverage and checkpoint placement.**
- A. Both modes, all in CP1/CP4 slices (Q14 rule).
- B. Managed only (standalone is pull/legacy per CS:1395, "older standalone capabilities isolated").
- C. Standalone only first, managed after unfence.
  Notes: owner rule in issues/01 Q4/Q14 says both; B/C would need an explicit exception.

**Q14. Proof for anything retained at SPEC depth.** Options: A. no test, doc-only marker; B. spec scenario kept but flagged `not-implemented` in inventory; C. a conformance test that the feature is refused with an explicit unsupported state.
  Notes: fits Q11-style "fail safe, never silently redefine" (CS:1395 "managed flags that cannot preserve semantics fail explicitly").

## 3. Glossary conflicts / proposals

- GLOSSARY has Role Queue (GLOSSARY.md:38); "role card", "handoff" (spec sense: OFFERED/ACCEPTED_PENDING/ACTIVE), "planner", "lead" (vs Leader/Leader epoch), "park" and "budget" have no entry. "Handoff" also names the orig `handoff-task` verb (S20) and the quota handoff in agent-bus skill: term collision, spec meaning would need a distinct name (proposal: Role Handoff).
- Proposed terms if kept: Role Card, Role Handoff (states), Planner Parking (routing flag, not suspension), Attempt Budget, Budget Reservation, Plan Revision, Console (read-only vs Write Console).
- "Plan Builder" vs orig "Builder"/"mission control": same feature, spec name differs; pick one.

## 4. Out of scope / questionable for the destination

- Push-certified planner wake (M37, Q2 D): no certified host exists, contradicts managed pull-only (CS:1395); real-host rollout beyond canary is out of scope (map Out of scope).
- Hard cost/token caps (Q3 D): depends on host-enforced limits that are unverified; tied to ticket 16 evidence.
- Q12 model tiers and R18 launcher conformance appear in the same pending list but belong to other tickets (19 model switch, 25 slice); not decided here.
- Orig Python web server as a deliverable: rejected path by A5; any console is Node/package.
- Schema/migration costs for any new tables: out of scope by owner decision (no byte-compat).
