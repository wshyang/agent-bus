# Decision: MCP tool surface (ticket 20)

Weighing half. Assumptions from parallel tickets (not decided here): 18 managed git effects stay refused over MCP; 21 packs undecided, so context stays out; 22 TUI and 19 model switch have no MCP touchpoint (model.* is disabled in managed, F8).

## 1. Fact corrections

Drafter facts F1-F16 checked against cleanroom/src/mcp.ts, service.ts, commands.ts, bin/bus.ts, CLI.md, HOSTS.md, spec. All hold, with these corrections or refinements:

- F7/F13 conflict is a vocabulary clash, not a contradiction. Code: `heartbeat` is adapter-only (service.ts:320 "trusted host only"); sessions have no heartbeat command. Spec CS:810 says a successful MCP call does not make the client wakeable, meaning no registration, listen state or wake eligibility is created or revived. Ticket 14 says wait counts as a heartbeat, meaning liveness credit (`seen`). These are different things (Q10).
- F5 is accurate (bin/bus.ts:97-100) but the Q7 note "a sandboxed standalone caller still needs DB write allow, the relay adds nothing" is wrong. The MCP process runs unsandboxed (ticket 12), so it writes the DB for the sandboxed agent. The relay helps in standalone too.
- F2: `write` at service.ts:444 is `!reads.has(k) || a["auto-ack"]==="true"`; correct. Note auto-ack is not "explicit ACK" (CS:408), relevant to Q13.
- F15: GLOSSARY.md now contains Managed Daemon (line 106). No MCP/relay/wakeable/liveness entries.
- F8 holds: the managed refusal regex is only claim, release-claim, fanout, cancel, swarm., tasks., lease., leader., model. and queue: targets. Not listed there (and also not exposed): worktree, wave, headless, cleanup, gc (CLI.md "Refused").
- Name constraint the drafter missed: many hosts restrict MCP tool names to `[a-zA-Z0-9_-]`, so dotted command keys must map to underscores (Q8).

## 2. Questions and picks

Dependency order: Q1 -> Q7 -> Q2/Q3/Q4/Q6 -> Q5/Q10/Q11 -> Q8/Q9/Q13/Q15 -> Q12/Q14/Q16. Q1 first because every later scope question reads off it.

### Q1 Governing principle
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A fixed four, widen args | Matches CS:408, no amendment | Sandboxed session cannot reply, post, wait, listen; ticket 12 promise (zero-config route) hollow | 0.10 |
| B sandbox-need set: session-scope, managed-enabled, non-workflow, non-destructive ops a sandboxed session needs to take part | Delivers ticket 12; bounded; no dependency on unfence | Amends spec; ~17 tools means more tool-list context per host | 0.55 |
| C full session-scope parity incl. workflow | One rule, no future churn | Workflow is disabled/refused in managed (F8); tools that always fail; dependent on unfence checkpoint | 0.10 |
| D single passthrough `bus` tool | Tiny code | Opaque schema, no per-tool annotations (Q15), weak host approval UX | 0.10 |
| E B now, rule written so unfenced workflow ops can join later by amendment | Same as B plus forward path | None beyond B (it is B stated with a reopen trigger) | 0.15 |
Pick: E (B plus a stated reopen trigger when the unfence checkpoint lands). Deciding reason: ticket 12 made MCP the zero-config route, so the surface is sized by what a sandboxed session must do without config; workflow is fenced anyway.

### Q7 Standalone mode
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A managed-only (today) | No change; daemon attestation is the stated reason for relay | Standalone sandboxed callers stuck with excludedCommands only; 01 Q4 wants both modes | 0.30 |
| B allow standalone, same `call()` path | One-line gate removal (bin/bus.ts:84-91 already dual-mode); the unsandboxed MCP process does the DB write, so sandbox is solved; 01 Q4 both modes | Standalone identity is CLI-side (no kernel check), same trust as the CLI; doubles scenario tests | 0.55 |
| C standalone read tools only | Cautious | Half-working relay, odd rule | 0.15 |
Pick: B. Reason: 01 Q4 "both modes" plus the relay fix works identically; trust equals the CLI. Standalone unverifiable sessions keep the 01 Q12 hint (use managed).

### Q2 Messaging, board, presence
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A reply, post, board, thread | Core conversation | No discovery or presence | 0.15 |
| B A + peers + whoami | Discovery and self-check | Cannot mute itself | 0.20 |
| C B + listen + quota pause/resume | Session can manage its own wake state (needed when sandboxed) | Slightly larger list | 0.45 |
| D C + deregister | Complete lifecycle | deregister is destructive to the session itself; model-driven; session end is the hook's job | 0.05 |
| E none | Minimal | Contradicts Q1 | 0.15 |
Pick: C (D excluded). Reason: a sandboxed session needs the ordinary conversation and self-state set (INV adopt rows); deregister has an out-of-model route via hooks/CLI. Tools: send inbox ack status reply post board thread peers whoami listen quota_pause quota_resume wait + 3 list reads (Q3).

### Q3 Trust and filters
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A none | Safest | Sandboxed session cannot even inspect its filters | 0.20 |
| B read lists only (block.list, allowlist.list, trust.list) | Inspect, no model-driven policy change; reads need no `op` | Mutations need CLI/excludedCommands | 0.45 |
| C recipient mutations too | Full self-service | Prompt-injected agent can widen its own allowlist (CS:155 trust model); security-relevant action on model output | 0.35 |
trust.project is operator-only (CLI.md) and never registered in any option.
Pick: B. OWNER-JUDGEMENT (security posture vs convenience; no binding rule decides it).

### Q4 Context packs and artifacts
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A excluded now, reopen after 21 | Does not pre-bind 21 (file-backed or not) | Sandboxed sessions cannot read packs without CLI | 0.60 |
| B read-only show/list | Cheap reads | Binds output shape before 21 | 0.25 |
| C full incl. stage-artifact | Complete | stdin-vs-string and caps unresolved; depends on 15/21 | 0.15 |
Pick: A. Reason: 21 undecided; adding reads later is additive (Q12 rule admits them).

### Q6 Workflow and git operations
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A never via MCP for now | Matches CS:1398 "initial MCP messaging is not managed swarm parity"; zero tools that always fail | Reopen needed after unfence | 0.60 |
| B list varies with daemon enablement | Always accurate | tools/list mode-dependent; hosts cache lists; more tests | 0.15 |
| C register all, refuse typed "disabled" | Static list | Dead tools burn host context; agents try them | 0.05 |
| D read-only workflow subset | Visibility | Read tools meaningless while the writes are fenced | 0.20 |
Pick: A. Worktree/wave/headless/cleanup/gc stay out under all options (tickets 15/18/23). Reopen trigger: unfence checkpoint (03/11) completes.

### Q5 `wait` over MCP
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A no wait, poll inbox | No bridge change | Token-burning poll loop for the very sessions MCP is for; loses 14's coalescing, low-mail skip, delivered-marking | 0.25 |
| B `wait` tool, bounded timeout, daemon long-poll | Same semantics as CLI wait (ticket 14); no polling | Holds a request open; needs concurrency change; host tool timeouts | 0.55 |
| C non-blocking probe | Trivial | Just inbox again | 0.05 |
| D `wait` argument on `inbox` | One fewer tool | Mixes pure-read inbox with delivered-marking wait; breaks reads-set classification | 0.15 |
Pick: B. Timeout default and cap set below the common 60 s host tool timeout (value to implementer); client re-calls on timeout, which 14 already assumes ("client reconnects on timeout"). Timeout result stays distinguishable from "bus unavailable" (01 A3).

### Q10 Wait semantics, heartbeat reconciliation (resolves the drafter's conflict)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A 14 semantics unchanged; liveness credit yes, wakeability no; other calls proceed during a wait (cancellation honoured) | Consistent with 11 ("any verified request is a heartbeat") and CS:810; no spec contradiction once terms are split | Needs terms defined; mcp.ts loop rework | 0.60 |
| B A but strict serialization | Simplest | Host cannot ping, cancel or ack while waiting; bridge looks hung | 0.15 |
| C wait via MCP gives no liveness credit | Literal reading of CS:810 | Contradicts 11 and 14; inconsistent with CLI wait; sandboxed sessions would look dead | 0.25 |
Pick: A. Rule: any verified call, wait included, refreshes liveness only. Wakeable status (registered, listening, approved wake target) is never created or revived by an MCP call, per CS:810. Amend CS:797/810 wording and ticket 14 note accordingly. Caveat: code gates non-heartbeat calls on `live(me)` ("stale binding", service.ts:484), so a session that has gone stale cannot self-revive by calling; whether it should is ticket 11/14 follow-up.

### Q11 register/rotate/heartbeat via MCP
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A none; sessions provisioned out of band, MCP caller is a pull client | CS:411, CS:797, CLI.md all agree; heartbeat is adapter-only | Cannot self-register | 0.80 |
| B heartbeat | Explicit liveness | Redundant given Q10; amends "adapter only" | 0.10 |
| C register | Self-service | Operator action; identity-claim risk | 0.10 |
Pick: A.

### Q8 Argument and result shapes
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A one tool per CLI command, mirrored | Complete | Exposes internal fields | 0.10 |
| B curated hand-written zod (today) | Tight | Duplicates `forms`, drifts as surface grows from 4 to ~17 | 0.25 |
| C derive from `forms` for the Q1-Q6 allowlist; dots to underscores; internal fields dropped | Single source (DRY), small code, no drift | Couples names to CLI keys; needs per-tool overrides for `op` and defaults | 0.65 |
Pick: C. Shapes are not parity (01 Q3b), so naming is free; underscores for host compatibility.

### Q9 `op` on added operations
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A today's rule (reads default op=read, writes explicit) | Existing, closed B4 | Needs the typed outcome part from C | 0.30 |
| B server-generated op ids | Convenience | Unsafe replay (CS:432-440) | 0.05 |
| C A plus tool results carry committed / rejected / unavailable / outcome-unknown | Meets CS:432 and CS:443 (same key via CLI and MCP = one effect) | Slightly more result detail | 0.65 |
Pick: C.

### Q13 Paging and auto-ack
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A offset, limit, auto-ack | Mirrors CLI | auto-ack is not "explicit ACK" (CS:408) and freezes results (needs op) | 0.15 |
| B limit only | Stateless | Cannot page past the 20 cap | 0.15 |
| C `{}` | Today | Cannot page oversized envelopes (F16) | 0.10 |
| D offset + limit on inbox, board, thread; no auto-ack | Pages within the envelope cap; keeps explicit ACK | Two more args | 0.60 |
Pick: D.

### Q15 Metadata
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A descriptions + annotations from `reads` | One source; host approval UIs use readOnlyHint; needed with ~17 tools | Small code | 0.70 |
| B descriptions only | Easy | Approval UX weaker | 0.20 |
| C none | Zero | Agents pick tools blindly | 0.10 |
Pick: A. destructiveHint false everywhere (deregister excluded); idempotentHint true where `op` required.

### Q12 Spec amendment (is 12 enough to amend "only four"? yes)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A explicit list only | Clear | Goes stale each addition | 0.20 |
| B rule (session scope, managed-or-standalone enabled, non-workflow, read-or-op-id write, no identity/destructive ops); list lives in the command-by-mode-by-ingress matrix the spec already requires (CS:1397) | One rule, matrix is the list; reopen trigger built in | Rule wording must be precise | 0.55 |
| C "v1 core four" + "v2 extended" | Preserves old text | Two tiers with no real difference; sandbox users get no benefit from the split | 0.25 |
Pick: B. Amend CS:407-408, CLI.md MCP column and HOSTS.md:64 in the delivery+surfaces checkpoint's OpenSpec change (01 Q15). Reason to amend: "only four" is incompatible with ticket 12's route; leaving it makes sandbox users dependent on excludedCommands. Keep the "full MCP tool parity deferred" line narrowed to workflow/admin ops.

### Q14 Remote/HTTP MCP (INV X5)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A out of scope; keep spec "deferred" | Zero-network posture; no orig/port counterpart; ticket 12 gave a local relay | None for destination | 0.75 |
| B later checkpoint | Optional future | New auth/binding attack surface | 0.05 |
| C deferred, no checkpoint | Same as A, vaguer | - | 0.20 |
Pick: A. X5 disposition becomes rejected-for-parity (reopen only by owner request).

### Q16 Test proof
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A per-tool dual-transport scenario | Matches 01 Q14 | Long, repetitive | 0.25 |
| B table-driven conformance: every registered tool has a form, scope rule, annotation, receipt behaviour; every non-registered op is refused (-32602) | Catches drift | Not behavioural | 0.30 |
| C B + a dual-mode (standalone, managed) scenario per tool category plus one CLI-vs-MCP same-op-key race test (CS:443) and a wait test (timeout, wake, low-mail skip, liveness-only) | Meets 01 Q14 with bounded volume | Most work | 0.45 |
Pick: C.

## 3. Answer draft
- Principle: the MCP surface is the sandbox-need set (session-scope, non-workflow, non-destructive ops a sandboxed session needs), not fixed at four. Reason: ticket 12 made MCP the zero-config route.
- Tools: send, inbox, ack, status, reply, post, board, thread, peers, whoami, listen, quota_pause, quota_resume, wait, block_list, allowlist_list, trust_list. Trust mutations (model-driven policy change; OWNER-JUDGEMENT), context/artifacts (reopen after 21), register/rotate/heartbeat/deregister, trust.project, workflow, worktree/wave/headless/cleanup/gc stay on the CLI path (excludedCommands).
- wait is an MCP tool: daemon long-poll with a bounded timeout under host tool timeouts, ticket 14 semantics (skip low mail, mark delivered); other calls and cancellation proceed during a wait.
- Heartbeat vs wakeable reconciled: any verified call, wait included, refreshes liveness only; no MCP call creates or revives wake eligibility (CS:810 stands, reworded). MCP callers remain pull clients; no register/heartbeat tool.
- Standalone mode allowed (same `call()` path; the unsandboxed MCP process writes the DB). Identity as in 01 Q12.
- Shapes derived from `forms` for the allowlist (one source), dots to underscores; mutations require explicit `op`, results show committed/rejected/unavailable/outcome-unknown; inbox/board/thread take offset+limit, no auto-ack (keeps explicit ACK).
- tools/list gets descriptions and annotations derived from the reads set.
- Spec amended in the delivery+surfaces change: "only four" becomes a rule, the matrix is the list; workflow ops join only when the unfence checkpoint enables them. Remote/HTTP MCP rejected for parity (X5), X3 adopted as above.
- Proof: table-driven conformance plus dual-mode scenario per category, CLI-vs-MCP same-key race, and a wait test.

## 4. Map gist
- [Decide MCP tool surface](issues/20-mcp-tool-surface.md): sandbox-need set of ~17 session-scope tools incl. wait (long-poll), derived from forms, op-required writes; trust mutations, packs, identity ops and workflow stay on CLI; wait refreshes liveness but never wakeability; standalone allowed; spec "only four" amended; HTTP MCP rejected.

## 5. Proposed glossary terms
- **MCP Relay**: the unsandboxed stdio MCP server that carries a sandboxed Session's calls to the bus; it offers only the operations a sandboxed session needs, not the full command set. _Avoid_: MCP client, bridge, tool server.
- **Wakeable**: a Session's state of being an eligible target for a wake (registered, listening, approved), never conferred by a call alone. Liveness (recently seen) is separate and is refreshed by any verified request. _Avoid_: online, alive, heartbeat (as a wake concept).

## 6. Decision records
None. The spec amendment itself records the change; tool names are agent-facing, not an external contract (01 Q3b), so reversal is cheap. Optionally add one sentence on liveness vs wakeable to the ticket 11 or 14 records if those get ADRs.

## 7. Follow-ups
New tickets:
- Reconcile session liveness with the stale-binding gate. Q: does a verified request (including wait) revive a session the gate currently calls stale (service.ts:484), or does it need re-register? Blocked by 11, 14.
- Rework the MCP bridge for in-flight wait plus cancellation. Q: how are concurrent in-flight calls and MCP cancellation framed without breaking per-call serialization of writes? Blocked by 14.
- Reopen MCP surface after unfence: which workflow ops join the rule? Blocked by the unfence checkpoint (03/11).
- Reopen context/artifact tools after 21 (and send `artifact` arg). Blocked by 21, 15.
Fog (Not yet specified): wait timeout default and cap numbers; per-tool descriptions text; whether trust mutations ever go on MCP behind a confirmation; agy MCP behaviour (17/28 deferred).
Out of scope: remote/HTTP MCP (zero-network, no orig/port counterpart); MCP resources, prompts, sampling, elicitation (no source feature needs them); register/rotate/heartbeat/deregister over MCP (identity and destructive, operator or out-of-band); worktree/wave/headless/cleanup/gc over MCP (15/18/23); fixing orig/port (none have MCP).
Cross-ticket assumptions: 11 "any verified request is a heartbeat" applies to session MCP calls; 14 wait contract unchanged; 12 relay attests via ancestry, applies in standalone as best-effort; 21 may add read tools additively; 18 keeps git effects refused; 19 model.* stays disabled in managed so not exposed.
