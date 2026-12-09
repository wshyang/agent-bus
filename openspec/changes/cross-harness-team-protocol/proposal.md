# Proposal

## Why

Antigravity `/teamwork` runs a disciplined team method (anchored original request, staged gates, verifiers started without implementer transcripts) but only inside one agy process on one model family. `agent-bus` already connects independent `pi`, `claude`, `agy`, and `opencode` Sessions with Role Queues, Fanout, a Swarm Ledger, and a Verifier Gate, yet it cannot (a) pin the user's original request as ground truth for every member, or (b) guarantee a review is done by a *different model vendor* than the implementer. Cross-vendor review is the one thing a cross-harness team can do that a single-harness team cannot; the bus should enforce it rather than rely on prompt discipline.

## What Changes

- `agent-bus swarm init --request-file <path>` stores the original request as a Context Pack named `original-request` (`swarm_runs.request_pack_id`). Every Fanout slice and review `task.assign` created in that run carries a `REQUEST_PACK: <id>` body line.
- `agent-bus swarm init --independent-verify` (requires `--verifier`) sets `swarm_runs.independent_verify = 1`. In that run, only a Session whose **Model Vendor** is known and differs from the implementer's may claim or verify a review; unknown models fail closed; `human:*` may always verify.
- Each review message is recorded on its slice (`swarm_tasks.review_msg_id`). On independent runs, `tasks verify` must come from the Session that claimed that review (or a human) and acks it; `tasks update` cannot bypass the gate.
- One shared eligibility rule (`ledger.review_claimable`) is used by `claim`, `wait --auto-claim`, and `monitor` `UNSTAFFED_QUEUE`.
- Fresh-context review: on independent runs, review messages drop Context Packs created by the implementer and label its summary `CLAIM:`.
- Bug fix (all runs): a `task.result` replying to a Verifier rework message now re-enters review instead of matching no slice.

## Capabilities

### New Capabilities
- `cross-harness-team`: Original-request anchoring and cross-vendor independent verification on the Swarm Ledger.

### Modified Capabilities
<!-- swarm-ledger-and-monitor is an unarchived sibling change; this change extends its Verifier Gate additively. -->

## Impact

- Modules: `db.py` (guarded v3 migration), `identity.py` (`model_vendor`), `ledger.py` (independence, review binding, rework match, request pack), `messaging.py` (claim/wait eligibility, fanout line), `monitor.py` (eligibility), `cli.py` (flags).
- Storage: `swarm_runs.request_pack_id`, `swarm_runs.independent_verify`, `swarm_tasks.review_msg_id`, `swarm_tasks.implementer_vendor` (`SCHEMA_VERSION` 2 → 3).
- Compatibility: Additive; runs without the new flags behave as today apart from the rework-reply fix and review messages being acked on verify.
- Out of scope (phase 2+): ordered Gate Chain (qa → reviewer), run-level victory audit, auto-requeue of stalled owners, context-exhaustion succession, structured `task.result` shape.
