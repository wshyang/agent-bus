# Spec Delta

## Purpose

Lets Sessions from different Harnesses work as one team on the Swarm Ledger: one anchored original request and bus-enforced cross-vendor independent verification.

## ADDED Requirements

### Requirement: Original Request Anchor
`agent-bus swarm init --request-file <path>` SHALL store the file contents as a Context Pack named `original-request`, record its id as the run's `request_pack_id`, and every Fanout slice and review `task.assign` created in that run SHALL include a `REQUEST_PACK: <id>` body line. An oversized or empty request SHALL fail with `FirewallError` (exit 2) and create no run.

#### Scenario: Fanout slices and reviews carry the request pack
- **WHEN** `swarm init --title T --request-file req.md --verifier queue:any/reviewer` succeeds and a Fanout slice is claimed and answered with `task.result`
- **THEN** the slice body and the review body both contain `REQUEST_PACK: <request_pack_id>`

#### Scenario: Oversized request rejected
- **WHEN** `--request-file` is larger than the Context Pack limit
- **THEN** the command exits 2 with `BODY_TOO_LARGE` and no swarm run exists

### Requirement: Cross-Vendor Independent Verification
When a slice's run has `independent_verify` set, only a Session whose Model Vendor is known and differs from the slice owner's SHALL be able to claim its review; `claim` SHALL skip it, `wait --auto-claim` SHALL not wake for it, and `monitor` SHALL report `UNSTAFFED_QUEUE` when no such Session exists.

#### Scenario: Same vendor cannot claim, other vendor can
- **WHEN** `claude:impl` (`claude-sonnet-4-6`) delivers `task.result` on an independent run and `agy:rev` (`bedrock.claude-opus-5-5`, role `reviewer`) runs `claim`
- **THEN** the claim returns nothing, and `pi:rev` (`gpt-5.4`, role `reviewer`) can claim it

#### Scenario: Unknown model fails closed
- **WHEN** a reviewer registered without `--model` runs `claim` on that review
- **THEN** the claim returns nothing

#### Scenario: Monitor reports missing independent reviewer
- **WHEN** the review has been queued past `--queue-threshold` and only same-vendor reviewers are online
- **THEN** `monitor --json` reports `UNSTAFFED_QUEUE` for `queue:any/reviewer`

#### Scenario: Independent verify flag needs a queue verifier
- **WHEN** `swarm init --independent-verify` runs without `--verifier`, or with a direct/`@alias` verifier, or `swarm title --verifier ""` runs on such a run
- **THEN** it fails (exit 1) and the run is unchanged

#### Scenario: Non-owner result cannot hijack a slice
- **WHEN** a Session other than the owner replies `task.result` to an `in_review` slice's message
- **THEN** the slice owner, state, and review are unchanged

### Requirement: Verify Bound to the Claimed Review
On independent runs, `tasks verify` SHALL succeed only for `human:*` or the Session currently holding the slice's review claim, and SHALL otherwise fail (`NOT_INDEPENDENT` / `NOT_REVIEW_CLAIMER`, exit 1) leaving slice and review message unchanged. On all runs, verify SHALL ack the review message. On independent runs a non-human `tasks update` SHALL NOT set `done` or change state/owner of an `in_review` slice.

#### Scenario: Unclaimed verifier rejected, human allowed
- **WHEN** `pi:rev` verifies without having claimed the review
- **THEN** it fails with `NOT_REVIEW_CLAIMER`; a `human:owner` verify succeeds

#### Scenario: tasks update cannot skip review
- **WHEN** a non-human Session runs `tasks update <id> --state done` on an independent run
- **THEN** it fails and the slice state is unchanged

### Requirement: Rework Re-enters Review
A `task.result` sent by the slice owner as a reply to the Verifier's rework message SHALL move the slice back to `in_review` and enqueue a new review.

#### Scenario: Rework reply re-queues review
- **WHEN** a Verifier requeues a slice and the owner replies to the rework message with `task.result`
- **THEN** the slice is `in_review` with a new `review_msg_id`

### Requirement: Fresh-Context Review
On independent runs, review messages SHALL omit a slice Context Pack created by the implementer and label the implementer summary `CLAIM:`.

#### Scenario: Implementer pack dropped
- **WHEN** the slice's Context Pack was created by the implementer and it delivers `task.result` on an independent run
- **THEN** the review has `context_pack_id` NULL, no `CONTEXT_PACK:` line, and a `CLAIM:` line
