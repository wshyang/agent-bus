# Grilling questions: Decide MCP tool surface (ticket 20)

Drafting only. No recommendation, no weights. Paths relative to repo root unless noted; CS = cleanroom/Agent-Bus-TypeScript-SPEC.md, INV = .scratch/cleanroom-parity/research/union-feature-inventory.md.

## 1. Facts

F1. Orig Python (src/agent_bus/) and the TS port (port/src/) have no MCP at all (`grep -rli mcp src port/src` = no hits). INV X3 says "orig has no MCP". MCP parity therefore comes only from clean-room impl + spec, not from the union of orig/port behaviour. Port daemon.ts: "no Unix or MCP listener" (CS:1724).
F2. Clean-room MCP today: cleanroom/src/mcp.ts. Four tools, strict zod shapes (mcp.ts:5-17): inbox `{}`, status `{}`, send `{to, body, op, kind?, subject?, priority?}`, ack `{id, op}`. tools/call enum is hard-coded to the same four (mcp.ts:85). `op` defaults to "read" (mcp.ts:92); closed as not-a-bug (01 B4; assets/cleanroom-parity-review.md:11). Reads are not receipted (service.ts:444 `write = !reads.has(k) || auto-ack`).
F3. MCP tool shapes are narrower than the underlying command forms (commands.ts:10-60): `inbox` takes `auto-ack offset limit` in the CLI but `{}` in MCP; `send` lacks `allow-offline`, `artifact`, `proof`; no `reply`, `post`, `board`, `thread`, `wait`, `peers`, `whoami`, `deregister`, `listen`, `quota.*`, block/allowlist/trust, context, usage.
F4. Transport: JSON-RPC over newline-delimited stdio; protocol versions 2025-03-26/2025-06-18/2024-11-05; initialize then notifications/initialized before tools/list|call; calls serialized; only tools capability, no resources/prompts (mcp.ts:24-118). Server name "airlock". Unknown tool or shape produces -32602 (tests/managed.test.ts:49 asserts `claim` is refused over MCP).
F5. Mode/scope gate: `bus mcp` requires managed mode AND a session profile (bin/bus.ts:97-100). Standalone has no MCP. It calls the same `call()` as the CLI (bin/bus.ts:84-91), i.e. managed = Unix RPC to the daemon with the session's token; no extra MCP-specific scope exists. Operator/adapter/view profiles cannot run it.
F6. Spec text: "MCP v1 SHALL expose only scoped inbox, status, send and explicit ACK" (CS:408); remote/HTTP MCP and "full MCP tool parity are deferred" (CS:407); initial MCP messaging "is not managed swarm parity" (CS:1398); tasks 2.5 "Add local stdio MCP scoped inbox/status/send/explicit ACK only after Unix parity passes" (CS:1445). CLI.md table (cleanroom/CLI.md:7-30) marks MCP "Only these four tools"; HOSTS.md:64 "No additional MCP tools are registered". Spec amended per checkpoint (01 Q15), so these lines can change.
F7. Spec identity rules for MCP: claimed MCP metadata/endpoint path prove no authority (CS:411); generic MCP clients are scoped pull clients, never implicitly registered or wakeable, and a successful MCP call does not make a client wakeable (CS:797, CS:810; INV X6, present). Mutations carry a business operation ID shared with CLI; same key raced through CLI and MCP yields one effect (CS:443). Failure projection must distinguish empty / rejected / unavailable / outcome-unknown to CLI and MCP (CS:432).
F8. Managed-mode disabled operations (service.ts:447-453): claim, release-claim, fanout, cancel, swarm.*, tasks.*, lease.*, leader.*, model.*, queue: targets are refused ("managed workflow disabled"). Ticket 03 says unfencing is a separate checkpoint (11 concurrency model resolved). So any MCP tool for these is meaningless until that checkpoint unfences, and MCP could not be wider than the daemon.
F9. Adapter profile already has a small allowlist: status, inbox, send, ack, heartbeat, whoami, attest.mint, demand, signal, publish (service.ts:459-472). A view profile is projection-only. MCP runs under the session profile, so only session-scope rules apply.
F10. Read vs write command classes (commands.ts:82-86): reads = status whoami peers monitor watch archive escalations inbox board thread block.list allowlist.list trust.list context.show context.list leader.status lease.list lease.check swarm.status tasks.list usage.summary recover projection demand signal publish. Everything else is a write needing `op`.
F11. Ticket 12 (resolved): MCP server and hooks act as the unsandboxed relay; Managed Daemon attests the relay's peer pid and walks ancestry to the harness; the full CLI for sandboxed sessions needs documented `sandbox.excludedCommands`; no file route. Default root pinned to /tmp/agent-bus-ts-<uid> (cleanroom bin/bus.ts still uses tmpdir()-derived default; ticket 12 Q3 will change it). Sandboxed callers get only what MCP exposes without config. agy assumed to use MCP, unverified (tickets 17/28 deferred).
F12. Ticket 14 (resolved): managed `wait` is a daemon long-poll with 1500ms coalescing, skips low mail, marks delivered, counts as heartbeat; explicit wait overrides spec pull-only. Today `wait` is a CLI-side loop (bin/bus.ts:102-121: inbox every 250ms) and is not an MCP tool. A blocking MCP tool would hold a request open on a serialized stdio bridge (F4: "Each call is serialized").
F13. Heartbeat/liveness: heartbeat is "Adapter only" in managed (CLI.md table, F9); MCP calls do not heartbeat. Ticket 14 makes wait count as a heartbeat, which has no MCP path today. INV: M-area register/whoami/peers/deregister/listen/quota rows are adopt and run in both modes (01 Q14).
F14. INV rows tagged pending for this ticket: X3 (tools beyond four), X5 (remote/HTTP MCP). X1, X2, X4, X6 are present/adopt. Pre-wayfinder estimate: "MCP tool expansion S-M" (assets/cleanroom-parity-review.md:36).
F15. Glossary has no MCP, relay, or tool-surface term (GLOSSARY.md grep). It has Session, Board Post, Mentioned, Queue, Epoch; Managed Daemon added by ticket 12 Q5 (not yet confirmed in file).
F16. Inbox cap: at most 20 oldest unacknowledged per request; response envelopes larger than the adapter cap are refused; paging via limit/offset (CLI.md:~60, HOSTS.md:64). MCP `inbox` cannot page today (F3).

## 2. Design tree

### Round 1 (answerable now)

**Q1. Governing principle for the surface.** What decides whether an operation is an MCP tool?
- A. Fixed minimal set (status of the spec): keep the 4 tools, widen only their argument shapes (offset/limit/auto-ack/artifact etc.). Matches CS:408; zero spec amendment beyond arg shapes; sandboxed sessions then cannot reply/post/board/wait/etc. without excludedCommands.
- B. Sandbox-need set: every session-scope, non-workflow operation a sandboxed session needs to take part in the bus (messaging, board, threads, presence, trust lists, context). Reasoned from F11; amends CS:408/CLI.md/HOSTS.md; follows managed-enabled rows of INV.
- C. Full session-scope parity: every command a session profile may run in the current mode, including workflow (claim, fanout, leader, lease, swarm, tasks) as it becomes enabled. Largest surface; tied to unfencing checkpoint (F8); matches "full MCP tool parity" deferred in CS:407.
- D. Generic passthrough: one `bus` tool (or `run`) taking `{action, args, op}` validated by the existing `forms`/`validate`. Tiny code, but a single opaque tool schema (weak discovery for hosts), deviates from per-tool style of mcp.ts; no per-tool scope toggles.

**Q2. Messaging and board group.** Which of these join send/inbox/ack/status? (Each row independently in/out; options give bundles.)
- A. reply + post + board + thread (conversation set), no wait.
- B. A plus peers + whoami (discovery/self).
- C. B plus listen + quota.pause/resume + deregister (presence control). Lets a sandboxed session manage its own state; `deregister` is destructive to the session itself.
- D. None (stays with Q1=A).
Notes: orig has all of these as CLI (INV messaging/board rows adopt); clean-room CLI marks them "Session, explicit pull; MCP No" (CLI.md). Board/thread are reads with offset/limit (commands.ts:23-25).

**Q3. Trust and filter operations (block, allowlist, trust.add/deny/revoke/list, trust.project).**
- A. None via MCP.
- B. Recipient-scope self-service (block/allowlist/trust.* of the caller; list variants) only. trust.project stays out (CLI.md: Operator).
- C. B plus trust.project is rejected anyway because profile gating (F5) makes it fail; do not register it.
Notes: lets a sandboxed agent weaken or tighten its own mail filters; an agent-controlled allowlist change is a security-relevant action driven by model output (CS:155 trust model).

**Q4. Context packs and artifacts (context.create/show/list, stage-artifact, send --artifact).**
- A. Excluded (ticket 21 not yet decided whether packs are file-backed; avoid binding).
- B. Read-only subset: context.show, context.list.
- C. Full: create/show/list/stage-artifact. stage-artifact stages stdin to a private ref (INV C1); in MCP the body arrives as a JSON string, not stdin, and size caps (4096/8192, subject 160) apply.
Dependency: reopen after ticket 21 and 15 (git plumbing) if C.

**Q5. Does MCP gain a blocking `wait`?** (F12)
- A. No `wait` tool; clients poll `inbox` (zero change to the serialized bridge).
- B. `wait` tool with a bounded timeout (a daemon long-poll via ticket 14), holding the serialized stdio loop for up to the timeout; progress/cancel via MCP cancellation handling (CS:~413 "cancellation handling").
- C. `wait` as short non-blocking probe only (returns immediately; a "check since" cursor-free inbox variant).
Notes: B interacts with F13 (wait counts as heartbeat) and may need a concurrency change in mcp.ts (calls serialized). MCP specs allow long tool calls but hosts may time out.

**Q6. Workflow and git operations (claim, release-claim, fanout, cancel, leader.*, lease.*, swarm.*, tasks.*, model.*, worktree, wave, headless, cleanup, gc).**
- A. Never via MCP (keep CLI/excludedCommands as the path; MCP stays a messaging bridge as in CS:1398).
- B. Registered only when the daemon enables them (feature-gated tools list: tools/list omits what managed refuses; F8). Implies tools/list varies by mode and unfence state.
- C. Registered always and refused at the daemon with a typed "disabled" result (what the CLI does today).
- D. Safe subset only: read-only ones (leader.status, lease.list/check, swarm.status, tasks.list, usage.summary) now; mutations later.
Dependency: B/C/D only meaningful after the unfence checkpoint (tickets 03/11); worktree/wave/headless/cleanup are local git/process effects (tickets 15/18) and are refused in both modes today, so excluded in all options except possibly future relay.

**Q7. Standalone mode.** `mcp` currently refuses standalone (F5).
- A. Keep managed-only (the sandbox relay decision in ticket 12 is about the managed daemon; standalone has no daemon to relay to).
- B. Allow standalone: MCP bridge calls the service in process, same `call()` path (bin/bus.ts:84-91 already supports it). A sandboxed standalone caller still needs DB write allow; the relay adds nothing but a protocol.
- C. Allow standalone only for read tools.
Notes: 01 Q4/Q14 require adopted features to run in both modes with scenario tests; but MCP is a clean-room-only feature with no orig counterpart (F1), so Q14 wording does not directly force it.

**Q8. Tool argument and result shapes.** (Shapes are not parity per 01 Q3b, but the surface needs a rule.)
- A. Mirror CLI forms exactly (commands.ts `forms`), one MCP tool per CLI command.
- B. Curated shapes per tool (as mcp.ts today), allowing extra args only where useful.
- C. Generated from `forms` at startup (single source of truth; tools/list derived).
Notes: today shapes are hand-written zod objects (mcp.ts:5-17), duplicating `forms`; C removes drift (DRY) but couples MCP names to CLI keys (dotted names like `block.add`).

### Round 2 (depends on round 1)

**Q9. (if Q1 in B/C/D, or Q2/Q3/Q4 non-empty) Which of the added operations are read-only vs mutating, and how does `op` apply?**
- A. Keep today's rule: reads default `op=read`, writes require explicit `op` (F2, F10).
- B. Server generates an op id for mutations when the client omits (convenient, but unsafe against ambiguous replay per CS:432-440 "an ordinary rerun with no retained ID is not safe").
- C. Require `op` on mutations, expose result-unavailable/committed state in tool results (isError plus typed content) for lost-response recovery.
Dependency: must hold with Q1.

**Q10. (if Q5 = B or C) wait semantics over MCP.** Heartbeat credit, delivery marking and concurrency.
- A. Reuse ticket 14 semantics unchanged (long-poll, skips low mail, marks delivered, counts as heartbeat); relax stdio serialization so other calls proceed during a wait.
- B. As A but keep strict serialization; the host must not issue other calls until it returns; cap timeout below typical host tool timeout.
- C. wait via MCP does not count as heartbeat (preserve F13 "MCP calls do not make client wakeable").
Conflict note: F7 says successful MCP call does not make client wakeable; ticket 14 says wait counts as a heartbeat. Needs reconciling.

**Q11. (if Q2 includes presence ops or Q1 = B/C) Does MCP also get `register`/`rotate`/`heartbeat`?**
- A. No (CLI.md: operator/adapter only; session profile is provisioned out of band). Sessions stay pull clients (F7).
- B. `heartbeat` only, session-scoped; contradicts "Adapter only" and F7 unless amended.
- C. `register` via MCP; contradicts CS:411 (claimed metadata proves nothing) unless identity comes from the daemon's pid attestation (ticket 12 Q1).
Dependency: ticket 13 attestation helper; spec amendment needed for B and C.

**Q12. (if any option beyond Q1=A) Spec amendment shape.** How is CS:408/CLI.md/HOSTS.md changed (Q15: one OpenSpec change per checkpoint)?
- A. Replace "only four" with an explicit tool list in the delivery+surfaces checkpoint change.
- B. Replace with a rule ("session-scope, managed-enabled, read-or-op-id writes") and let the list derive from it.
- C. Keep four as "v1 core" and add a separate "v2 extended" requirement tied to sandbox relay use.
Also needed: whether to record an ADR (hard to reverse: tool names are a host-visible contract; surprising to spec readers).

**Q13. (if Q5 = A or Q2 includes inbox paging) Inbox/board paging and size limits through MCP.** F16.
- A. Expose offset/limit/auto-ack on inbox; board/thread offset/limit; results capped to the adapter envelope cap.
- B. Expose only limit; server tracks nothing (stateless).
- C. Keep `{}` (no args), relying on 20-message cap and ack to advance.
Note: auto-ack freezes result and op id (CS:~440) so it needs `op` too.

### Round 3 (cross-ticket)

**Q14. Remote/HTTP MCP (INV X5).**
- A. Out of scope/rejected for parity (CS:407 defers; ticket 04/12 give a local relay; Streamable HTTP needs auth and binding, contradicting zero-network posture in the skill/README).
- B. Adopt as a later checkpoint (separately bindable, authenticated). Large, new attack surface.
- C. Record as deferred in the spec without a checkpoint.

**Q15. tools/list metadata and discovery.** Tools today have no description/annotations (mcp.ts:75-78 gives name + inputSchema only).
- A. Add descriptions and `annotations` (readOnlyHint, destructiveHint, idempotentHint) derived from reads set (F10).
- B. Add descriptions only.
- C. Leave as is.
Notes: host approval UIs use the annotations; derivation from `reads` keeps one source.

**Q16. Test proof per Q14 of ticket 01.** Which tests accompany each new tool?
- A. Per-tool scenario test in both transports (MCP and CLI) with identical effect (extends tests/managed.test.ts).
- B. A table-driven conformance test: every registered tool must have a `forms` entry, scope rule and receipt behaviour, plus a negative test that every refused op is -32602.
- C. Both.

## 3. Glossary conflicts and new terms (proposals only)

- New term **MCP Relay** (or "Relay Bridge"): the unsandboxed stdio MCP server that forwards a sandboxed Session's calls to the Managed Daemon (ticket 12). The glossary has no MCP entry; "Managed Daemon" is proposed in ticket 12 Q5.
- New term **Tool Surface** (set of bus operations an MCP client may call). Avoid naming conflict with "Skill" or hook.
- Conflict: "Session" in the glossary registers via the bus; ticket 12 says an MCP client is a "scoped pull client, not an implicitly registered wakeable worker" (CS:797). Decide whether such a caller is a Session in glossary terms or a "Pull Client". Q11 hinges on it.
- Conflict risk: "wait counts as a heartbeat" (ticket 14) versus "an MCP call does not make a client wakeable" (CS:810); both use the word heartbeat/wakeable without a glossary definition.

## 4. Out of scope for the destination

- Remote/HTTP MCP (Q14): destination is local pinned Linux, zero-network; no orig/port counterpart; CS:407 defers.
- MCP resources, prompts, sampling, elicitation capabilities: no feature in any source requires them; capabilities declared are tools only (mcp.ts:65).
- Anything exposing worktree/wave/headless/cleanup/GC through MCP: refused in both modes today (CLI.md last table rows); governed by tickets 15/18/23, not by the MCP surface.
- Fixing the port or orig: they have no MCP (F1); nothing to fix.
- agy MCP behaviour verification: deferred with tickets 17/28.
- Wire-compat of tool names/JSON shapes with an external MCP consumer: contract excludes JSON shapes (01 Q3b).
