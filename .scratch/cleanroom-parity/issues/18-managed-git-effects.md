# Decide managed applicability of git effects
Type: grilling
Status: resolved
Blocked by: none

## Question
The spec disables wave landing and destructive maintenance (worktree remove, gc, prune) in managed v1 (spec L1291, L1324), but the charting decisions want every adopted row tested in both modes. Which git-effecting operations run in managed mode, under what human authorisation? (see research/union-feature-inventory.md rows tagged pending)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/18-questions.md and grilling/18-decision.md (full option tables there).

- Managed runs read-only git views plus the additive "newly isolated workspace" subset (worktree create, wave open, per-slice worktrees); integrate, land, remove, cleanup, gc, reap-peer and prune-targets are refused in managed v1 and standalone-only. Reason: matches CS:1291/1324 (clean-room wins); F2 external-effect profile stays future.
- Q14 "both modes" is met by one scenario matrix; refused rows assert the managed refusal. Spec gets a small clarifying delta (command-by-mode rows), no reversal.
- Refusal is at the service boundary incl. generic dispatch paths, listed in the command-by-mode and per-host matrices, and blocks dependent adapters from advertising it.
- Managed create runs in the unsandboxed daemon on a bounded slot outside the writer transaction: lease reservation first, outcome after; compensation removes only paths the attempt created; restart leftovers block reuse until the operator clears them (no unattended recovery).
- Managed create/fanout depend on the CP1 unfence; no extra unfence here, git checkpoint sequenced after CP1.
- Standalone human authorisation = operator credential plus the target named on the command (expected OID, or worktree path + HEAD), revalidated at execution, dry-run first; no minted tokens.
- `--force` becomes a standalone-only, operator-credentialed, target-named exception recorded in audit; never in managed; `--merged-into` goes to 15/23.
- Landing (standalone) = ff-only to the exact OID with a verifier approval for the current tip; a moved tip needs fresh approval or the exception.
- Destructive peer/worktree/build-output maintenance follows one rule: refused in managed, standalone opt-in with the same authorisation, two-tick reap, leader opt-ins.
- Audit event per authorised effect (actor, target, outcome, exception flag); no console view here.
