# Decision: 19 Model switch handlers

Weighing half. O = src/agent_bus, P = port/src, CI = cleanroom/src, CS = cleanroom/Agent-Bus-TypeScript-SPEC.md. Binding: 01 (union minus schema compat, features not codes, clean-room wins except P5/P6/P7/P9, both modes, spec amended per checkpoint).

## 1. Fact corrections

- F5 verified: port mirrors orig. P messaging.ts has `pending_resume` (1228), spool id `<sid>:modelset:<gen>` (1279), MODEL_SWITCH_STALE (1327), `confirm_model_applied` (1343), `model.applied` audit (1369), `model.manual_override` (1425); P firewall.ts:310-360 pi-only (non-subagent) check; P db.ts carries desired_model / gen / failed_gen. Inherited-on-re-register logic at P messaging.ts:640-648 (and orig). No port divergence found.
- F7 wrong on listen-off: CI `live()` (domain.ts:188) = not stopped, seen within 300 s, verified. It ignores `listen`, so a listen-off live pi target is ACCEPTED today (as an ordinary set, no label); only stopped or stale-heartbeat targets are refused. Clean-room peers do have a `listen` boolean (domain.ts:34).
- F2 gap: orig splits unreachable states. `offline` (no resume slot) is REJECTED (UNREACHABLE); `stopped` (has resume slot) or listen off is ACCEPTED as `pending_resume` (O messaging.py:779-795). Clean-room has no resume slot yet (tombstones/resume checkpoint), so the stopped half depends on that checkpoint.
- F7 addition: the clean-room adapter is a separate principal kind (`adapter`, service.ts:136, 455-470) bound to the session incarnation, distinct from `session` kind. `whoami` is already in the adapter scope, so a reconcile read exists today. Confirmations by the real pi process (the adapter) are impossible until `model.applied|failed|cleared` are added to the adapter scope. So drafter Q3-B is not "widening"; it is the clean-room form of "attested self".
- F6 spec/CLI caveat: CLI.md:26 marks `model` Disabled in managed and CS:99 says no automatic model delivery. These are the v1 scope cut (ticket 03), not an intent to keep it off; the CS requirement (1334) is mode-neutral. Delivery of a model change is a state read, not a model turn, so CS:99 is not violated.

## 2. Questions

### Q1 Scope by mode
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A both modes, unfenced | Meets 01 Q4/Q14; CS:1334 is mode-neutral; no race cited for fence (03) | agent-for-others needs leader+epoch in managed (rides unfence checkpoint) | 0.60 |
| B phased: human/self first, leader path later | Smaller first slice | Phasing is slicing (ticket 25), not a semantic choice; end state same as A | 0.30 |
| C standalone only | Matches CLI.md:26 | Violates dual-mode rule; needs recorded exception | 0.10 |

Pick A: all four ops in both modes; remove `model.` from the managed fence. Slice order is ticket 25's call (leader/epoch path lands with unfence).

### Q2 Confirmation semantics
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A orig: applied sets active model + clears desired; failed keeps desired + records failed gen; cleared drops desired; stale gen = no-op result, gen ahead of desired = refused | Matches spec scenario (stale cannot overwrite) and adapter retry suppression | none | 0.75 |
| B as A but ahead-gen also no-op | Simpler | Hides a bogus confirmation; codes not parity so both pass | 0.15 |
| C drop failed-gen state | Less state | Loses reconcile after restart (adapter in-memory failed gen vanishes) | 0.10 |

Pick A. Active (effective) model changes only on applied; applied model = reported model, else desired minus thinking suffix, else unchanged.

### Q3 Who may confirm
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A' verified, live principal bound to the target session, kind session OR adapter | Clean-room form of attested self; the adapter is who applies | adds 3 ops to adapter scope | 0.65 |
| A session kind only | Narrowest | Real adapter cannot confirm (see F7 addition) | 0.15 |
| C plus human override | Unsticks pending | Contradicts spec "attested confirmation" and orig; clearing is `cleared` by the local user via the session | 0.20 |

Pick A'. Humans and other sessions refused; nothing written.

### Q4 Accepted targets
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A pi, non-subagent only; others refused, no write | Orig + CS "unsupported identified without state changes"; no verified apply path elsewhere (08) | none | 0.85 |
| B per-profile capability flag | Future-proof | No second consumer (YAGNI) | 0.10 |
| C any capable adapter | -- | No evidence | 0.05 |

Pick A.

### Q5 Form of `model set`
| Option | Pros | Cons | Weight |
|---|---|---|---|
| B orig: explicit target (hard failure) + project fleet (accepted and rejected-with-reason lists; success iff >=1 accepted) | Union feature Q4/Q5; rejected entries are required by "identified" | more output | 0.80 |
| A single target | Today's code | Drops fleet form | 0.15 |
| C silent omission | -- | Violates spec | 0.05 |

Pick B.

### Q6 Authority over others
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A orig: attested self-switch free; others need live project leader, caller = holder, exact integer epoch; orchestrator mode grants nothing; human bypasses | Union; skill text depends on it; epoch rule already decided (01 Q11) | needs managed leader/epoch | 0.75 |
| B human only + self | Smaller | Removes leader workflow | 0.25 |

Pick A.

### Q7 Recipient sender filters on others' targets
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A apply (orig): denied = rejected entry in fleet, error if explicit | Recipient protection, union | slightly more code | 0.60 |
| B skip (clean-room today) | Simple | Drops an orig safety feature; spec silent so no conflict to win | 0.40 |

Pick A. OWNER-JUDGEMENT (spec silent; evidence is orig only). Self-switch and human skip it.

### Q8 Generation model
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A per-session id monotonic gen + failed gen, survives re-register of the same session; confirmations must come from the current incarnation | Pending switch survives stop/resume (the point of pending_resume); matches orig inherit logic; satisfies CS:129 via incarnation-checked confirmer | | 0.65 |
| B reset per incarnation | Literal CS:129 | Loses pending switches on resume; reconcile would never fire | 0.30 |
| C global counter | -- | no source | 0.05 |

Pick A. Desired state belongs to session identity; incarnation binding applies to who may confirm.

### Q9 pending_resume (Q4=A, Q5=B)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A accept live listen-off and stopped (resume slot) targets; per-target outcome `pending_resume`; offline-without-resume refused | Orig; lets operator pin a sleeping worker | stopped half needs resume checkpoint | 0.65 |
| B refuse stopped and listen-off | Today's stopped behavior | Drops row Q7 | 0.15 |
| C accept listen-off only as `queued`, refuse stopped | Fits today's code | Splits orig label | 0.20 |

Pick A. It is an outcome label of `set`, not a session status. Stopped acceptance is gated on the resume checkpoint existing.

### Q10 Reconcile channel (Q9=A)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A adapter reads own `whoami` (desired, gen, failed gen) at start, listen-on, and on its existing heartbeat/wait cycle; applies if gen > failed gen and current != desired | whoami already in adapter scope; no new plumbing; works both modes; covers stopped | latency = heartbeat period | 0.65 |
| B A plus dedicated wake at set time | Prompt | New delivery plumbing, not needed for correctness; model change at idle anyway | 0.25 |
| C wake only | -- | Misses while stopped | 0.10 |

Pick A. `whoami` must expose desired, generation, failed generation in both modes.

### Q11 Pi adapter work
| Option | Pros | Cons | Weight |
|---|---|---|---|
| B bus handlers + fake adapter principal here; pi apply/confirm/reconcile (port of orig index.ts:247-330: highest-pending gen, skip <= failed, apply at idle, MODEL_NOT_FOUND / NO_AUTH failures) listed as an explicit deliverable of the real-host checkpoint (16) | Needs real pi API; keeps bus testable | must not be forgotten | 0.70 |
| A all here | One place | Couples to real-host work | 0.30 |

Pick B.

### Q12 Visibility
Pick A (0.8): status shows `desired=<model>#<gen>` plus failed marker; audit records requested/applied/failed (with reason)/manual override. B status-only (0.2) drops orig audit.

### Q13 Ref validation
Pick A (0.85): `<provider>/<id>[:thinking]`, thinking in off|minimal|low|medium|high|xhigh|max, validated before any write. B any token (0.15) lets junk pin.

### Q14 Spec amendment
Pick A (0.8): amend spec in the same OpenSpec change (01 Q15): add pending_resume, failed retention, manual cancel, fleet form, leader/epoch rule. B ADR-only 0.2. No conflict with spec text, only silence.

### Q15 Proof
Pick A (0.9): scenarios per rows Q4-Q8 in both modes; confirmer = verified session/adapter principal; second incarnation for stale gen; refusal scenarios for non-pi, subagent, human confirmer, wrong session, no-epoch agent. B moot (Q1=A).

## 3. Answer draft

- Scope: set/applied/failed/cleared in both modes; remove `model.` from managed fence (CLI.md:26 and CS:99 are v1 cuts, not intent).
- Set: validated `<provider>/<id>[:thinking]` before any write; pi non-subagent targets only, others refused with nothing written; explicit target (hard failure) and project fleet form (accepted + rejected-with-reason, success iff >=1 accepted); bumps per-session generation.
- Authority: human, or agent self-switch; others need live leader, holder, exact integer epoch (orchestrator grants nothing); recipient sender filters apply to others' targets.
- Generation: per session identity, survives re-register; failed generation kept beside it.
- Confirmations: only the target's verified principal (session or adapter kind; humans and others refused). applied sets active model and clears desired; failed keeps desired and records failed gen with reason; cleared (manual override) drops desired; stale gen = no-op, ahead = refused.
- pending_resume: per-target outcome for listen-off or stopped (resume-slot) targets; offline-without-resume refused. Reconcile = adapter reads own whoami (desired/gen/failed gen) at start, listen-on and heartbeat cycle; no new wake channel.
- Status shows `desired=<model>#<gen>`; audit requested/applied/failed/manual-override.
- Bus handlers tested with a fake adapter principal here; pi apply/confirm/reconcile logic is an explicit deliverable of the real-host checkpoint.
- Spec amended in the same change; scenarios in both modes.

## 4. Map gist

- [Decide model switch handlers](issues/19-model-switch-handlers.md): all four ops in both modes (managed fence lifted); pi non-subagent only, set validated before write, explicit + fleet forms, leader/epoch for others, sender filters kept; per-session generation with failed gen; only the target's verified session/adapter principal confirms (stale no-op, applied sets active, failed retains, cleared cancels); pending_resume for listen-off/stopped, reconciled by adapter whoami read; pi adapter apply logic lives in the real-host checkpoint.

## 5. Glossary

Reword "Model Switch" (drop schema column names and spool detail):
**Model Switch**: A generation-versioned request that a pi session use a different model. The recorded request never changes the session's reported model; only the target's own verified confirmation of the current generation does. A failed attempt keeps the request pending for retry, a manual model change by the local user cancels it, and an older generation's confirmation cannot overwrite a newer request. A target that is stopped or not listening accepts the request as pending until it resumes. Only non-subagent pi sessions are eligible; other targets are refused and nothing is recorded.
_Avoid_: model pinning (quota resume), forced model change

New term (needed because "pending_resume" appears in outcomes): **Pending Resume**: per-target outcome of a Model Switch for a target that cannot apply it yet (stopped or not listening); applied after the target returns. Not a session state. _Avoid_: queued switch.

## 6. Decision records

None. Choices are reversible slice-level semantics following orig and spec.

## 7. Follow-ups

- New question (add to ticket 25 slicing or the unfence checkpoint): sequencing of the agent-for-others leader/epoch model-set path relative to managed leader/epoch availability. Blocked by: 11 resolved, 25.
- Dependency note: stopped-target acceptance needs the tombstones/resume feature (inventory); if sliced later, ship listen-off pending_resume first and stopped second.
- Fog (Not yet specified): `model set` fleet-form rejection reason vocabulary and per-target result format (features only; left to implementer); how the adapter identifies "idle" across managed pull vs standalone.
- Out of scope here: applying models on claude/opencode/agy (08, 16); tier ladders and model-vendor routing (slice/verify tickets); usage report/summary rows Q9-Q11; automatic model-turn injection (CS:99); port fixes (out of scope per 01).
