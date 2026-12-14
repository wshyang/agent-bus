# Decision: 15 Scope the git-plumbing checkpoint (CP6)
Weighing half. Spot-checked port/src (headless.ts, waves.ts, cli.ts, housekeeping.ts). Owner update applied: macOS first; Linux equivalence is deferred, not an exit criterion.

## 1. Fact corrections
- F5 abandon: port matches orig (waves.ts:909-928: state `abandoned`, `released_leases` returned, audit `wave.abandoned`; no git).
- F5 `--merged-into` has two uses in the port: optional on `worktree remove` (cli.ts:285, counts unmerged against REF) and REQUIRED on `prune-worktree` (cli.ts:587; housekeeping.ts:529 throws MERGED_INTO_REQUIRED). Dropping it breaks D12, not just a flag.
- F6/Q12: port also warns when `bypassPermissions` runs without `--accept-from` (headless.ts:604); port default is still `bypassPermissions` (headless.ts:48). `_requeue` confirmed (headless.ts:477: release if claimed by me, else `delivered`->`queued`).
- Q9: the drafter said `--keep-worktree` default was open. In orig/port, land REMOVES the worktree unless `--keep-worktree` (waves.ts:805,872). Under issue 18, removal is its own Git Effect needing named-target Operator Approval, so land cannot silently remove.
- Q14 premise: issue 18 already fixed gc/reap-peer/prune-targets as standalone-only; only the CLI shape (dry-run default, two-tick reap) is open. Port reap is two-tick, SIGKILL after re-verifying (pid, start, comm) (housekeeping.ts:12-13, 307).
- Q6: issue 18 Q5-B already decides create rollback (reservation first, compensate only paths this attempt created, leftovers block reuse). Not reopened; Q6 is moot except for standalone parity (same code both modes).
- Q16-Q19: all fixtures/thresholds scoped to macOS (APFS). Linux-only checks go to Follow-ups.

## 2. Questions
Order: Q1, Q2, then Q6 (taken from 18), Q3, Q4, Q5, Q7, Q8, Q9, Q10, Q11, Q12, Q13, Q14, Q15, Q16-Q20.

### Q1. Slicing inside CP6
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. One checkpoint, one OpenSpec change, ordered task groups inside (leases, worktrees, waves, handoff-task, headless, gc) | Binding 01 Q15 (one change per checkpoint); order already forced by dependencies | Large change (~2.3k orig lines of Python equivalents, ~4k TS) | 0.65 |
| B. Two changes | Smaller reviews | Needs deviation from 01 Q15 | 0.25 |
| C. Three changes | Smallest | Same deviation, more seams | 0.10 |
Pick: A. Reason: binding 01 Q15. If implementation finds it too big, splitting is a follow-up owner call, not decided here.

### Q2. Default stance for the 19 narrowed rows
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Adopt orig unless spec forbids | Matches union parity | Flag drift, no audit trail | 0.25 |
| B. Spec words only | Smaller | Drops orig features; contradicts union-of-features | 0.05 |
| C. Per-row: adopt orig semantics, reshape flags freely (01 Q3b), recorded in a row table with disposition and test ID | Parity by feature; satisfies Q14 per-row proof | A row table to maintain | 0.70 |
Pick: C. Reason: 01 Q3b features-not-flags plus Q14 inventory.

### Q6. Worktree create rollback (taken from 18)
Pick: as decided in 18 Q5-B, no new record type beyond the lease reservation and outcome row. Same behaviour in standalone and managed (one code path, one matrix). Not reopened.

### Q3. Lease glob overlap algebra (spec-absent)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Port orig segment DP (`*`, `?`, `**`, `./`, `//`, trailing `/` normalisation; empty overlaps nothing) as the single central function, plus conformance fixture table | Parity; spec says only "centralized", so no conflict; prefix compare only errs conservative but blocks legal disjoint pairs (`*.ts` vs `docs/**`) | Larger function than clean-room's | 0.60 |
| B. Keep clean-room prefix compare | Smallest | Loses orig correctness; conservative false positives become the contract | 0.15 |
| C. Orig DP with restricted syntax | Simpler spec | Narrows parity | 0.25 |
Pick: A. Reason: absence is not conflict, union includes orig. Spec gets a short normative paragraph (syntax + normalisation).

### Q4. `lease release --force`
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Adopt both modes: leader or operator-credentialed caller names the lease id, audited; releases only the lease row, never touches the workspace (bound workspace is reported as unleased) | Lease is data, not a Git Effect; only way to free a stuck lease whose holder is gone but TTL is long; scope caution (dropping contradicts union) | Can strand a live worktree binding | 0.50 |
| B. Standalone only | Smaller managed surface | Managed leader has no manual unstick besides TTL/takeover | 0.30 |
| C. Drop | Safest | Drops a union feature with no binding exclusion | 0.20 |
Pick: A. OWNER-JUDGEMENT (managed availability is a priority call; A keeps parity; B is the fallback).

### Q5. `worktree remove` safety options
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Refuse dirty/unmerged always; `--merged-into REF` adopted (REF must resolve to a commit, shown in dry-run, recorded in audit); `--force` becomes a named-target exception (path + HEAD) per 18; both standalone only via Operator Approval; managed refuses | Binding 18; keeps D12 (`prune-worktree` needs merged-into) | Slightly more approval fields | 0.75 |
| B. merged-into only, force dropped | Spec L149 literal | Contradicts 18 Q6-B (force kept as exception) | 0.10 |
| C. Neither | Smallest | Breaks prune-worktree, drops two union features | 0.15 |
Pick: A. Reason: binding 18 plus port evidence. The flag name `--force` stays an avoided word in glossary terms; the CLI shape is named-target exception (shape is Q2-C row table, not decided here).

### Q7. Wave abandon (spec-absent)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Orig exact: mark `abandoned`, release unshared bound leases, audit; no git, worktrees/branches stay | Port-confirmed; not a Git Effect, so same in both modes; union parity | Leftover workspaces (managed cannot remove them in v1) | 0.60 |
| B. A plus cancel slice tasks and queue removals | More tidy | New behaviour, not parity | 0.15 |
| C. Abandon as Operator Approval removing slice worktrees | Cleans up | Turns a data action into a Git Effect; managed refuses abandon | 0.10 |
| D. Mark-only, keep leases to TTL | Simplest | Differs from orig; blocks paths | 0.15 |
Pick: A. Leftover workspaces are reported by the wave view so the operator removes them via standalone `worktree remove`.

### Q8. Wave integrate
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. As-is incl. `--cleanup` | Parity | Cleanup bundles a removal Git Effect | 0.15 |
| B. No `--cleanup` on integrate | Clean separation | Feature only via remove | 0.25 |
| C. Mandatory dry-run first (merge-base, conflicting paths via `merge-tree`), real merge `--no-ff`, conflict aborts and leaves base untouched; cleanup is a separate named-target step (remove/gc) | Binding 18 (dry-run first, each effect separately named); cleanup feature kept | Two invocations | 0.60 |
Pick: C (includes B). Standalone only. OWNER-JUDGEMENT (light): splitting orig `--cleanup` into a separate approved step changes the orig one-step flow; justified by 18 but still a UX priority.

### Q9. Wave land
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. ff-only to exact verified OID; moved tip needs fresh verifier approval; exception only as named-target Operator Approval (no `--force`); land never removes the worktree (removal is its own approved effect) | Binding 18 + spec L1235/L1296 | Orig default removal changes | 0.70 |
| B. A plus keep a `--keep-worktree` flag | Flag parity | Flag is a no-op when land never removes | 0.10 |
| C. A plus bus-minted landing approval | None | Rejected by 18 | 0.05 |
| D. Land removes worktree by default if approval also names it | Parity of default | Bundles two effects | 0.15 |
Pick: A. OWNER-JUDGEMENT (light): same default-flip reasoning as Q8.

### Q10. Failover adoption of open waves/worktrees/leases
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Orig adopt standalone; managed leases only | Parity | Managed restart revokes leases (issue 11), so "leases only" is inconsistent | 0.15 |
| B. Adopt in both modes with revalidation (re-read head OIDs, lease owners) | Resumable | Contradicts spec L1262 in managed (fallback does not transfer interrupted managed attempt/workspace) | 0.20 |
| C. Never automatic; explicit command | Safest | Loses orig L2 in standalone | 0.15 |
| D. Standalone: adopt with revalidation before first action (L2 parity). Managed: wave records survive, leases revoked per 11, no workspace transfer; successor re-attaches by explicit command | Respects spec L1262 and 11; keeps L2 | Two behaviours (one matrix row each) | 0.50 |
Pick: D. Reason: clean-room wins (L1262); orig adopt kept where spec silent.

### Q11. Headless scope
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Standalone only | Matches pilot CLI.md refusal | Drops managed use; headless is not a Git Effect | 0.15 |
| B. Both modes; in managed the worker is a normal verified client | Parity; no git effect; binding Q14 matrix | Depends on CP1 unfence | 0.65 |
| C. Standalone now, managed later | Phased | Splits matrix | 0.20 |
Pick: B. CLI.md "Refused" is the pre-checkpoint state this ticket lifts, consistent with 01 A7 (headless exists with `acceptEdits` default).

### Q12. Headless permissions and worktree gate
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Binding A7/Q18: `acceptEdits` default; refuse outside a bus worktree unless `--allow-outside-worktree`; wider modes only by explicit flag plus audit event; `--accept-from` mandatory (spec L1346); task text never grants approval | Exactly binding | None | 0.70 |
| B. Wider modes removed | Safest | Contradicts "wider modes only by explicit flag" | 0.10 |
| C. A with gate bound to the claimed task's recorded worktree | Stricter | Exceeds Q18 | 0.20 |
Pick: A. Port default `bypassPermissions` and its warn-only path are bugs to log, not parity.

### Q13. Headless requeue on kill + keepalive (spec-absent)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Adopt `_requeue` on SIGTERM/exit; stop within a named deadline; after keepalive failure never re-run, release claim | Port-confirmed; satisfies 01 Q11 | None | 0.65 |
| B. Rely on claim expiry only | Simplest | Violates prompt-stop; 900s delay | 0.10 |
| C. A plus daemon sweep for dead-identity claims | Covers SIGKILL | Overlaps issue 11 expiry rules | 0.25 |
Pick: A; SIGKILL/crash falls to claim TTL (existing); sweep belongs to 11. Constant `HEADLESS_STOP_DEADLINE_SECS` default 5 (OWNER-JUDGEMENT on number).

### Q14. gc family
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Standalone only; destructive forms (reap-peer, `--reap-hung`, `--prune-targets`, `prune-worktree`) need named-target Operator Approval, dry-run first/default, two-tick SIGKILL with (pid, start, comm) reverify; managed has read-only previews only | Binding 18 Q9 | Managed has no manual gc | 0.75 |
| B. A plus managed daemon-internal sweep | Cleans managed | That is 11's expiry job; no new verb | 0.15 |
| C. Drop reap-hung/prune-targets | Smaller | Drops union rows D12/D15 | 0.10 |
Pick: A. Reason: binding; daemon-internal expiry stays with issue 11.

### Q15. handoff-task
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Adopt orig + spec L1060 in both modes: atomic transfer of claim, workspace binding, Leases, bound pack (21); `--fork` replaces pack by reference with receiver visibility check; `--require-model` (exact and `prefix*`) kept; no repo effect (binding moves, files stay) | Parity; both modes testable | Spec silent on require-model | 0.70 |
| B. Disallow require-model change | Smaller | Drops a union feature | 0.15 |
| C. Standalone only | Smaller managed surface | No reason (no git effect) | 0.15 |
Pick: A. Managed: only workspaces the bus created are transferable.

### Q16. Fixture repos (macOS)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Four shared repos: clean linear; diverged base (ff impossible); conflicting slices; dirty/unmerged worktree + detached HEAD | Covers all adopted rows | Misses primary-dirty and linked-checkout cases | 0.30 |
| B. A plus: dirty primary checkout, `.git`-file (already a linked worktree), case-colliding path on APFS | Covers hostile cases cheaply; hermetic scripted seeds | Slightly more setup | 0.55 |
| C. Two repos | Cheapest | Misses refusal rows | 0.15 |
Pick: B (large-repo stress dropped as non-evidence). Built by script from a seed, identical across modes.

### Q17. Matrix coverage rule
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. One row per adopted inventory row, each in both modes; refused rows assert refusal text and zero repo diff | Binding Q14 | Misses glob corner cases | 0.30 |
| B. Per-group 3-5 scenarios | Smaller | Violates Q14 | 0.05 |
| C. A plus generated property test of the glob algebra against the orig fixture table | Guards spec-absent algebra | Extra harness | 0.65 |
Pick: C.

### Q18. Fault injection on create
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. 5 runs per step plus kills | Flake detection | Slow, nondeterministic need | 0.15 |
| B. Deterministic injection points, 1 run each: git add fails, lease bind fails, outcome-row commit fails, daemon kill at each, pre-existing path; pass = 0 residual worktrees or orphan leases (compensated) or reported-and-blocking leftover | Reproducible; matches 18 | Unknown points unexplored | 0.60 |
| C. B plus 100-iteration random kill loop | Finds unknown points | Slow, flaky, no baseline | 0.25 |
Pick: B; random loop deferred to follow-up. Named constants `FAULT_RUNS_PER_POINT=1` and `FAULT_RANDOM_LOOP_ITERATIONS=0` (OWNER-JUDGEMENT on numbers).

### Q19. Pass thresholds
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. 100% scenario pass; zero primary-checkout changes; zero refs moved in managed; zero leaked processes within `SIGTERM_LEAK_DEADLINE_SECS` (default 5) | Objective | None | 0.55 |
| B. A plus p95 latency budgets | Perf signal | No clean-room baseline; invented numbers | 0.10 |
| C. A with stub `claude` for headless (real host is CP7) | Hermetic | None | 0.35 |
Pick: A+C. Latency budgets deferred until measured. macOS only. OWNER-JUDGEMENT on the 5 s number.

### Q20. Dry-run and approval proof
Pick A (0.80; B 0.20): every approved action tests wrong-target refused, drift after dry-run refused (branch moved, pid reused, worktree dirtied), dry-run effect set equals executed set, audit written. Reason: 01 Q11 "dry-run fails safe" (port P20 is the known bug).

## 3. Answer draft
- One checkpoint, one OpenSpec change, ordered groups: leases, worktrees, waves, handoff-task, headless, gc. After CP1 unfence; macOS-first proof.
- Narrowed rows: adopt orig semantics, reshape flags, one row table (disposition + scenario ID) is the Q14 inventory.
- Lease glob overlap: adopt orig segment algebra as the single central function; spec gains a short normative paragraph; proved by scenario rows plus a generated property test.
- `lease release --force`: adopted in both modes, leader/operator names the lease id, audited, lease row only, workspace not touched.
- `worktree remove`: refuses dirty/unmerged; `--merged-into` kept (needed by prune-worktree; ref must be a commit, recorded); force = named-target exception; standalone only.
- Wave abandon: orig exact (state, release unshared leases, audit, no git), both modes; leftover workspaces reported.
- Wave integrate: standalone, mandatory dry-run, `--no-ff`, conflict aborts clean; cleanup is a separate approved step.
- Wave land: ff-only to exact verified OID, fresh verifier approval for a moved tip, no `--force`, land never removes the worktree.
- Failover: standalone adopts waves/worktrees/leases after revalidation; managed keeps wave records, revokes leases, no workspace transfer, explicit re-attach.
- Headless: both modes; `acceptEdits` default; refuse outside bus worktree unless `--allow-outside-worktree`; wider modes explicit + audited; `--accept-from` mandatory; requeue on SIGTERM/exit, stop within a named deadline, never re-run after keepalive failure.
- gc/reap/prune-targets/prune-worktree: standalone only, named-target approval, dry-run first, two-tick reap with identity reverify; managed previews only.
- handoff-task: both modes, atomic, carries bound pack, `--fork`, `--require-model` incl. `prefix*`.
- Proof: scripted fixture repos (clean, diverged, conflicting, dirty/detached, dirty-primary, linked-checkout, APFS case collision); one matrix per adopted row in both modes; deterministic fault injection on create; 100% pass, zero primary changes, zero managed ref moves, no leaked process within 5 s; drift/wrong-target/dry-run-equality/audit per approved action.

## 4. Map gist
- [Scope the git-plumbing checkpoint](issues/15-git-plumbing-scope.md): one change after CP1; all 36 behaviours kept (abandon/lease-force/glob/requeue/merged-into included); standalone owns every Git Effect with named approval and dry-run, managed owns create plus data-only rows; proof = per-row matrix on macOS fixture repos with deterministic fault injection.

## 5. Proposed glossary terms
- Wave: add end state "abandoned" (no git action; bound leases released).
- Lease: note that an operator/leader can release any lease by naming it (audited).
- No new term. "Fixture Repo" stays test-only.

## 6. Decision records needed
- None new. Candidate (owner call): the landing/cleanup default flip (land and integrate no longer remove worktrees) is hard to reverse for users of orig habits; fold into the 18 ADR as a consequence line rather than a separate ADR.

## 7. Follow-ups
- Inventory edit: add rows/scenario IDs for flag-reshaped features (Q2) and retag D12/D15/W7-W10 (from 18).
- Linux equivalence (case-sensitive FS fixtures, signal behaviour, procfs identity reverify): deferred; not blocked on anything; revisit after macOS pass.
- Latency budgets (create/land/glob p95): blocked by a measured baseline; fog.
- Random-kill loop on create: blocked by deterministic matrix landing; fog.
- Port bugs to log (not parity): default `bypassPermissions`, warn-only on no `--accept-from`, dry-run P20.
- Managed integrate/land/remove/gc enablement: out of scope; needs 18's future external-effect profile, after CP6 results.
- Real-host headless: out of scope (CP7 / 16). Role Handoff (L13): ticket 23, not `handoff-task`.
- Tickets 30 (Role Handoff record model) and 37 (reopen MCP surface) should take as given: handoff-task is atomic and carries claim, workspace binding, Leases and bound pack in both modes with no repo effect; `--require-model` and `--fork` are retained; lease release by name is an audited operator/leader override; wave `abandoned` is a data state without git; managed failover re-attaches by explicit command, not automatically; every Git Effect and destructive gc form is standalone-only with named-target approval, and refusals in managed are explicit rows an MCP surface must advertise as unavailable.
