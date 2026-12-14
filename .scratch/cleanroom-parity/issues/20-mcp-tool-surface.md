# Decide MCP tool surface
Type: grilling
Status: resolved
Blocked by: none

## Question
The clean-room MCP server exposes only inbox/status/send/ack. Which bus operations must MCP expose for parity, and with what scope rules? (see research/union-feature-inventory.md rows tagged pending)

Context (2026-12-14): per [Choose a route for sandboxed callers](12-sandboxed-caller-route.md), MCP is the zero-config route for sandboxed sessions; size the surface with that in mind.

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/20-questions.md and grilling/20-decision.md (full option tables there).

- Principle: the MCP surface is the sandbox-need set (session-scope, non-workflow, non-destructive ops a sandboxed session needs), not fixed at four. Reason: ticket 12 made MCP the zero-config route.
- Tools: send, inbox, ack, status, reply, post, board, thread, peers, whoami, listen, quota_pause, quota_resume, wait, block_list, allowlist_list, trust_list. Trust mutations (model-driven policy change; OWNER-JUDGEMENT), context/artifacts (reopen after 21), register/rotate/heartbeat/deregister, trust.project, workflow, worktree/wave/headless/cleanup/gc stay on the CLI path (excludedCommands).
- wait is an MCP tool: daemon long-poll with a bounded timeout under host tool timeouts, ticket 14 semantics (skip low mail, mark delivered); other calls and cancellation proceed during a wait.
- Heartbeat vs wakeable reconciled: any verified call, wait included, refreshes liveness only; no MCP call creates or revives wake eligibility (CS:810 stands, reworded). MCP callers remain pull clients; no register/heartbeat tool.
- Standalone mode allowed (same `call()` path; the unsandboxed MCP process writes the DB). Identity as in 01 Q12.
- Shapes derived from `forms` for the allowlist (one source), dots to underscores; mutations require explicit `op`, results show committed/rejected/unavailable/outcome-unknown; inbox/board/thread take offset+limit, no auto-ack (keeps explicit ACK).
- tools/list gets descriptions and annotations derived from the reads set.
- Spec amended in the delivery+surfaces change: "only four" becomes a rule, the matrix is the list; workflow ops join only when the unfence checkpoint enables them. Remote/HTTP MCP rejected for parity (X5), X3 adopted as above.
- Proof: table-driven conformance plus dual-mode scenario per category, CLI-vs-MCP same-key race, and a wait test.
