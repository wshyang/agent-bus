# Measure spec coverage of waves and worktrees
Type: research
Status: resolved
Blocked by: none

## Question
How much of orig/port wave, worktree, lease-glob, headless, gc and handoff-task behaviour does the clean-room spec already specify, narrow or omit? Output per behaviour: specified / narrowed / absent.

## Answer
Of 36 behaviours checked: 12 specified, 19 narrowed, 5 absent. Whole area is gated: CLI.md refuses worktree, wave landing, headless, cleanup and GC in the pilot, and managed v1 disables landing and destructive cleanup (SPEC L1291).
Absent: wave abandon semantics, lease glob overlap algebra (spec says only "Overlap decisions SHALL be centralized"), lease release --force, headless requeue-on-kill, worktree remove --merged-into.
Narrowed: landing (exact-OID CAS, fresh approval), gc --reap-hung / --prune-targets (opt-in, target-scoped human authorization), headless (no bypass permissions, explicit senders), --force reduced to an unspecified "human policy".
Specified: worktree modes/globs/resources/conflicts/dirty-unmerged refusal, atomic leases, handoff-task core (--worktree, --fork, review re-route refusal).
Detail table: ../research/spec-wave-coverage.md
