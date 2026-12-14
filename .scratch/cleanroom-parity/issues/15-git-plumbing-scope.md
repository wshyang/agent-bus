# Scope the git-plumbing checkpoint
Type: grilling
Status: resolved
Blocked by: 02, 07, 18

## Question
Which wave/worktree/lease/headless/gc/handoff behaviours are adopted as-is vs adapted, and what fixture-repo scenarios form the exit check?

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/15-questions.md and grilling/15-decision.md (full option tables there).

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
