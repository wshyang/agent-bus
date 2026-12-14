# Destination and charting decisions
Type: grilling
Status: resolved

## Question
What is this map's destination and scope, and which gap dispositions are settled during charting?

## Answer
Settled with the owner in the charting session (2026-12-14).

Destination and scope
- Q1 Destination: a hand-off plan (planning only). Every gap has a final disposition; every checkpoint has acceptance criteria.
- Q2 Parity = union of orig Python + TS port + clean-room implementation + clean-room spec document, minus byte-for-byte schema compatibility.
- Q3a Conflicts: clean-room wins by default.
- Q3b Contract = features/behaviour. Exit codes, error codes, JSON shapes and values do NOT count.
- Q3e Exception: orig wins on P5 dash values rejected, P6 "+5" ints accepted, P7 body-blank rule, P9 empty --project detects project.
- Q4 Both standalone and managed mode; production pinned Linux x86-64 Node v24.22.3; macOS dev/test only; Windows excluded.
- Q5 Real-host adapter profiles in scope (final stretch).
- Q16 Fixing orig/port out of scope (findings logged in assets/orig-port-findings.md).
- Q17 Cutover / retiring orig out of scope.

Gap dispositions
- A1 Adapt: keep tokens AND add kernel peer pid at accept.
- A2 Adopt runtime_hash drift, two-tick reap with pid+start reverify, --allow-leader-reap/cleanup opt-ins, print-only launchd. daemon_requests table: pending ticket "Choose a route for sandboxed callers".
- A3/Q10 Keep "wait timed out" distinguishable from "bus unavailable" as a feature; mechanism left to implementer.
- A4 Clean-room wins: no durable byte cursor; DB is truth; push-based wait.
- A5 Reject Python fallback/polyglot launcher (decision record). Q9 Keep zod (decision record).
- A6 Reject curses pixel parity (decision record). Q13 TUI = Ink, Q13b in a separate package under packages/, no JSX (React.createElement or htm), core stays zod-only.
- A7 Clean-room wins: no bypassPermissions default. Q18 Headless: acceptEdits default, refuses outside a bus worktree unless --allow-outside-worktree, wider modes only by explicit flag.
- A8 Clean-room wins: independent copy, 0400, plus --fork.
- Q3c No option-name abbreviations (decision record).
- B4 closed as not bugs: deps DFS (work.ts:315), MCP op default "read" (mcp.ts:92).

Identity and safety
- Q3d Capture process start time from the OS at register (refuse if unreadable), one exact format, exact compare; backfill missing starts from the session's own next heartbeat/send; unverified until then.
- Q12 Managed: all identity checks run in the unsandboxed daemon (kernel pid at accept, ancestry, start time). Standalone: if the CLI cannot read process info, the session is unverified with a hint to use managed mode.
- Q11 Required behaviours: stop promptly on SIGTERM; never double-run a task after keepalive failure; dry-run fails safe; retry health alert when a leader appears; never split a character when truncating; reject non-integer epochs.

Method
- Q14 Proof = union feature inventory (row per feature, source, disposition) + scenario test per adopted row, run in both modes.
- Q15 Spec amended: one OpenSpec change per checkpoint; decision records in docs/adr/.
- Q19 Route: feature inventory, quick wins, unfence managed workflow, identity+daemon safety, delivery+surfaces (incl. Ink TUI), git plumbing, real hosts. Transcript capture starts early as a side task.
