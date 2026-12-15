# Slice the phase-1 OpenSpec changes
Type: grilling
Status: resolved
Blocked by: 26, 27, 31, 34, 35, 36, 37, 38, 40
Phase: 1

## Question
Split the decided parity work into one OpenSpec change per checkpoint (quick wins, managed unfence, identity/daemon, delivery/surfaces, git plumbing, real hosts), each with exit checks, the dual-mode scenario tests from the inventory, and the decision records to write (A5, A6, A7, A8, A4 cursor, zod, abbreviations, not-bugs).

Scope (2026-12-14): phase 1 only (core coordination plus the four harness extensions, macOS). Roadmap: [Phase-1 core roadmap](../assets/phase1-core-roadmap.md). Phase 2+ inputs moved to [Slice the later-phase extension changes](39-slice-later-phase-plugins.md).

## Inputs from resolved tickets (phase 1)
- Decision record owed: reject daemon_requests (12).
- Sequencing: TUI dump-frame and views slice early, no Ink (22); unfence before workflow MCP tools (20, 37).
- Spec/doc amendments: CLI.md TUI wording, --view, Frame determinism, poll-not-wait (22); MCP "only four" becomes a rule (20).
- The extension kernel and API ([Design the Pi-style extension framework](38-plugin-api-trust.md)) land in phase 1; phase-1 features ship on it; at least one built-in and one external extension loaded in tests.
- Platform: exit checks on macOS only; Linux checks deferred.

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter on ticket 40, clean contexts) at 52ebcd2, after locking 31, 34, 35, 36, 37, 40. Captures 26/27 and probes 17/28 are evidence for H, not inputs to the slicing itself.

Options weighed: A one change with all 47 tasks (kernel release blocked by operator captures and agy); B split K (groups 1-5) / H (6.x) / V (7.x) with 8.1 closing; C move S6 (real hosts) out of phase 1 (contradicts owner scope, roadmap:3); D move S7 out of phase 1 (ticket 22 puts dump-frame and views early); E split H only.

Attack that landed on B: groups 1-5 are ticked except 4.2 (36), 4.4 (37), 5.10 (34, 35), all now decided; group 7 has one decision-gated task (7.1, now decided), so a separate V change buys nothing. H is the only group whose blockers (live operator captures 26/27, and for canary only 17/28) differ in kind.

Locked (E):
- `phase1-core-extension-kernel` keeps groups 1-5 and 7 plus 8.1's kernel run. Its remaining work: 4.2 (36), 4.4 (37), 5.10 (34, 35), 7.1-7.4 (31), the PARTIAL clauses from the 2026-12-15 assessment.
- New change for real hosts (H): tasks 6.1-6.7 move there (6.7 moves as done). Its exit includes the full suite with harness extensions; 8.1 runs last in both changes against the current HEAD.
- Both S6 and S7 stay in phase 1. Exit checks macOS only; ticket 16:18's Linux smoke is carried in 39.
- Ordering inside K: 36 fix (persist throttle + transaction) before 4.4 (MCP claim/lease); 5.10 before context.create joins MCP; ticket 15's force release before MCP lease writes.
- Decision records owed as listed in Inputs, plus: 36 Path C (current behaviour recorded), 40 hold-by-source-enum.

Residual risk: ticket 38 still open; if its close moves D11, H re-plans.

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- Add K task 4.4a: CLI-only audited `lease release --force` (leader or operator, lease row only), before MCP lease writes (37). No `force` exists in K tasks or src; ticket 15:15 sits in a separate change.
- 40's rollout admission and drift window are kernel work: add a K task for them, or record that the H change edits the kernel.
