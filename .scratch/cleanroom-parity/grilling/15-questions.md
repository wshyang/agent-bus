# Ticket 15 questions: scope the git-plumbing checkpoint (CP6)

Drafting half only. No picks, no weights. Option letters are mutually exclusive within a question.

## 1. Facts (looked up)

F1. Clean-room has no code for this area. Only `cleanroom/src/observation.ts` mentions worktree/headless/wave (grep of cleanroom/src). CLI.md refuses worktree, wave landing, headless, cleanup, GC ("Refused" in both modes; "Worktree exit 7 has no enabled path"). Source: research/spec-wave-coverage.md.
F2. Sizes to adopt: orig waves.py 603, worktrees.py 469, leases.py 429, headless.py 325, housekeeping.py 456 lines; port mirrors: waves.ts 1017, worktrees.ts 778, leases.ts 676, headless.ts 654, housekeeping.ts 858.
F3. Spec coverage of 36 behaviours: 12 specified, 19 narrowed, 5 absent (research/spec-wave-coverage.md tally). Inventory rows: W1-W11 (worktrees/waves), L10-L12 (leases), D12/D15 (prune, reap-hung), H1-H11 (headless), S20 (handoff-task), I19 (`--prune-worktrees`), S13 (wave review tasks), L2 (takeover adopts waves) (research/union-feature-inventory.md).
F4. Spec is stricter than orig: land = fast-forward only to exact verified integration revision, fresh approval for current tip or "documented authorized human exception" (SPEC L1235, L1296); orig `--force` on land bypasses REVIEW_PENDING/LAND_REFUSED (waves.py:466-479). Orig `worktree remove --force` skips the cleanliness probe; spec L1228 allows it only under "separately specified human policy"; L149 says never remove dirty/unmerged.
F5. Five spec-absent behaviours and their orig/port reference behaviour:
  - wave abandon: orig sets state `abandoned`, deletes unshared bound leases, zeroes `bound_leases_json`, audits `wave.abandoned`; does NOT remove worktrees or branches (waves.py:520-545, `_release_wave_leases` :85).
  - lease glob algebra: orig segment-wise DP over `*`, `?`, `**`, normalising `./`, `//`, trailing `/`; empty pattern overlaps nothing (leases.py:38-105). Clean-room `work.ts:15-23` uses prefix-before-first-`*` (false positives only). Inventory L11 marks exact algebra "adopt (optional)".
  - `lease release --force`: human/leader override of any lease id (cli.py:639; inventory L12 "adopt (default)").
  - headless requeue on kill: `_requeue` releases the claim if claimed by the worker, else resets a `delivered` mail to `queued` (headless.py:231); SIGTERM handler at :304. Inventory H7 adopt; D17 "stop promptly on SIGTERM" is a 01 Q11 required behaviour.
  - `worktree remove --merged-into REF`: overrides the ref against which "unmerged" is judged; fails if REF is not a commit (port worktrees.ts:303-363).
F6. Headless: orig default `bypassPermissions` (headless.py:35). Binding: 01 A7/Q18 = `acceptEdits` default, refuse outside a bus worktree unless `--allow-outside-worktree`, wider modes only by explicit flag; spec L1346: direct human launch, explicit authorised senders, never treat task text as approval. Orig results over inline limit go to artifact (H6); `--accept-from` snapshot match (H5); compact target (H11).
F7. handoff-task is specified (SPEC L1060): transfers claim, valid Worktree Workspace and Leases, bounded Context Pack reference atomically; `--require-model` change and `prefix*` wildcard unspecified. Issue 21: handoff-task carries the task's bound pack; `--fork` is a reference with receiver-side visibility check.
F8. Binding from issue 18: managed = read-only views + newly-isolated workspace create (worktree create, wave open, per-slice worktrees) only; integrate/land/remove/gc/reap refused with matrix entries; standalone = all effects behind target-named Operator Approval, execution-time revalidation, dry-run first, audit; land ff-only to exact verified OID with fresh verifier approval; proof = one matrix, both modes, shared fixture repos, fault injection on create; after CP1 unfence. 01 Q11: dry-run fails safe, stop on SIGTERM, never double-run after keepalive failure.
F9. Failover adopts open waves/worktrees/leases in orig (waves.py:550, inventory L2) but spec L1262 says fallback does not transfer an interrupted managed attempt or workspace. Wave-review tasks (S13) depend on the ledger.
F10. Glossary already has Wave, Lease, Worktree Workspace, Git Effect, Operator Approval (GLOSSARY.md:54,62,118,138,142). Wave text says "merged `--no-ff`... then fast-forwarded", consistent with F4.
F11. Not yet specified (map): per-checkpoint exit thresholds (latency budgets, fault-injection counts).

## 2. Design tree

Dependencies: R1 first (shape), R2-R4 independent after R1, R5 depends on R2-R4, R6 on all.

### Round 1: checkpoint shape

Q1. Slicing inside CP6.
 - A. One checkpoint, one OpenSpec change covering all six behaviour areas.
 - B. Two changes: (i) leases + worktrees + handoff-task + managed workspace create, (ii) waves + gc/reap + headless.
 - C. Three changes: leases+worktrees; waves+landing; headless+gc+handoff-task.
 Notes: 01 Q15 says one change per checkpoint; B/C need a deviation or a reading that "git plumbing" is several checkpoints. Order dependency: waves need worktrees and leases; handoff-task needs both.

Q2. Default adoption stance for the 19 narrowed rows (spec stricter or silent on flags).
 - A. Adopt orig behaviour and flags unless the spec forbids; spec only fills in safety.
 - B. Adopt only what spec text states; flags absent from spec are dropped (feature parity via spec words).
 - C. Per-row: adopt orig semantics, rename/shape flags freely (features not flags per 01 Q3b), listed in a row table.
 Notes: 01 Q3a says clean-room wins on conflict; absence is not conflict. B shrinks scope; A matches inventory dispositions (204 adopt).

### Round 2: leases and worktrees (adopt vs adapt)

Q3. Lease glob overlap algebra (spec-absent).
 - A. Port orig segment DP verbatim (`*`,`?`,`**`, normalisation) and add it to the spec as a conformance fixture.
 - B. Keep clean-room prefix compare (conservative false positives), document as the contract.
 - C. Adopt orig DP but define a restricted syntax (no `?`, no character classes) in the spec.
 Notes: A cross-checked against orig fixture table; B can never allow a legal disjoint pair (e.g. `src/a/*` vs `src/b/*` already disjoint under prefix, but `*.ts` vs `docs/**` is blocked); C narrows parity.

Q4. `lease release --force`.
 - A. Adopt: leader or human may release any lease id, audited, standalone and managed (lease rows are not a git effect).
 - B. Adopt as Operator Approval target-named action, standalone only; managed refuses.
 - C. Drop; only holder release plus TTL expiry/leader takeover.
 Notes: issue 18 left this to 15. Lease is data, not a repo ref; but forced release can strand a live worktree binding.

Q5. `worktree remove` safety options.
 - A. Refuse dirty/unmerged always; `--force` and `--merged-into` both adopted but only via Operator Approval naming path and ref.
 - B. Refuse dirty/unmerged always; `--merged-into REF` adopted (ref must resolve to a commit, audited); `--force` dropped (spec L149).
 - C. Refuse dirty/unmerged always; neither flag; operator uses plain git then `gc`.
 Notes: `--merged-into` is also used by `daemon prune-worktree`; its absence changes D12.

Q6. Worktree create (the one managed-allowed effect): rollback and idempotence.
 - A. Adopt orig cleanup-on-git-failure plus spec intent record and post-condition check; retry never leaves a half-owned workspace.
 - B. Adopt orig cleanup only; no intent record (issue 18 dropped Effect Intent).
 Notes: issue 18 says no F2 machinery. Whether a lightweight "create attempt" row counts as machinery is the question.

### Round 3: waves

Q7. Wave abandon semantics.
 - A. Orig exact: mark `abandoned`, release unshared leases, leave worktrees and branches on disk.
 - B. Orig plus: also marks slice tasks cancelled and queues unmerged worktrees for operator-approved removal.
 - C. Abandon is an Operator Approval action (standalone) that removes the wave's slice worktrees too; managed refuses.
 - D. Mark-only (state change + audit), leases kept until TTL.
 Notes: orig abandon does no git, so it is arguably not a Git Effect; managed placement depends on that reading. Inventory W9 adopt.

Q8. Wave integrate (`--no-ff` merge, conflict abort, `--review`, `--cleanup`).
 - A. Standalone adopt as-is; conflict aborts merge and leaves base untouched; cleanup is a separate approved step.
 - B. Standalone adopt but `--cleanup` removed from integrate (only `worktree remove`).
 - C. Adopt with an additional dry-run listing (merge-base, conflicting paths via `merge-tree`) before the real merge.
 Notes: issue 18: dry-run first for every Git Effect, so C may be the baseline reading; A/B differ on whether dry-run is a distinct invocation.

Q9. Wave land.
 - A. ff-only to the exact verified OID; stale tip needs fresh verifier approval; no `--force` flag; exception via named-target Operator Approval only.
 - B. As A plus keep `--keep-worktree` flag.
 - C. As A plus a bus-minted landing approval record (rejected by issue 18 Q3/Q5; listed for completeness only if the weigher reopens).
 Notes: F4. `--keep-worktree` default and review gating are the only open pieces.

Q10. Failover adoption of open waves, worktrees, leases (orig L2) vs spec L1262.
 - A. Adopt orig adopt in standalone; managed adopts leases only.
 - B. Adopt in both modes but the successor must revalidate (re-read head OIDs, lease owners) before first action (spec "resumable checkpoints").
 - C. Never adopt automatically; successor adopts by explicit command.
 Notes: depends on 11 (generation fence revokes leases on managed restart).

### Round 4: headless, gc, handoff-task

Q11. Headless scope.
 - A. Standalone only; managed refuses (spec CLI.md "headless Refused").
 - B. Both modes; in managed the worker connects as a normal verified client.
 - C. Standalone adopt now, managed behind a later slice.
 Notes: headless is not a git effect; managed claim/queue are fenced until CP1.

Q12. Headless permissions and worktree gate (binding A7/Q18 plus gaps).
 - A. `acceptEdits` default; outside bus worktree refused unless `--allow-outside-worktree`; any wider mode needs an explicit flag and an audit event; `--accept-from` mandatory.
 - B. As A, but the wider modes are not offered at all (flag removed).
 - C. As A, with the worktree check bound to the claimed task's recorded worktree rather than any bus worktree.
 Notes: pick among shapes; C is stricter than 01 Q18.

Q13. Headless requeue on kill (spec-absent) and keepalive.
 - A. Adopt orig `_requeue` on SIGTERM/exit and add a hard rule: after keepalive failure never re-run the task; release claim.
 - B. Requeue by letting the claim expire (900s default) only; no explicit release.
 - C. A plus a daemon-side sweep that releases claims of workers with dead identity.
 Notes: 01 Q11 requires "never double-run after keepalive failure" and prompt SIGTERM stop; B conflicts on latency.

Q14. gc family (reap stale, `--reap-hung`, `--prune-targets`, `prune-worktree`).
 - A. Standalone-only; all destructive forms need Operator Approval naming the target; `--dry-run` default for the destructive forms; two-tick SIGKILL with pid+start reverify kept.
 - B. A but basic gc (mark dead sessions offline, expire leases, stale claims) is also available in managed as daemon-internal sweep (not a CLI git effect).
 - C. Drop `--reap-hung` and `--prune-targets`, keep prune-worktree and basic gc.
 Notes: inventory D12/D15 adopt; managed refusal per issue 18; B overlaps 11's expiry rules.

Q15. handoff-task.
 - A. Adopt orig + spec L1060 including `--worktree`, `--fork`, `--require-model` with `prefix*`, atomic, in both modes (no repo effect; moves bindings only).
 - B. Adopt but `--require-model` change disallowed during handoff (spec silent).
 - C. Standalone only until worktrees are managed-enabled.
 Notes: carries bound Context Pack (21). Worktree move transfers the binding, not files.

### Round 5: fixtures and exit check (depends on R2-R4 choices)

Q16. Fixture repo set.
 - A. Four shared repos: clean linear; diverged base (ff impossible); conflicting slices (merge conflict); dirty/unmerged worktree plus detached HEAD.
 - B. A plus: submodule/LFS-free large repo (stress), repo with a primary checkout dirty, repo with `.git` file (already a linked worktree).
 - C. Minimal two: happy path and one hostile repo.
 Notes: all built by script from a seed, hermetic, identical across modes.

Q17. Scenario matrix coverage rule.
 - A. One row per adopted feature in the inventory area (≈60 rows), each run standalone and managed; managed rows for refused effects assert refusal text and zero repo diff.
 - B. Per-behaviour group (lease, worktree, wave, gc, headless, handoff) with 3-5 scenarios each; spot refusal rows.
 - C. A plus property tests for the glob algebra (generated pairs checked against orig output).
 Notes: 01 Q14 requires a scenario per adopted row, both modes.

Q18. Fault injection on create (issue 18 mandates it); counts.
 - A. Inject git failure at each of N create steps (worktree add, lease bind, DB commit, branch write) 5 runs each plus daemon kill at each step; pass = 0 residual worktrees, 0 orphan leases.
 - B. Same steps, 1 run each (deterministic injection points).
 - C. A plus random-point kill loop of 100 iterations.
 Notes: deterministic injection points make runs reproducible; the loop finds unknown points but is slower. Counts feed "not yet specified" fog item.

Q19. Pass thresholds.
 - A. 100% scenario pass, zero primary-checkout changes in any run, zero ref moved in managed, zero leaked processes after SIGTERM within 5 s.
 - B. A with latency budgets (worktree create p95, land p95, glob check p95) set from orig measurements.
 - C. A relaxed on headless (real claude not required; stub harness).
 Notes: real-host proof is CP7; headless here probably uses a stub `claude`.

Q20. Dry-run and approval proof.
 - A. Every approved action has a test: wrong target refused, revalidation after drift refused (branch moved, pid reused), dry-run output equals executed effect set, audit event written.
 - B. Only approval refusal and audit tested; drift cases deferred.
 Notes: 01 Q11 "dry-run fails safe" (port bug P20).

## 3. Glossary conflicts / new terms (proposals only)
- Wave: add "abandoned" end state and state that abandon performs no git action (if Q7 A/D).
- Lease: note `release --force` is an operator/leader override (if Q4 A/B).
- Worktree Workspace: "newly isolated" vs "reused" distinction (spec bars reuse in managed) as a one-line note.
- Candidate new term: **Fixture Repo** (hermetic seeded repo for scenario matrix); likely test-only, may not belong in the glossary.
- No conflict found with Git Effect / Operator Approval definitions; "force" is listed as an avoided word for Operator Approval, so `--force` flags (Q5, Q9) need renaming or drop.

## 4. Likely out of scope (why)
- Managed integrate/land/remove/gc/reap enablement: issue 18 follow-up ("external-effect profile"), until CP6 results exist.
- Real-host (live claude) headless runs: CP7 / issue 16.
- Daemon_requests table and reap sockets for sandboxed callers: issue 12.
- Health probes WORKER_STALLED/LOG_ERROR (D13): host-format dependent, issue 08/16.
- Web console views of effects and write console: issues 22/23.
- Bug fixes to orig/port (e.g. port P20 dry-run): logged only.
- Role Handoff / planner parking (L13): issue 23, not `handoff-task`.
- CP1 unfence mechanics: issues 03/11.
