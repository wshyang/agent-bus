# Design: wave-operating-playbook

## Context

Evidence base: AAI3 Platform Sprint (Dec 2026) — agy orchestrator transcript
(3,792 lines; full path in proposal.md), pi/claude session logs, bus board,
AAI3 investigation 2026-12-11 (snapshot predates the final exhaustion and
critique Pass #2), and
`/Users/SIAW_Woei_Shyang/Downloads/AAI3/.agent-bus/handoff/coordinator-critique.md`
(Pass #1/#2). Root causes were
operational, not plumbing: roles concentrated in one harness/credit pool
(agy was orchestrator *and* both Tier-2 reviewer seats), gates invented or
relaxed silently, review scope unregistered, no checkpoint/succession, and
the scarcest-context session assigned the highest-frequency work (acks,
relays, disk checks).

## Decisions

### 1. Convention in SKILL.md, not code or DSL

v1 is skill text (§10 + §10.8). Rationale: the failure modes are judgment and
routing discipline; the bus already enforces sequence/identity where it can
(verifier gate, epoch fencing, `REVIEW_PENDING`). Inline in `SKILL.md`
because the agy and claude adapters copy that single file into their plugin
bundles — a sibling file would never reach agy/claude sessions. Distribution:
existing `install.sh` (runtime sync + per-harness adapters).

### 2. Role separation with posted substitution

Author ≠ verifier (T1 rerun) ≠ Tier-2 (semantic) ≠ integrator; critic is a
read-only sidecar, never a gate. Substitution (offline reviewer → bench peer)
is a board post, never silent. Reviewer absence is detected by ack timeout,
not by waiting. Credit pools are diversified across roles so one vendor's
exhaustion cannot kill orchestration and review together. Assignment
routing is by MODEL (owner ruling): pi peers by displayed model
(census at pre-flight + milestones), claude/agy by harness brand
(model=None acceptable). Independence is by session, not vendor —
playbook runs should not use `--independent-verify` /
`wave integrate --review --independent`, which refuse luna/muse-ember
implementers and model-less claude/agy peers (gaps G2/G3).

### 3. Bounded review: freeze + severity bar + cap

Pre-registered review scope; freeze when internal review clears; post-freeze
sweeps are a new wave. Critical (security/data-loss/auth-bypass/correctness)
blocks landing; adjacent Highs become follow-up slices unless the human
pulls them in. Fix rounds capped per reviewer tier (default 2), then
escalate; the integrator (O1 if declared) owns the count, carried as
`round=<n>` on `[#review-t2]` posts. The reviewer ladder escalates
bottom-up by model tier (owner ruling): lowest tier reviews exhaustively
first, a higher tier's REQUEUE re-enters at the lowest tier, and tiers
see only SHA-pinned code lower tiers cleared. The highest tier (default
Opus, fresh read-only) runs once at freeze only — never per-slice.

### 4. Checkpoint-first succession

Milestone checkpoints (`leader checkpoint` + handoff file) are the durable
orchestrator state; interim checkpoints at the roster-declared
`checkpoint_every` interval. Successor intake = checkpoint + handoff
reports + board. Succession is conditional on holder liveness: claim the
next epoch only if holder pid dead/TTL expired; while the holder's process
lives (credit-dead but adapter-heartbeating, lease renewing) claim fails
LeaderConflict (exit 5) — the paths are human `leader transfer --to
<successor>` (force; section 7) or the holder's pre-emptive `leader
release` written into its checkpoint procedure before a known budget
limit. With tiered orchestration (D5) the transfer target is the next
O1-tier peer; oversight tiers never take the epoch implicitly.
Auto-expiry on quota pause would be a code change (separate proposal).

### 5. Tiered orchestration + optional buffer seam (token-cost routing)

Route by wake cost: an agy turn re-pays full context, so routine traffic must
not address agy at all. Owner amendment (2026-12-12): with tiered
orchestration the cost problem largely disappears — O1 (deepseek-flash:max
pi) holds the epoch and is woken for all routine traffic; O2 (agy) gets
batched DIGEST at milestones + decision.needed only; O3 (opus) freeze/
land/escalations only; wake budgets per tier in the roster, audited by
the critic; census (`agent-bus --json peers`) at pre-flight + milestones
maps pi peers to ladders (model=None pi gets no tier-sensitive role).
The buffer seam below then applies only when no cheap O1 is declared
(e.g. an agy-led run) — kept optional pending owner keep/drop ruling.

- **L0 daemon/scripts (0 tokens):** disk/prune/stall housekeeping via §9
  daemon probes and `monitor`; threshold-triggered, never a fixed cron
  waking the orchestrator model.
- **L1 buffer (cheaper-pool peer, default pi):** register `--alias
  pi-buffer --role buffer --mode peer --auto-compact`, set at launch via
  env (`AGENT_BUS_ROLE=buffer …`) — the pi adapter re-registers on
  `session_start`, so a one-off register reverts to `peer` on restart.
  NEVER `--role worker
  --mode subagent-host`: that subscribes to `queue:*/worker` and auto-claims
  fanout slices, making the buffer an author. Owns routine acks,
  board/handoff watching, CLI-syntax probes, chores, ledger/checkpoint
  drafting, digest summarization, intent drafts (integrator/leader execute
  all epoch-fenced fanout — the buffer never runs master-scoped ops). Routine
  posts @mention the buffer; verdict posts mention buffer+integrator in
  one post (one post, two mentions).
- **L2 oversight tiers (agy O2 / opus O3):** seam pins, dispatch/unstick, gate changes,
  freeze/land, Opus dispatch, escalation. Receives only `DECISION`
  (urgent, sparse), `DIGEST` (normal, batched per milestone), `EXCEPTION`
  (blocker, immediate) briefs ≤4096B citing SHA/evidence.
- **No filter backstop in v1:** sender mute is per-sender (not
  per-kind/priority) and would strand leader-routed `task.result`/`blocker`
  replies (section 1 auto-routes to live leader) and `system:daemon` urgent
  alerts (stalls/429s) at stored-low unseen — repeating AAI3's unacked-
  unseen failure. A `system:*` exemption is a separate `filters.py` change.
  Routing is addressing convention only; filtered `@mention` wakes skip
  silently for the sender, so silence ≠ delivery.
- **Buffer limits:** not leader while holder lives, never verifier for work
  it dispatched, never runs epoch-fenced ops, internal orchestrator
  subagents (same credit pool) must not do L0/L1 work. Durable state is
  handoff/ledger files — `--auto-compact` erases buffer context, so the
  buffer must never be the sole holder of wave state. Critic audits digests
  vs board (board wins on disagreement); buffer down → second buffer /
  integrator fallback (never `queue:any/worker` — workers claim tasks),
  blockers bypass to leader.
- **Succession (conditional):** on O1 credit death succession is via human
  `leader transfer --to <next O1-tier peer>` (buffer only if it is that
  peer) or the
  orchestrator's pre-emptive `leader release` (see D4); it then continues
  from handoff/ledger files — no transcript replay, but also no autonomous
  epoch claim while the dead holder's process heartbeats.

### 6. Deferred: daemon-side digest coalescing

If convention proves insufficient (orchestrator wake count / % of
housekeeping tool calls not falling), a follow-up change may batch board
notices into digest notices in the §9 sweep. Explicitly out of v1 scope.

## Risks

- Buffer as trusted summarizer: a dropped/garbled digest hides a gate
  failure → mitigated by SHA/evidence citation + critic audit.
- Buffer bottleneck/SPOF → second buffer or integrator fallback;
  blockers bypass batching. With O1 tiered orchestration the SPOF moves
  to O1 — mitigated by checkpoints + transfer procedure.
- Convention non-compliance is unenforced in v1 → accepted; existing
  mechanical gates (verifier independence, epoch, REVIEW_PENDING) remain
  the hard floor.
- SKILL.md context cost: §10/§10.8 bloat a file every session loads. Inline
  kept for v1 because claude/agy adapters copy only `SKILL.md`; a sibling
  `wave-playbook.md` + 2-line `cp -R` adapter change is the revisit path if
  the section grows (owner's call).
- Direct leader-routed replies/alerts bypass the buffer by design (§1
  auto-routing, daemon alerts) → accepted exposure in v1; buffer is a
  convention seam, not a filter.
