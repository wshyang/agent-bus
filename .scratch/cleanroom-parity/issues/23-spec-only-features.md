# Decide scope of spec-only features
Type: grilling
Status: resolved
Blocked by: none

## Question
Parity includes the clean-room spec document, which specifies features with no orig or clean-room code: role-card handoff states, budgets, planner parking, the Plan Builder and a write-enabled web console. Confirm each is in the destination and at what depth. (see research/union-feature-inventory.md rows tagged pending)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/23-questions.md and grilling/23-decision.md (full option tables there).

- Role Handoff (A13, L13): in, CORE. Separate Role Handoff record (OFFERED/ACCEPTED_PENDING/ACTIVE), atomic ACTIVE vs approved plan revision and live leader epoch, card digests checked against the bundled pack manifest; briefing rides the first assignment; per-host intake folds into real-host profiles. Not on `handoff-task` (different invariants).
- Planner parking (L13, M37): in, CORE. Planner/lead/fallback recorded on the wave, park-eligible derived, routing-only (no process suspension); escalation packet <=2048 B delivered by pull. Push wake stays SPEC (spec: later push-certified profile; none exists) with an explicit unsupported-state test.
- Budgets (S23, S24): in, CORE. Per-attempt budgets plus aggregate reservations with persistent admission IDs; counters are enforced only with verified adapter evidence, else advisory; unknown usage never shown as zero or hard stop. Hard host caps ruled out (not required by spec, no verified host enforcement).
- Plan model: run record with revision counter, human approval and ledger digest; playbook, wave checkpoints, finite rework allowance (S22, L9, S24) built on it, last in slice order.
- Plan Builder (S25): in. Typed dispatch intent with stale-preview refusal before effects and idempotent dispatch IDs via CLI/MCP first; browser Builder in the write-console slice.
- Write console (U8, U7 Builder): in, as a separately gated optional package, absent from read-only v1, tokened loopback + TTY gate as transport, grants checked in the daemon. Last slice; first to cut (OWNER-JUDGEMENT).
- Read console (U6, U7 views): peer inspector, opaque-ref evidence preview, readiness/maintenance preview, structured drift, plus orig attention/runs/tasks/worktrees/leases/audit/artifacts panes as read-only projection; no SSE; view list shared with ticket 22.
- Both modes for everything (Q13-A); anything retained at SPEC depth gets an unsupported-state conformance test.
