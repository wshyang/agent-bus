# Spec Delta

## Purpose

Codify wave operating discipline — pre-flight, independent gates, bounded
review, critic sidecar, checkpoint/succession, and the agy↔pi buffer seam —
into the agent-bus skill so every future multi-worker run inherits it.
Convention-only in v1: no new CLI, schema, or DSL.

## ADDED Requirements

### Requirement: Pre-flight Roster, Seam Pinning, and Mode Declaration
Before any dispatch in a multi-worker run, the leader SHALL claim the epoch,
post a roster naming orchestrator, critic, per-lane workers, verifier,
Tier-2 reviewer (+bench), and integrator; pin per-lane owned globs,
reserved migration/ID numbers, schema/API ownership, and cross-lane
dependencies; declare mode (`wave` or `rolling`); and write checkpoint #0.

#### Scenario: Dispatch without pinned shared seam is a playbook violation
- **WHEN** two lanes both touch migrations or a shared schema/API surface
- **THEN** the roster MUST reserve distinct numbers/owners per lane before fanout, and any mid-run pin change MUST be a board post

#### Scenario: Mode drift mid-run
- **WHEN** a run declared `wave` (integrate-all-then-review) starts landing slices individually (or vice versa)
- **THEN** the leader MUST post the mode change with epoch before continuing; silent drift is forbidden

### Requirement: Independent Gates with Posted Substitution
Each slice SHALL pass Worker READY (self-attested) → Verifier T1
VERIFIED/REQUEUE (independent board rerun, never author) → Tier-2
reviewer-ladder APPROVED-T2/REQUEUE-T2 (bottom-up by SHA; reviewer never
author/verifier at any tier — independence is by session, not vendor) →
Integrator LANDED (distinct sole owner: merges/cleanup/LANDED, `wave
integrate`/`land`, ledger incl. done). Playbook runs SHOULD NOT use
vendor-based `--independent-verify` gates (see scenario).
Substitutions MUST be posted.

#### Scenario: Reviewer unreachable, bench substituted
- **WHEN** the named Tier-2 reviewer does not ack within the roster-declared `t2_ack_timeout`
- **THEN** an idle non-author peer acts as Tier-2 only after an explicit board post naming the substitution and reason

#### Scenario: Author attempts self-verification
- **WHEN** a worker posts its own exit gate as VERIFIED
- **THEN** that post counts as READY only; LANDED requires a different session's VERIFIED and APPROVED-T2

#### Scenario: Vendor-gate refusal avoided
- **WHEN** a slice is implemented by a luna/muse-ember pi peer or a model-less claude/agy peer
- **THEN** the run does not use `--independent-verify` (vendor gates would refuse it); independence is enforced by session separation (author ≠ verifier ≠ reviewer) instead

### Requirement: Bounded Review, Freeze, and Fresh 2nd Opinion
Review SHALL be bounded: fix rounds capped per reviewer tier (default 2)
before escalation; integrator (O1 if declared) owns count, `round=<n>` on
`[#review-t2]` posts. Once internal review clears the branch is frozen;
post-freeze sweeps need a new-wave go. Only Critical findings block;
adjacent Highs become follow-ups (disposition on board). The reviewer
ladder escalates bottom-up by SHA (lowest tier clears first; highest
tier — default Opus, fresh read-only — runs once at freeze only).

#### Scenario: Post-green scope expansion
- **WHEN** broad review sweeps after freeze report adjacent Highs
- **THEN** they are filed as follow-up slices/waves, not silently merged into the frozen wave's fix lanes

#### Scenario: Fix-round cap reached
- **WHEN** Tier-2 returns REQUEUE-T2 after the 2nd fix round at that tier
- **THEN** the leader escalates the open findings to the human instead of looping

#### Scenario: Highest-tier REQUEUE re-clears lowest tier first
- **WHEN** a higher reviewer tier returns REQUEUE-T2 on a SHA
- **THEN** the fixed SHA re-clears the lowest reviewer tier before climbing again — expensive tiers only see code cheaper tiers cleared

### Requirement: Scheduled Critic Sidecar and ACK Hygiene
A read-only critic (not orchestrator/worker) SHALL critique per milestone
and at freeze. The orchestrator SHALL ack within roster `ack_sla` (act or
posted deferral); the tier-1 orchestrator (O1; integrator if none declared) re-pings per
milestone and owns ACK nudges. The critic SHALL sweep unacked past
`ack_sla` (reusing section 9 `monitor --notify`), stale ledger-vs-board,
silent substitutions, and per-tier orchestrator wake budgets.

#### Scenario: Critique abandoned after first pass
- **WHEN** a milestone completes with no critic pass since the previous one
- **THEN** O1 (or integrator) MUST re-ping the critic before the next dispatch milestone

#### Scenario: ACK SLA clock
- **WHEN** a critique is posted while the orchestrator is mid-turn
- **THEN** `ack_sla` is measured from delivery (normal mail arrives at idle/turn-end), not from posting

### Requirement: Checkpoint, Quota Pause, and Epoch Succession
The leader SHALL checkpoint at every milestone (roster/pins,
lane→peer/branch/SHA/status, pending gates, open findings, next action,
model census) to a peer-readable handoff file; interim checkpoints at
roster `checkpoint_every`. On quota exhaustion assignments freeze, peers
keep slicing. A successor claims the next epoch only if holder pid
dead/TTL expired; else succession is human `leader transfer` or
pre-emptive `leader release`.

#### Scenario: Orchestrator dies of credit exhaustion mid-wave
- **WHEN** the leader session stops renewing (429/`out_of_credits`, TTL expires) with lanes in flight
- **THEN** intake for the successor is the latest checkpoint + handoff reports + board — never a full transcript replay — and no completed lane work is lost (worktrees/SHAs are durable)

#### Scenario: No-op housekeeping wake
- **WHEN** a periodic disk/log check finds nothing above threshold
- **THEN** it MUST NOT wake the orchestrator model (daemon probe or buffer instead, with backoff)

#### Scenario: Credit-dead holder, process alive
- **WHEN** the leader is credit-dead but its pid/adapter heartbeats live (lease keeps renewing) and a successor runs `leader claim`
- **THEN** claim fails LeaderConflict (exit 5) and MUST NOT be retry-looped; succession requires human `leader transfer --to <successor>` or the holder's pre-emptive `leader release` written into its checkpoint procedure before a known budget limit

### Requirement: Model Census and Tier Ladders
The roster SHALL declare per-role model tier ladders (worker priority-fill;
reviewer bottom-up escalation; orchestrator tiered oversight) and
per-tier wake budgets. O1 SHALL census peers at pre-flight + each
milestone (`agent-bus --json peers`): pi by displayed model, claude/agy
by harness brand; record session→model→tier in the checkpoint. Model-None/ambiguous pi peers get no tier-sensitive role
until re-register/`model set`; census mismatches MUST be board-posted.

#### Scenario: Unknown-model pi peer excluded
- **WHEN** a pi peer reports model=None or ambiguous (no thinking level known)
- **THEN** it receives no tier-sensitive role until its model is known and mapped to a ladder tier

#### Scenario: Model-less claude/agy peer eligible
- **WHEN** a claude/agy peer reports model=None
- **THEN** it is still eligible for roles by harness brand — routing is by model for pi, harness for claude/agy

#### Scenario: Worker tier-1 unavailable, fallback posted
- **WHEN** tier-1 worker peers are unavailable/busy past `t2_ack_timeout`-style ack timeout or quota-paused
- **THEN** lanes fall to the next worker tier only with a posted fallback (`Fallback: <lane> tier1→tier2 because <reason>`)

### Requirement: Buffer Registration and Routine-Traffic Routing
If declared, launch a cheaper-pool buffer (default pi `@pi-buffer`)
with `--role buffer --mode peer --auto-compact` set at launch via env
(`AGENT_BUS_ROLE=buffer`; adapter re-registers on restart); roster
states trigger. MUST NOT register `--role worker --mode subagent-host`
(auto-claims `queue:*/worker` slices → author). Routine posts address
buffer L0/L1; orchestrator L2 decisions only. Orchestrator-internal
subagents MUST NOT do L0/L1.

#### Scenario: Heartbeat storm during a wave
- **WHEN** workers heartbeat/READY and routine posts mention the buffer
- **THEN** the buffer acks and accumulates them — zero per-message orchestrator turns

#### Scenario: Fanout never claimed by buffer
- **WHEN** a wave fanouts slices to `queue:any/worker`
- **THEN** the buffer (role=buffer, mode=peer) does not claim them — it is never routed implementation work by queue subscription

### Requirement: Buffer Brief Protocol and Exposure Limits
The buffer SHALL wake the orchestrator only with batched `DECISION`/
`DIGEST` briefs (≤4096B, SHA/evidence cited) and immediate `EXCEPTION`
blockers. v1 has NO sender-filter mute: per-sender mute would strand
leader-routed results/blockers and `system:daemon` alerts at stored-low
(`system:*` exemption = separate code change). Routing is by addressing
convention; verdict posts use one post, two mentions (buffer+integrator);
filtered `@mention` wakes skip silently — silence ≠ delivery.

#### Scenario: Blocker bypasses batching
- **WHEN** a lane hits a blocker needing an orchestrator decision
- **THEN** the buffer forwards it immediately as EXCEPTION/`decision.needed`, and the reply routes execution back through the buffer

#### Scenario: Brief without evidence
- **WHEN** a brief lacks SHA/evidence path for a gate claim
- **THEN** the orchestrator treats it as an unverified CLAIM and the critic flags it

#### Scenario: Daemon alert and leader-routed reply under routine addressing
- **WHEN** a daemon `WORKER_STALLED` urgent alert fires, or a worker `blocker` auto-routes to the live leader (section 1)
- **THEN** it reaches the leader directly (no mute in v1) — the buffer neither swallows nor is required to relay it

#### Scenario: Digest disagrees with board
- **WHEN** a DIGEST's gate/lane claims contradict board posts
- **THEN** the board wins, the critic flags the mismatch in its next audit, and the buffer re-issues a corrected digest

### Requirement: Buffer Limits and Succession
The buffer SHALL NOT hold leader epoch while the holder lives, verify work
it dispatched, or run epoch-fenced/master-scoped ops (`fanout`, `cancel`,
`lease`, swarm) — it posts intent drafts for integrator/leader to execute.
Its durable state is handoff/ledger files, not its auto-compacted context.
On orchestrator credit death it succeeds only via human `leader transfer
--to <buffer>` or the orchestrator's pre-emptive `leader release`.

#### Scenario: Orchestrator credit death with buffer alive
- **WHEN** the orchestrator exhausts credits mid-run and its process/heartbeats still live
- **THEN** no autonomous epoch claim is possible (exit 5); a human runs `leader transfer --to <buffer>` (or the orchestrator pre-released), the buffer announces takeover and continues from handoff/ledger files without transcript replay

#### Scenario: Buffer stops mid-run
- **WHEN** the buffer goes offline/quota/compaction-loses state mid-run
- **THEN** routine traffic falls back to a second buffer or the integrator (never `queue:any/worker` — workers would claim routine acks as tasks); blockers bypass directly to the leader — the run MUST NOT stall waiting for the buffer

#### Scenario: Tiered orchestration supersedes buffer
- **WHEN** the roster declares tiered orchestration with a cheap tier-1 orchestrator (O1, pi) holding the epoch
- **THEN** routine traffic addresses O1 and no separate buffer peer is registered; the buffer pattern applies only when no cheap O1 is declared (owner Q: keep/drop section 10.8)

#### Scenario: Stale-epoch fanout attempt
- **WHEN** any session runs an epoch-fenced op with a superseded epoch after takeover
- **THEN** it fails STALE_EPOCH (exit 6) and MUST re-sync to the current leader epoch before retrying; the buffer MUST NOT borrow the leader's epoch

#### Scenario: Buffer asked to verify its own dispatch
- **WHEN** a slice dispatched by the buffer reaches verification
- **THEN** a distinct verifier session MUST run T1 — the buffer coordinating it does not count as verification
