# Proposal: wave-operating-playbook

## Why

The `wave-playbook` change delivered plumbing (`wave open|fanout|integrate|land`)
and deliberately left operating discipline to the master ("No playbook DSL").
A full AAI3 Platform Sprint run (Dec 10–11, ~3,800-step agy orchestrator
transcript) showed what masters left to improvisation costs:

- The Tier-2 review gate was invented mid-flight; Reviewer-B vanished without
  an ack timeout, and verifier/implementer peers silently became Tier-2.
- After 8/8 slices landed green, an unregistered review explosion (15 reviews)
  expanded scope into 7 new fix lanes at the moment the orchestrator died.
- The agy orchestrator burned its credits on low-value churn: 30-min disk-check
  cron wakes re-paying ~373k cache-read tokens per wake (~2.2k fresh input;
  AAI3 investigation 2026-12-11:115), hand-acking every heartbeat,
  relaying every READY/LANDED, vendor/`--help` chores. It died with
  `RESOURCE_EXHAUSTED` (429) holding leader epoch 3, no checkpoint, a stale
  swarm ledger (0/8 while the board said LANDED), and succession required a
  human-directed pi takeover replaying its transcript.
- The only codified SOP lived in a per-conversation scratch/brain dir peers
  could not read.

Evidence sources (post-snapshot claims included): agy orchestrator transcript
`~/.gemini/antigravity-cli/brain/10ca8cc1-8420-4754-8b11-3b519f4d9a11/.system_generated/logs/transcript.jsonl`
(3,792 lines; the Dec-11 investigation snapshot at 3,167 lines predates the
final exhaustion, the 15-review expansion, and critique Pass #2);
AAI3 `.agent-bus/handoff/coordinator-critique.md` (Pass #1/#2);
AAI3 pi takeover session 2026-12-11 (`01a266ff-0218-747d-b68b-7298a32dae22`).

## What changes

Codify the operating discipline into the agent-bus skill itself
(`skills/agent-bus/SKILL.md`, the one file every harness adapter distributes),
so all future runs inherit it:

1. **Wave Playbook (new SKILL.md §10)** — pre-flight leader claim, seam pinning,
   mode declaration (`wave` vs `rolling`), named roster with fallbacks;
   per-slice pipeline `READY → VERIFIED (T1) → APPROVED-T2 → LANDED` with
   author/verifier/Tier-2/integrator independence and posted substitutions;
   review freeze, Critical-only blocking bar, capped fix rounds (count owned
   by integrator/buffer, `round=` on verdict posts), one fresh
   different-vendor (default Opus) 2nd-opinion at freeze; a scheduled
   read-only critic sidecar with roster-declared ack SLA (re-pings owned by
   buffer/integrator, not the orchestrator); milestone checkpoints
   (roster-declared `checkpoint_every`) and quota/succession procedure
   (claim only if holder dead; else human `leader transfer` / pre-emptive
   `leader release`); fixed verdict
   templates and anti-patterns. (Drafted in the working tree; this proposal
   formalizes it for review/commit.)
2. **Buffer seam (new SKILL.md §10.8)** — a dedicated cheaper-pool peer
   (default pi, `@pi-buffer`, registered `--role buffer --mode peer
   --auto-compact` — never `--role worker --mode subagent-host`, which
   auto-claims `queue:*/worker` slices) absorbs high-frequency low-value
   traffic (routine acks, board watching, CLI probes, chores,
   ledger/checkpoint drafting, digest summarization) on its own token pool.
   Routine posts address the buffer, not the orchestrator, by convention;
   v1 has NO sender-filter mute backstop (mute is per-sender and would
   strand leader-routed results and `system:daemon` alerts). The buffer
   wakes the orchestrator only with batched `DECISION` / `DIGEST` briefs
   and immediate `EXCEPTION` blockers, citing SHAs/evidence, and never runs
   epoch-fenced ops or verifies its own dispatches. Deterministic
   housekeeping goes to the existing daemon (L0), buffer-handled
   judgment-lite work to the buffer (L1), decisions stay with the
   orchestrator (L2). On orchestrator credit death the buffer succeeds
   only via human `leader transfer --to <buffer>` or the orchestrator's
   pre-emptive `leader release` — its durable state is handoff/ledger
   files, not its auto-compacted context.

## Non-goals

- No new CLI commands, schema, or playbook DSL/JSON (honors the
  `wave-playbook` non-goals); the bus still never builds or tests.
- No daemon-side digest-coalescing code in v1 — convention first; if proven
  insufficient, it becomes a separate change.
- No per-slice 2nd-opinion reviews, no unbounded review rounds.
- No sender-filter mute/`system:*` exemption and no quota auto-expiry of
  leader leases — both are code changes (separate proposals if wanted).

## Impact

- `skills/agent-bus/SKILL.md` only: §6 cross-reference, new §10, new §10.8.
  Distribution rides the existing install path (`install.sh` → runtime →
  pi package / claude+agy plugin copies / opencode symlink); no adapter or
  installer changes.
- No `src/` changes in v1; no schema migration; existing exit codes unchanged.
- Sessions that ignore the playbook behave exactly as today (convention,
  not enforcement) — enforcement stays with existing verifier-gate/epoch
  mechanics.
- Caveat: `install.sh` copies the working tree, so the uncommitted §10 draft
  already reached installed runtime/plugin copies; installed copies must be
  refreshed (`install.sh`) after these revisions land, before the installed
  text is relied on.
