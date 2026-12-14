# Tasks: wave-operating-playbook

## 1. Wave Playbook (§10)
- [x] 1.1 Draft SKILL.md §10 (pre-flight, pipeline/independence, bounded review + fresh highest-tier 2nd-opinion at freeze, critic sidecar, checkpoint/succession/quota, anti-patterns, templates) + §6 cross-reference — in working tree.
- [x] 1.2 Adversarial review by `claude:beefca89` (APPROVE-WITH-FIXES, report in `.agent-bus/handoff/wave-operating-playbook-adversarial-review.md`); apply its minimal fix list to proposal/design/spec/tasks + SKILL §7/§10 (buffer registration/mute/succession rewrites, tier→mechanism mapping, vocab unification, roster SLA fields, evidence corrections).
- [x] 1.5 Owner model-tier amendment integrated (`.agent-bus/handoff/wave-operating-playbook-amendment-model-tiers.md` + ruling msg): model census + per-role tier ladders in spec/SKILL, independence by session (supersedes 1.2/H3 vendor mapping + M2 different-vendor), bottom-up reviewer ladder, O1/O2/O3 tiered orchestration, playbook runs SHOULD NOT use `--independent-verify`.
- [x] 1.6 Claude r2 re-review (APPROVE-WITH-FIXES, `.agent-bus/handoff/wave-operating-playbook-adversarial-review-r2.md`): N1 leader-transfer convention-only wording, N2 buffer env-at-launch recipe, N4 no `queue:any/worker` fallback, M5 epoch-borrow nit applied; N3 vendor-vs-model superseded by 1.5 amendment (companion change `model-tier-routing` drafted by reviewer — reconcile at commit).
- [ ] 1.3 Re-review of revised change by same claude peer; §10 lands only on APPROVE/APPROVE-WITH-FIXES-trivial; then commit.
- [ ] 1.4 Refresh installed copies (`install.sh`, task 3.2) — the uncommitted draft already reached runtime/plugin copies via the dirty tree; do not rely on installed text until refreshed post-revision.

## 2. Buffer Seam (§10.8)
- [ ] 2.1 Add SKILL.md §10.8 per revised spec (blocked until 1.3 approves): tiered orchestration primary (O1 cheap pi holds epoch + routine, O2 agy digests/decisions only, O3 opus freeze/land/escalations only, per-tier wake budgets), buffer seam demoted to OPTIONAL pattern only when no cheap O1 is declared — OPEN owner Q: keep or drop `@pi-buffer` entirely (default until ruled: optional pattern). Buffer registration recipe (`--role buffer --mode peer --auto-compact`, cheaper-pool default pi — never `--role worker --mode subagent-host`), addressing convention (routine → buffer; verdicts → buffer+integrator in one post; orchestrator only on DECISION/DIGEST/EXCEPTION), NO sender-filter mute in v1 (document leader-routed/daemon exposure; `system:*` exemption = separate code change), brief format + evidence rule, buffer limits (no epoch while holder lives, no epoch-fenced ops, never verifier for own dispatch, durable state = handoff files), succession via human `leader transfer` / pre-emptive `leader release` only, buffer-down fallback, metrics (orchestrator wakes/day counted from session transcripts, housekeeping tool-call %, READY→LANDED latency).
- [ ] 2.2 Cross-check §10.8 against §1 leader auto-routing, §2 filters, §4 independent-verify, §5 quota, §7 checkpoint/`leader transfer`, §9 daemon probes — no invented commands.

## 3. Distribution & Validation
- [x] 3.1 `openspec validate wave-operating-playbook --strict` passes (re-run after amendment integration).
- [ ] 3.2 Run `install.sh`; verify §10/§10.8 present in all distributed copies (runtime, pi package, claude plugin, agy plugin, opencode symlink).
- [ ] 3.3 Run full `pytest` suite (docs-only change; must stay green incl. audit hygiene).
- [ ] 3.4 Live-trial on the next multi-worker run: count orchestrator wakes/day from session transcripts (turns triggered by monitor/roster/routine wakes) and housekeeping tool-call share vs AAI3 baseline; if the trial harness exposes no countable transcript, drop the wake-count metric rather than estimating. Keep/revise/tune batching per results.

## 4. Deferred (separate change, only if §2 proves insufficient)
- [ ] 4.1 Daemon-side digest coalescing of board notices for the leader (§9 sweep), with its own proposal.
- [ ] 4.2 pi adapter reports `provider/id:thinking` (gap G1) so flash vs flash:max tiers are distinguishable in the census; optional `--model/--tier` filter on `peers`.
- [ ] 4.3 Code gate: human-only enforcement on `leader transfer` (r2 N1; currently convention-only, any agent session can force-take the epoch).
