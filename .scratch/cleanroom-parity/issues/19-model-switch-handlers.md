# Decide model switch handlers
Type: grilling
Status: resolved
Blocked by: none

## Question
model.applied/failed/cleared parse but have no handler. What are their semantics (generations, who may confirm, pending_resume for stopped targets) in both modes, and which non-pi targets are refused? (see research/union-feature-inventory.md rows tagged pending)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/19-questions.md and grilling/19-decision.md (full option tables there).

- Scope: set/applied/failed/cleared in both modes; remove `model.` from managed fence (CLI.md:26 and CS:99 are v1 cuts, not intent).
- Set: validated `<provider>/<id>[:thinking]` before any write; pi non-subagent targets only, others refused with nothing written; explicit target (hard failure) and project fleet form (accepted + rejected-with-reason, success iff >=1 accepted); bumps per-session generation.
- Authority: human, or agent self-switch; others need live leader, holder, exact integer epoch (orchestrator grants nothing); recipient sender filters apply to others' targets.
- Generation: per session identity, survives re-register; failed generation kept beside it.
- Confirmations: only the target's verified principal (session or adapter kind; humans and others refused). applied sets active model and clears desired; failed keeps desired and records failed gen with reason; cleared (manual override) drops desired; stale gen = no-op, ahead = refused.
- pending_resume: per-target outcome for listen-off or stopped (resume-slot) targets; offline-without-resume refused. Reconcile = adapter reads own whoami (desired/gen/failed gen) at start, listen-on and heartbeat cycle; no new wake channel.
- Status shows `desired=<model>#<gen>`; audit requested/applied/failed/manual-override.
- Bus handlers tested with a fake adapter principal here; pi apply/confirm/reconcile logic is an explicit deliverable of the real-host checkpoint.
- Spec amended in the same change; scenarios in both modes.
