# Grilling questions: 19 Decide model switch handlers

Drafting only. No picks, no weights. Paths are relative to the repo root unless noted. O = src/agent_bus, P = port/src, CI = cleanroom/src, CS = cleanroom/Agent-Bus-TypeScript-SPEC.md.

## 1. Facts

F1. Inventory rows: Q4 (model set, generation, pi-only, `--to`, fleet form, epoch for agents, human bypass), Q5 (non-pi rejected without write), Q6 (applied/failed/cleared), Q7 (pending_resume), Q8 (status shows desired#gen; clean-room partial, tagged adopt). Q4-Q7 are `pending:Decide model switch handlers`. `.scratch/cleanroom-parity/research/union-feature-inventory.md` lines 269-272, finding 5 (line 20).

F2. Orig `request_model_switch` (O messaging.py:703-833):
- Model ref validated first, before any write (`<provider>/<id>[:thinking]`, thinking in off|minimal|low|medium|high|xhigh|max; O firewall.py:135-155).
- Human caller: `human:*`, project from `--project` or detected. Agent caller must be PID-attested (`caller_verified is True`) and may only target its own project (messaging.py:714-726).
- Targets: `--to` (session id or `@alias`) = one explicit target, any failure raises; no `--to` = every session in the project (fleet form), failures become `rejected` entries with codes (messaging.py:728-790).
- Rejected: non-pi harness or pi subagent (`check_model_switch_target`, firewall.py:158); offline (UNREACHABLE); sender filter not allow (FILTERED, only for others' sessions).
- Status per accepted target: `pending_resume` if session status = stopped OR listen_mode = off, else `queued` (messaging.py:795).
- Agent authority: attested self-only switch needs nothing more; otherwise a live project leader, caller = holder, and exact `--epoch` (else StaleEpoch); `mode=orchestrator` grants nothing (messaging.py:797-806; SKILL.md:169).
- Write per target in one tx: `desired_model = X`, `desired_model_gen = gen+1`, one spool wake `{id: "<sid>:modelset:<gen>", post_action: "set_model", model, generation}`, audit `model.set_requested` (messaging.py:808-829).
- CLI exit 0 iff at least one accepted, else 2 (cli.py:1911). Codes/exit codes are out of the parity contract (01 Q3b).

F3. Orig confirmations (O messaging.py:832-885, cli.py:1920-1935):
- Caller must be the session itself and PID-attested; `human:*` refused. Generation greater than desired_gen -> MODEL_SWITCH_STALE (error). Generation less than desired_gen -> returns `status: stale`, no write.
- `applied`: `sessions.model = actual` (given model, else desired minus thinking suffix, else old), `desired_model = NULL`; audit `model.applied`. `desired_model_gen` stays.
- `failed`: `desired_model_failed_gen = gen`; desired stays (pending for reconcile); audit `model.failed` with reason.
- `cleared`: `desired_model = NULL` only; audit `model.manual_override` (a manual `/model` cancels the switch).
- Glossary entry "Model Switch" (GLOSSARY.md:114-116) already states this: `sessions.model` changes only on attested applied.

F4. Orig pi adapter (adapters/pi/index.ts:247-330): keeps only the highest pending generation; skips gens <= failedModelGen; applies at idle/agent_settled; looks up model in the pi registry; on missing model or no auth calls `model failed` (reasons MODEL_NOT_FOUND, NO_AUTH); on success calls `model applied --model <actual>`; then thinking level. `reconcileDesiredModel` reads `whoami` (desired_model, gen, failed_gen) after register or listen toggle, covers records missed while listen=off or stopped, and skips if current model already equals desired (index.ts:308-330). So pending_resume is a status label only; the real reconcile is the adapter pulling whoami at session start / `/bus-listen`.

F5. Port mirrors orig (port/src/messaging.ts, firewall.ts, cli.ts grep hit); no port finding recorded for model switch in this pass. Not re-diffed line by line.

F6. Clean-room spec: one requirement (CS:1334-1340). "Only eligible Pi sessions SHALL accept desired model generations. Updating desired state SHALL NOT change the reported active model until the target's attested confirmation of the current generation. Unsupported targets SHALL be identified without state changes." Scenario: stale generation success after a newer request leaves the new request pending and active model not overwritten. Task 6.1 lists "Pi generations" (CS:1467); CS:1678 lists `model set/applied/failed/cleared` with "desired versus effective model, generation, per-target status". The spec does NOT mention pending_resume, epoch/leader rule, fleet form, failure retention, or manual cancel. CS:99 + CLI.md:47: "no automatic model delivery"; managed v1 pull-only.

F7. Clean-room code today:
- Parse only: `model.set` args `session model project`; `model.applied|failed|cleared` arg `generation` (CI commands.ts:68-71). No `reason`, `model` or `to` fields on confirmations.
- `model.set` handler (CI service.ts:273-282): human only; one explicit target (`resolve`); target must be `pi:` prefix, live, not nested; `p.desired = model; ++p.generation`; no epoch/leader path, no fleet form, no spool/wake record, no audit, no sender-filter check, no model-ref format validation beyond `name.parse`.
- Confirmations fall to `fail("unsupported profile")` (CI work.ts:383).
- Peer state has `model: ""`, `desired`, `generation` (service.ts:109-111); listed in peers (service.ts:173-175). No failed-generation field; no per-session "stopped" status other than `p.stopped` timestamp; `model.set` requires `live`, so stopped and listen-off targets are refused today, not pending (live definition not re-read here; check at plan time).
- Managed fence regex includes `model.` (service.ts:447-453): all four ops refused in managed mode. CLI.md:26 table: "model | Desired state only, no applied-host validation | Disabled | No" (standalone yes? column reads Disabled in managed, last column No).
- Adapter principal allow-list (service.ts:456-470) has no `model.*`; session-bound principals must be `verified(me)` and live (service.ts:481-488), the clean-room form of "attested self".
- Clean-room pi adapter (cleanroom/adapters/pi/main.ts, decoder.ts) has no model-switch code and no set_model delivery; delivery is pull-only (no spool wake equivalent). The orig pi adapter at adapters/pi/index.ts is the only apply/confirm implementation.

F8. Fence reasoning (ticket 03 + 11): managed workflow is fenced as a v1 scope cut; unfencing needs monotonic time and daemon generation fence; daemon restart = new generation, leases revoked, leader kept only if re-verified. A model switch by an agent for another session depends on leader+epoch (F2), which in managed depends on that unfence.

F9. Delivery (ticket 14): managed = long-poll; standalone = hint file + DB recheck. Orig used spool post_action wakes which the pi adapter drains; clean-room has no spool. A managed set_model has no push channel except what the adapter pulls (inbox/whoami-like read).

F10. Glossary: "Model Switch" exists (GLOSSARY.md:114). Avoid "model pinning" (quota resume `--model`). Term "pending_resume" is not a glossary term.

## 2. Design tree

### Round 1 (answerable now)

Q1. Scope of the four ops by mode.
- A: Both modes, all four, unfenced (remove `model.` from managed fence regex). Needs F8 unfence for the agent-for-others path; matches Q14 dual-mode proof.
- B: Standalone full; managed gets set + confirmations only for human / attested-self, agent-for-others stays refused until leader path exists. Narrower, ties to later unfence.
- C: Standalone only; managed keeps refusing (matches CLI.md:26 and CS:99 pull-only). Smallest, fails the "both modes" rule in 01 Q4/Q14 unless recorded as an exception.

Q2. Confirmation semantics (applied/failed/cleared). Independent of Q1 on rules, dependent on it for modes.
- A: Orig exactly (F3): stale = no-op result, ahead = error; applied sets active model and clears desired; failed keeps desired and records failed gen; cleared drops desired.
- B: Orig plus spec scenario made explicit (stale success never overwrites; newer request stays pending), same as A in outcome but also gen-ahead is treated as no-op instead of error. Features-only contract allows either.
- C: Minimal: applied and cleared only; failed just audited, no failed-generation state. Drops the adapter's retry-suppression after failure (F4: failedModelGen is also kept in-process, so only reconcile after restart differs).

Q3. Who may confirm.
- A: Attested self only, human refused (orig, SKILL.md:169). Clean-room equivalent: verified, live, session-bound principal whose session = target.
- B: A plus the session's adapter principal (service.ts adapter allow-list gains `model.*`), since the adapter process is what actually performs the switch. Widens adapter scope.
- C: A plus human override for operators to clear a stuck pending switch. Departs from orig/spec ("attested confirmation").

Q4. Which targets are accepted vs refused.
- A: pi non-subagent only (orig + clean-room today); everything else refused, nothing written. Matches F2, F6 "unsupported targets identified without state changes".
- B: A plus an explicit capability flag per adapter profile, so a later harness can opt in without code change. Extra concept; inventory/spec gives no second consumer.
- C: Pi plus any harness whose adapter reports a model-set capability (needs real-host profiles, ticket 16). Out of present evidence (opencode/claude/agy have no verified apply path; ticket 08).

Q5. Form of `model set`: single vs fleet, and rejected-entry reporting.
- A: Single explicit target only (clean-room today). Simplest; loses Q4 fleet form.
- B: Orig forms: explicit `--to` (strict error) plus project fleet (accepted/rejected entries with reasons; success iff at least one accepted).
- C: Fleet only expands to eligible pi peers and silently omits others. Violates "unsupported targets identified".

Q6. Authority to switch others (agents). Depends on Q1.
- A: Orig: attested self-switch free; others need live leader, caller = holder, exact epoch; `mode=orchestrator` grants nothing.
- B: Human only (clean-room today); agents may switch only themselves. Drops the leader/epoch path (SKILL.md tier-ladder text relies on "leader runs model set").
- C: A, plus the sender-filter check for non-self targets (orig does this, F2) kept explicit; this is an add-on to A not an alternative: treat as Q7.

Q7. Recipient sender filters on non-self targets.
- A: Apply them (orig); denied = rejected `FILTERED` in fleet, error for explicit.
- B: Skip them (clean-room today); a switch is operator/leader control, not mail.
Notes: filters-before-trust is a spec rule for envelopes (CS:93); model set is not an envelope.

Q8. Generation model.
- A: Per-session monotonic `desired_gen` in session state, bumped per accepted set (orig); failed gen stored beside it.
- B: A, but generation is scoped to the session incarnation (resets on new `inc`), aligned with spec "recipient incarnation" binding (CS:129). Reconcile after re-register cannot inherit an old generation.
- C: Global daemon/project counter. Not in any source.

### Round 2 (depends on round 1)

Q9. pending_resume for stopped or listen-off pi targets. Depends on Q4=A/B and Q5.
- A: Status label `pending_resume` stored with desired; adapter reconciles on session start / listen-on by reading its own state (orig, F4). Requires `set` to accept stopped sessions (clean-room today requires live).
- B: Reject stopped/listen-off targets (clean-room today). No reconcile needed; but a model pin cannot be queued for a sleeping worker.
- C: Accept listen-off (live) as `queued` without label but refuse stopped. Splits orig's single label.
If A: also ask Q10.

Q10. Reconcile channel. Depends on Q9=A and Q1.
- A: Adapter reads own session state on start/listen toggle and acts on desired > failed gen when current model differs (orig whoami read). Needs `desired`, `generation`, `failed generation` exposed to the session's own read in both modes.
- B: A plus a spool-equivalent wake (hint or pending pull item) at set time for live listen-on sessions, so apply occurs promptly at idle. Needs delivery plumbing from ticket 14; managed pull-only means no model turn injection (CS:99), so this is a state read, not a model turn.
- C: Only the wake, no reconcile read. Loses misses while stopped.

Q11. Clean-room pi adapter work. Depends on Q10.
- A: Port the orig apply/confirm/reconcile logic (index.ts:247-330) into cleanroom/adapters/pi; plan lists it as part of this decision's checkpoint.
- B: Leave adapter work to the real-host profile checkpoint (ticket 16); bus-side handlers only, tested with a fake adapter principal.

Q12. Status/audit visibility. Depends on Q2.
- A: Peers/status show `desired=<model>#<gen>` and failed marker; audit records requested/applied/failed/cleared (orig `model.set_requested|applied|failed|manual_override`).
- B: Status only, no audit rows (clean-room has an audit view, service.ts:180+; unknown whether adding event kinds is cheap).

Q13. Model-ref validation on set. Independent but small.
- A: Orig: `<provider>/<id>[:thinking]`, known thinking levels, reject before any write.
- B: Clean-room today: any `name` token, no provider/thinking check.

### Round 3 (cross-ticket)

Q14. Conflict resolution rule check. If Q2 or Q3 picks orig behaviour that differs from the spec text (spec silent on failed/cleared/pending_resume, F6), does the spec get amended in this checkpoint (01 Q15) or is the orig-only behaviour left as undocumented union?
- A: Amend spec in the same OpenSpec change as the handlers.
- B: Record in an ADR only.
Note: no conflict seen with the spec text; it is underspecified, so clean-room-wins does not bite.

Q15. Test proof (01 Q14), depends on Q1.
- A: Scenario per row (Q4-Q8) in both modes where unfenced, using a verified session principal as the confirmer and a second as the stale-generation case.
- B: Standalone scenarios plus managed refusal scenarios only (if Q1 = C).

## 3. Term conflicts / new terms (proposals)

- "Model Switch" exists (GLOSSARY.md:114) and still fits; add "Desired Model" and "Failed Generation" as sub-terms only if Q8/Q2=A. The glossary entry names SQLite columns (schema v10); schema compat is out of scope, so reword to "desired model, generation, failed generation".
- "pending_resume": propose as a per-target outcome of `model set`, not a session status. Do not conflate with session `stopped`/Resume Slot.
- "Attested self" vs clean-room "verified session-bound principal": reuse existing identity terms.
- "Model pinning" (quota resume) must stay separate from Model Switch (glossary Avoid list).

## 4. Out of scope or suspect

- Applying a model on non-pi hosts (claude/opencode/agy): no verified host apply path (ticket 08); belongs with real-host profiles (ticket 16), not here.
- Tier ladders and explicit model tier selection (inventory Q12) and model-vendor routing (M36): other tickets (slice/OpenSpec, independent verify), not switch semantics.
- Usage report/summary (Q9-Q11 rows): same file area but separate adopt rows.
- Automatic model-turn injection on pending switch: excluded by CS:99 (pull-only) and the managed v1 rule.
- Port diff for model switch not independently verified; low risk because port mirrors orig.
