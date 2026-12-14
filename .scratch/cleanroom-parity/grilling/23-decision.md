# Ticket 23 decision: scope of spec-only features

Weighing half. Depth words as in 23-questions.md: OUT / SPEC / CORE / FULL. "CORE" = durable data + service transitions + CLI/MCP, scenario-tested in both modes. This is a planning destination: "in" means the hand-off plan carries a checkpoint slice for it.

## 1. Fact corrections

- F2 is wrong in effect: orig is NOT free of these features. Orig ships the Builder and web mission control (U7, S25 cite `tools/agent-bus-ui/server.py`; builder routes at :722-740, file is 1000 lines; clean-room web is 292 lines). Role cards, ACCEPTED_PENDING, parking and budgets are spec-only, but S25/U7 are orig+spec, so dropping them drops an orig feature too (stronger union claim than the drafter implied).
- F1 row S25 is tagged `pending:Decide web console scope` and U6/U7/U8 likewise (Inv:185,302-304), not "slice ticket"; only S22-S24, L9, L13, M37, A13, Q12 are slice-tagged. Ticket 23 is the only home for U6-U8, S25 (drafter right, but inventory source says so explicitly).
- Spec marks several of these as itself optional/future, which the drafter underplayed: write console is "a later, separately gated profile" that "MAY" add controls and "SHALL be absent from read-only v1" (CS:33,606); Builder is "later write-enabled" (CS:1195); planner parking lives only in the "deputy-led profile" (CS:213); push wake only in "a later push-certified profile" (CS:99,908); budgets/role briefing apply to "optimized" dispatch/waves (CS:1118,1152). So SPEC-depth for the push and hard-cap tails is legitimate (spec-marked future), unlike the rest.
- F7 "hard cap requires verified host-side enforcement": spec text (CS:1118-1124) actually says unknown usage must not be shown as a hard stop or zero spend and exhaustion records one blocker + checkpoint; it does not mandate hard host caps. So advisory-with-honest-unknown is spec-conformant; Q3-D is an extra, not a requirement.
- Otherwise verified: F4 (web read-only, /projection only), F5 (four pack cards), F6 (OFFERED/ACCEPTED_PENDING/ACTIVE at CS:1277), F8 (managed v1 pull-only), F3 (orig Builder, tokened loopback). Ticket 14 override applies only to `wait`, not push wake.

## 2. Questions in dependency order

### Q1 Role-card handoff states (A13, L13 part)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A OUT | cheapest | contradicts union; spec-only so no orig cover | 0.03 |
| B SPEC only | honest, zero build | exception to Q14 scenario-test rule; spec is not marked optional for this | 0.12 |
| C CORE-lite: state machine, atomic ACTIVE vs epoch, digest check against pack manifest | meets spec requirement; reuses leader-epoch fences; digests already exist (F5) | needs managed unfence (ticket 03/CP1) first; new durable record | 0.60 |
| D C + per-adapter one-turn intake | full spec | four hosts, agy unverified/deferred; belongs to real-host stretch | 0.25 |
Pick: C. The briefing rides the first assignment message (a message body, not new adapter code); per-host intake polish folds into the real-host checkpoint (ticket 16 profiles), not here. Reason: spec requirement, union-bound, adapter work has no evidence base yet.

### Q8 (round 2, from Q1) Handoff substrate
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A new first-class Role Handoff record | independent of S20; clean separation of planner->lead from claim transfer | one more table (schema cost is out of scope) | 0.70 |
| B state on `handoff-task` message | reuses S20 | S20 not built; conflates two meanings (the collision) | 0.30 |
Pick: A. Reason: S20 moves claim+worktree+leases; role handoff moves authority; different invariants. Schema compat is out of scope.

### Q9 Card verification source
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A bundled pack digests only | enough for spec scenarios; no approval flow | no local cards | 0.70 |
| B A + operator-approved local set | flexible | approval/revocation flow, spec demands revoked cards block; more surface | 0.30 |
Pick: A for now; B is a follow-up fog item. Revocation of bundled digests = new pack release.

### Q2 Planner parking and planner/lead separation (L13 rest, M37)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A OUT/SPEC | free | drops spec feature | 0.08 |
| B CORE: record planner, lead, fallback, plan revision; derived park-eligible; routing skips planner for routine mail | spec-core; park is routing policy only (CS:1270) | needs Q1 ACTIVE and waves (07/15/18) | 0.30 |
| C B + bounded pull-delivered escalation packet (<=2048 B), answer applied once | covers M37 minus push; fits pull-only managed | decision-record table | 0.50 |
| D C + push-certified wake | full M37 | no certified host; spec itself says later profile; conflicts with CS:1395 | 0.12 |
Pick: C. Push wake stays SPEC (Q14-C refusal), ruled out of scope (below). Reason: spec marks push as a later profile; pull delivery needs nothing uncertified.

### Q3 Budgets (S23, S24 part) and Q10 evidence trust
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A OUT/SPEC | free | drops two spec requirements | 0.05 |
| B advisory counters only | small; matches weak host evidence | skips spec "aggregate reservations" requirement | 0.25 |
| C B + aggregate reservations, admission IDs, charged across restart | satisfies both spec requirements; leans on single-writer receipts (ticket 11) | new ledger + reconcile path | 0.55 |
| D C + hard caps where host enforcement verified | strongest | no verified host enforcement (ticket 08); inert; not required by spec | 0.15 |
Pick: C. D ruled out of scope as an extra. Q10: pick B (counter is "enforced" only with verified adapter evidence per host, else advisory; unknown never zero). Reason: spec says unknown must not read as hard stop/zero; B is the only reading that obeys it. Weight B 0.70 / A 0.30.

### Q11 Plan model (needed by Q4/Q5)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A run record with revision counter + human approval, holding the ledger digest | spec needs "approved plan revision"; digest ties to ticket 21 packs | table | 0.55 |
| B file reference + digest only | tiny, matches `leader checkpoint --ledger` | no durable approval/revision to fence against | 0.25 |
| A-only without digest | simplest | loses content binding | 0.20 |
Pick: A (revision counter + approval record + ledger digest). Reason: ACTIVE commit and dispatch recheck both need a fenceable revision number.

### Q5 Playbook, checkpoints, rework (S22, L9, S24)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A OUT/SPEC | free | drops 3 spec rows | 0.05 |
| B checkpoints only (L9) | small, extends `leader checkpoint` | skips S22/S24 | 0.20 |
| C B + playbook (lane record, recheck, overlap refusal, idempotent dispatch) | covers S22; shares code with Q4-C | overlaps lease glob rules (L11 partial) | 0.35 |
| D C + finite rework allowance + replan gate | all spec rows | needs Q11 plan model (chosen) | 0.40 |
Pick: D. Reason: Q11-A removes D's only blocker; the rework allowance is a counter on the plan revision. Last in slice order.

### Q4 Plan Builder dispatch (S25) and orig Builder
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A OUT | cheap | drops an orig feature | 0.02 |
| B SPEC + CLI only | CLI `tasks add --depends-on`/fanout already cover dispatch | no preview/stale refusal; orig Builder unmet | 0.13 |
| C CORE intent commit, CLI/MCP, no browser | surface-independent; stale-preview refusal before effects; idempotent IDs | needs Q5-C | 0.40 |
| D C + browser Builder | orig parity | needs write console (Q6) | 0.45 |
Pick: D, ordered after C within the same effort: core intent first, browser as last slice. OWNER-JUDGEMENT on depth of the browser part (see Q6).

### Q6 Write-enabled console (U8) and Q12 auth
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A read-only v1 only; U8 SPEC | spec v1; no auth surface | drops orig Builder and spec U8 controls | 0.20 |
| B write controls via typed ops (trust, listen/filter, daemon start/stop, authorized GC), each bound to a human grant | spec U8; orig had equivalents | needs browser auth | 0.30 |
| C B + Builder | orig + spec full | largest; spec calls it a separate gated profile | 0.50 |
Pick: C as the final, separately gated package slice (own optional extension, off by default, absent from read-only v1 build). OWNER-JUDGEMENT: spec itself marks it "later", so SPEC-only (A) is defensible; I pick C because orig already ships the Builder and the destination is the union. If budget gets tight this slice is the first to cut (then it moves to "rule out" with a decision record).
Q12 auth: A tokened loopback URL + TTY/env gate (orig pattern) as transport; grants are checked centrally by the daemon (not the browser) per CS:607, never general CLI/SQL forwarding. B (capability grant alone) rejected because a browser has no peer pid. A 0.65, B 0.35; the two compose, so pick A transport + daemon-checked grant.

### Q7 Read-only console extras (U6) and mission-control (U7)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A /projection only | none | drops spec U6 | 0.10 |
| B peer inspector + opaque-ref evidence preview + readiness/maintenance preview + structured drift, read-only | spec requirement (CS:577); no ACK | medium build in packages/web | 0.50 |
| C B + orig mission-control views | orig parity | duplicates ticket 22 TUI; SSE needs ticket 14 | 0.40 |
Pick: B plus the orig attention/runs/tasks/worktrees/leases/audit/artifact views as read-only projection panes, no SSE (use the long-poll from ticket 14 or interval refetch). Exact view list defers to ticket 22's board-view decision so web and TUI share one projection. Reason: one projection feeds both surfaces; SSE adds a protocol nobody needs.

### Q13 Mode coverage
Pick A (both modes, per issues/01 Q4/Q14). B/C need an owner exception; weights A 0.85 B 0.10 C 0.05. Deputy-led waves and budgets depend on unfenced managed claim/lease/leader (ticket 03), so their managed-mode tests land after that checkpoint.

### Q14 Proof for SPEC-depth items (push wake, hard caps, any cut console slice)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A doc marker only | free | silent drift | 0.10 |
| B scenario kept, flagged not-implemented in inventory | honest | no runtime guard | 0.30 |
| C B + a conformance test that the feature is refused with an explicit unsupported state | fits CS:1395 "fail explicitly"; cheap | tiny test | 0.60 |
Pick: C.

## 3. Answer draft

- Role Handoff (A13, L13): in, CORE. Separate Role Handoff record (OFFERED/ACCEPTED_PENDING/ACTIVE), atomic ACTIVE vs approved plan revision and live leader epoch, card digests checked against the bundled pack manifest; briefing rides the first assignment; per-host intake folds into real-host profiles. Not on `handoff-task` (different invariants).
- Planner parking (L13, M37): in, CORE. Planner/lead/fallback recorded on the wave, park-eligible derived, routing-only (no process suspension); escalation packet <=2048 B delivered by pull. Push wake stays SPEC (spec: later push-certified profile; none exists) with an explicit unsupported-state test.
- Budgets (S23, S24): in, CORE. Per-attempt budgets plus aggregate reservations with persistent admission IDs; counters are enforced only with verified adapter evidence, else advisory; unknown usage never shown as zero or hard stop. Hard host caps ruled out (not required by spec, no verified host enforcement).
- Plan model: run record with revision counter, human approval and ledger digest; playbook, wave checkpoints, finite rework allowance (S22, L9, S24) built on it, last in slice order.
- Plan Builder (S25): in. Typed dispatch intent with stale-preview refusal before effects and idempotent dispatch IDs via CLI/MCP first; browser Builder in the write-console slice.
- Write console (U8, U7 Builder): in, as a separately gated optional package, absent from read-only v1, tokened loopback + TTY gate as transport, grants checked in the daemon. Last slice; first to cut (OWNER-JUDGEMENT).
- Read console (U6, U7 views): peer inspector, opaque-ref evidence preview, readiness/maintenance preview, structured drift, plus orig attention/runs/tasks/worktrees/leases/audit/artifacts panes as read-only projection; no SSE; view list shared with ticket 22.
- Both modes for everything (Q13-A); anything retained at SPEC depth gets an unsupported-state conformance test.

## 4. Map gist

- [Decide scope of spec-only features](issues/23-spec-only-features.md): all in at CORE (Role Handoff record, planner parking by pull, budgets + reservations, plan revision model, playbook/checkpoints/rework, Plan Builder intent); write console + Builder an optional last slice; push wake and hard host caps stay SPEC with refusal tests.

## 5. Glossary proposals

- **Role Handoff**: Transfer of planning or operational authority between roles, moving through offered, accepted-pending and active states; active only once the plan revision and leader epoch are confirmed. _Avoid_: handoff (alone, collides with the `handoff-task` claim transfer and the quota handoff), transfer.
- **Role Card**: Short, digest-pinned description of one role's duties and limits, delivered with the first assignment. _Avoid_: bootstrap prompt, persona.
- **Planner Parking**: Bus routing policy that stops sending a planner routine mail once handoff is active; it does not suspend any process. _Avoid_: suspend, sleep.
- **Attempt Budget**: Positive allowance pinned to one task attempt, counted separately from claim lifetime; unknown usage stays unknown. _Avoid_: quota (that is the host quota handoff), claim TTL.
- **Plan Revision**: Human-approved numbered version of a run's plan that dispatch and handoff are checked against. _Avoid_: plan version, ledger.
- Console: one term; "Write Console" only for the gated optional package. Pick "Plan Builder" (spec name) over "Builder"/"mission control"; mention orig names in the inventory only.

## 6. Decision records

- Yes (hard to reverse, surprising, real trade-off): "Role Handoff is its own record, not a state on handoff-task" and "Hard host budget caps and push wake stay SPEC". Short; write with the owning checkpoint's OpenSpec change (Q15). The write-console slice gets a record only if it is later cut.

## 7. Follow-ups

- New ticket: "Choose the Role Handoff and plan-revision record model". Question: tables/fields, who approves a plan revision (human only?), how a wave links to it. Blocked by: 03 unfence, 07 wave coverage, 15 git scope.
- New ticket: "Decide shared board views for TUI and web" -> already ticket 22; add a note that its list must feed U6/U7 web panes. Blocked by: none (ticket 22).
- Fog (Not yet specified): operator-approved local role cards and revocation (Q9-B); verified-adapter budget evidence per host (waits on ticket 16 evidence); browser write-console grant UX and revocation; whether the write console is cut under budget pressure.
- Rule out of scope (with why): push-certified planner wake (M37 push) - spec marks it later profile, no certified host exists, real-host rollout beyond canary out of scope; hard host cost/token caps - not required by spec, no verified host enforcement; SSE for the web console - a new protocol for no needed gain. Q12 model tiers and R18 stay with tickets 19/25. None of these drop a spec feature outright: each is spec-marked future (OWNER-JUDGEMENT only on the write-console cut-line).
