# Slice the phase-1 OpenSpec changes
Type: grilling
Status: open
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
