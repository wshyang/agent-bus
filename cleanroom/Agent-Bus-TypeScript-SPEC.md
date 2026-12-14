# Agent Bus: greenfield TypeScript specification

A complete implementation handoff for a local cross-harness bus with standalone and managed operation. It preserves the legacy CLI with separate state, defines scoped delivery and review, and specifies how a Pi-led wave runs after the expensive planner parks. Status: proposed, not implemented.

1. [Proposal](#proposal)
2. [Architecture and design](#architecture-and-design)
3. [Wave playbook and role cards](#wave-playbook-and-role-cards)
4. [Normative capability requirements](#normative-capability-requirements)
5. [Implementation checklist](#implementation-checklist)
6. [Conformance cases](#conformance-cases)
7. [TypeScript compiler profile](#typescript-compiler-profile)
8. [Behavioral evidence and CLI contract](#behavioral-evidence-and-cli-contract)
9. [Transcript profiles](#transcript-inputs-normalization-and-release-profiles)


## Proposal

### Why

Agent Bus lets independently running coding harnesses share a project board, task queues, workspaces, review, and leadership without sharing one conversation. The greenfield TypeScript implementation needs a single contract that preserves the existing CLI, protects durable work, and avoids paying for a model turn every time the local state changes.

### What Changes

- Ship a local Node 24 TypeScript bus with explicitly provisioned standalone and managed roots. Preserve supported legacy CLI behavior and isolate Python state. In managed mode a central exchange daemon owns SQLite; native clients use Unix RPC and MCP hosts use a local stdio bridge. Non-MCP harnesses retain approved CLI/hook integration over Unix.
- Provide session identity, typed messaging, filters and trust, artifact references, role queues, bounded claims, independent review, fenced leadership, worktrees and wave landing. Pi, Claude, Agy and OpenCode integrate through native hooks with capability-tested fallback.
- Distinguish durable events, local wake hints and model turns. Coalesce normal informational mail, pull low-priority records, keep latest-epoch leadership notices quiet, and ship managed delivery as pull-only. An optimized push profile is a later, per-host release gate.
- Support explicit scoped waves with bounded attempts and one write owner per lane. In deputy-led mode, Agy or Claude plans once, then parks after a durable ACTIVE handoff binds the approved plan to one Pi lead under a live epoch. Pi runs routine operations; only an authorized reserved decision or unresolved blocker qualifies for a later certified planner wake. In managed v1 it stays visible by authorized pull/manual review.
- Deliver one versioned role briefing with the first authorized assignment or handoff. Invoking the skill locally does not launch peers, imply authority, or broadcast the playbook. Keep reusable policy in short pinned role cards and send only task-specific instructions and approved references per lane.
- Cap the whole native fanout return at 8,192 UTF-8 bytes as seen by the parent model; preserve details behind authorized references. Measure fresh input, cache usage, cost coverage and useful work without keeping transcripts.
- Ship each native harness integration and the local operator Web UI as optional, independently installable extensions. Managed v1 supports explicitly approved trusted executable harness adapters out of process; standalone preserves CLI and independent data packs. The Web UI starts with live activity panes, a peer and evidence inspector, readiness and maintenance previews, and structured attention signals. Metadata remains the default. Separately granted Live Sessions Follow adds bounded sanitized excerpts and structured diagnostic events for pinned Pi, Claude, OpenCode and Agy source profiles. No browser write controls.
- Keep the standalone skill manager separate from the bus and gate acquisition, installation and replacement distinctly.

- Carry the fork’s browser Plan Builder and operator controls as a later, separately gated write-enabled console profile. Retain the isolated-root and centrally checked authorization contracts; the fork’s browser SQLite reads and CLI write-through are reference behavior, not the target architecture.

### Capabilities

#### New Capabilities

- `session-transcript-observation`: separately granted typed harness normalizers and bounded read-only Follow excerpts.

- `adapter-extensions`: public host ABI, trusted executable supervision and data packs.
- `operator-console`: independently installed read-only browser UI and content-free live session activity.
- `runtime-and-cli`: state isolation, atomic local storage, CLI compatibility and strict TypeScript.
- `sessions-and-adapters`: native identity, lifecycle, role intake, and bounded context and delivery.
- `messaging-and-board`: routed envelopes, board mentions, acknowledgments, wake policy, and planner escalations.
- `trust-and-artifacts`: provenance, filters, local artifacts, Context Packs and approved role policy.
- `work-queues-and-review`: claims, fanout, scope and role bindings, budgets, dependencies and verification.
- `leadership-and-workspaces`: fenced authority, Git workspaces, handoff, succession and landing.
- `operations-and-model-control`: status, maintenance, model selection and measured rollout.
- `skill-distribution`: separate, declarative, confirmation-gated skill management.

#### Modified Capabilities

None. This is a complete greenfield proposal.

### Impact

- **Compatibility:** Freeze exact public flag forms, stdin, JSON, stderr and exit categories with a golden corpus from the supplied Python working tree. The CLI can keep working while its adapter or executable is explicitly reconfigured to the independent TS root. There is no file, spool, token, schema or live-state compatibility. Intentional safety/default differences are specified, not normalized out of tests. Unscoped commands do not acquire new mandatory briefing or planning flags.
- **Release boundary:** Linux and macOS host combinations are supported only when proven. Unsupported automatic delivery or native execution paths stay off and report why. No remote transport, hostile-code sandbox, arbitrary code inside the daemon, automatic harness spawning, automatic DAG scheduler, unrestricted transcript ingestion, or legacy-state importer. The separately packaged Web UI and harness support each have their own release gates.
- **Evidence:** The supplied archive contained Python and a partial TypeScript port, not Rust. The Python v14 working tree is the comparison snapshot; bundled v11/v12 refs and old documents are historical context. The partial port is not the implementation target.
- **Read next:** [Design](design.md), [operating playbook](references/wave-playbook.md), [implementation tasks](tasks.md) and the eleven capability specs in this change.

## Architecture and design

### Context

The bus is not the agent runtime. Harnesses identify approved conversations independently of transport. In standalone mode the CLI calls the bus service in process; on a separate managed root the daemon acts as the central message exchange and owns every SQLite access. Unix RPC serves the CLI and local clients; MCP stdio forwards over Unix RPC for hosts that can register an MCP server. Hints signal an authorized durable reread through the current owner. The daemon can host specialized tools, but only the scoped messaging surface is in v1, exposed over MCP as the tools derived from the command registry. No raw transcript replication, TCP listener or remote access is in scope.

Evidence priority: (1) the normative capability specs in this proposal; (2) exact behavior of the uploaded working-tree Python code as exercised by synthetic fixtures; (3) Python tests as intent where they do not contradict reproductions; (4) the current TypeScript port as a drift detector; (5) old docs and archived or proposed designs. Compare source snapshot refs only to understand differences. Never infer a Rust decision from a filename like `rust-patterns.json`.

### Architecture and decisions

#### 1. Node, compiler and component boundaries

Target Node 24 on supported POSIX hosts. Use Node ESM, `node:sqlite` with `DatabaseSync`, and erasable TS with explicit relative `.ts` extensions. Pin Node-tested versions, TypeScript, and matching Node 24 declaration types. Run `tsc -p tsconfig.json --noEmit` with no per-package relaxation. Start from `references/tsconfig.strict.json`; a startup check proves SQLite, ESM, and platform capabilities on the supported binary before install activation.

Separate `cli` (parser, routing, renderer), `bus-service` (shared typed queries, authorization, transitions), `storage` (SQL, receipts and wake intents), `daemon` (ownership and bounded execution), `unix-rpc` and `mcp-stdio` (protocol adapters only), `adapters` (harness mapping), and bounded side-effect ports for clock, random IDs, process inspection, Git, file publishing, and notification. One command registry is the single catalogue from which the CLI forms, validation, read/write access, the mode fence, the scope allowlists and MCP tool exposure derive, so no front door carries its own copy of a command list. No copied Python helper names, row types, or bespoke parser internals are required. Inject time, ID generation, process probes, and file/argv executors for deterministic tests. Reject unsupported platform behavior instead of providing a weaker imitation.

Decode ingress as `unknown`: argv, environment, SQL row shapes, NDJSON, JSON files, adapter hook payloads, child results, and imported or staged metadata. Use discriminated unions for targets, commands, identity evidence, workflow transitions, and outcomes; exhaustive `never` checks for closed sets. Unknown identifiers are validated before branding. No explicit or implicit `any`, type-error suppression, unsafe double assertion, unchecked assertion from external data, or unchecked non-null assertion. Use strict-aware lint or an AST gate in addition to `tsc`. Test negative compiler fixtures in CI, not by suppressing errors in production source. No build-only transpilation or native type stripping is a substitute for typechecking.

#### 2. Isolated state and write atomicity

Default root: `/tmp/agent-bus-ts-$UID` (or an equally isolated runtime directory selected by packaging). Explicit root takes precedence over environment fallback, then the TS default; a root must be same-UID, private, non-symlink, and dedicated to this runtime. Reject the legacy default root and an existing unmarked or legacy `bus.db` even if supplied through an override. Do not chmod, open writable, migrate, or repair a refused root. Claim a new root with a runtime marker and store ID; reject a missing marker on any non-empty root rather than guessing. Refuse newer/incompatible TS schema before mutating it. No migration or shared runtime cutover for legacy v11/v12/v14.

Publish the mode and root ID under the canonical kernel-backed ownership lock. Provision using crash-durable INITIALIZING then READY and validate both marker and database. Ordinary commands do not repair an interrupted root. Managed outage is retryable or outcome-unknown, never standalone fallback. Exit stops admissions and closes SQLite before releasing ownership. Do not inherit the lock or hold DB access during a sleeping wait. Distinguish process-kill tests from validated power-loss claims.

Use WAL, foreign keys, a bounded busy timeout (baseline 5 s), `BEGIN IMMEDIATE` for write paths, and rollback-scoped savepoints. Readers do not perform housekeeping. One transaction covers the business change, audit, and wake intent(s); spool emission cannot precede commit. Store operation receipts and a transactional outbox so a crash after DB commit can return the same mutation result and replay an advisory hint without reconstructing the command. Budget compact receipt slots transactionally, reserving deterministic bounded terminal transitions for admitted work; reject new writes before threatening the reserve. Disk failure is a separate fail-closed outage. Pin root, authorized principal and normalized operation; prune sensitive content without deleting committed dedupe receipts. Multiple append attempts are allowed; duplicates are harmless. Suppress or coalesce duplicate wakeups, never reinsert or auto-execute a durable message. Distinguish authoritative state and best-effort delivery in outputs. Use a monotonic timeline for local sleeps and wall-clock timestamps for durable expiry, with validated clock inputs in tests.

A fresh root owns its files. Generate collision-resistant spool names from normalized session identifiers; adapters receive the resolved spool reference rather than compute a lossy filename. Pin a maximum event size, validate a versioned wake record, and bound incremental reads, retained audit, and poll budgets. Partial lines survive until complete; truncation/replacement resets the cursor. Do not persist bodies or secrets in spools. Explicit ACK is separate from viewing or waking. Durable state recovery is tested with separate processes and immutable fixtures.

#### 3. Identity, trust and workflow authority

Bind transport callers to provisioned principals. Keep caller, agent incarnation, managed lease, leadership epoch and task attempt separate. Use independently verified process incarnation, not PID alone; managed generation loss revokes leases, not durable mail or existing attempt records. Keep envelope authorization, routing/filter eligibility, provenance, prompt presentation, and permission to act as separate decisions. Raw payload text never establishes actor identity. Deny rules win; clearing a filter is not granting trust. Keep recipient grants scoped to current sender incarnation and human project grants scoped to members, excluding subagents. Accept structured attestation minted via the owner adapter and consumed once against the canonical operation, but do not elevate it into approval or grant. Carry an exact snapshot so a changed incarnation cannot inherit old authorization.

For queue and leader races, verify eligibility and current epoch in the same transaction that mutates. Keep review role resolution, vendor snapshot, and completion authority distinct from delivery ACK. List dependency links and validate acyclicity; do not make them implicit claim blockers. The scoped profile checks readiness at explicit dispatch. Keep the original request pack separate from brief and implementer context. Only the request's human author can supersede it; retain the old anchor and explicitly rebind affected work.

#### 4. Wake admission and harness integration

The store and outbox record what happened. Local timers and watchers are allowed to refresh a cursor without invoking a model. Managed v1 never authorizes an automatic model turn, even through legacy hooks. For an explicitly later push-certified profile, the adapter checks against the committed envelope and current recipient session, filters, trust disposition, workflow owner, and leader/claim generation where relevant. An explicit `urgent` value is presentation input, never authority. Trusted provenance still cannot approve a side effect.

| Input | Later certified push profile: standalone turn / interrupt | If not eligible |
| --- | --- | --- |
| Assignment or handoff | May start one idle turn for a currently eligible intended recipient; never interrupts active execution merely to claim another lane. | Hold for the next eligible turn or explicit pull. |
| Active cancellation, blocking decision, or blocker | May start an idle turn; interrupt only if urgent, applies to the current owned operation, genuinely cannot wait, and the adapter supports a safe interruption. | Defer without mark or ACK, or surface as operator-visible state. |
| Result, reply, query, notice, board mention, routine progress | Piggyback/digest by default. A named milestone decision travels as an explicit, authorized decision event, not a promoted status notice. | Pull or next real turn. |
| Leadership revision | Publish current epoch locally; latest notice may ride the next real turn. Never starts a standalone turn. | Full history remains queryable. |
| Low priority / listen off / unverified / declined | No standalone turn or interruption. Low is pull-only; listen-off disables any auto delivery; unverified/declined content follows the base trust/filter and pull rules, never auto-injected. | No implicit ACK, no trust promotion. |

Keep 1,500 ms as the default normal batch window, anchored to first arrival so later arrivals cannot keep moving its deadline. Flush eligible piggyback material at a real turn boundary. Delivery acknowledgments are not application ACKs. Use stable message/recipient identity for retries; reuse current epoch for dedupe of leadership hints without rewriting already delivered or audited records. A notifier crash can produce repeated observations; it cannot create a new durable business command. Without durable host admission dedupe and a tested authorization-ordering rule, remain pull-only. Preflight alone does not close the race with cancellation. Advisory hint observation can be at least once without authorizing duplicate work.

Queue work stays claimable; wake a bounded number of currently eligible capacity holders rather than waking every listener. Prefer one candidate per ready lane and use bounded fallback after a recorded unclaimed interval, without changing the claim race. Cancellation and safety alerts are never hidden by routine batching.

Use hook-local startup and reconciliation for watchers/waiters with core-owned atomic exclusivity. Agy capability-test local waiter survival; if the host does not support it, remain explicit pull rather than adding a model continuation solely to arm it. Never drain to unobserved stdout as delivery; SQLite remains authoritative. Pi nested subagents default listen-off and cannot become live through inherited variables or stale DB refresh. Claude peeks before any drain or automatic information ACK. Unsupported hosts stay explicit pull and report capability; listen-off is absolute. No adapter loads unapproved apps or external permissions.

#### 5. Scoped dispatch and independent work gates

For each lane record run/lane ID, versioned scope, mode (read/write), one named owner or eligible role target, dependency list, expected evidence artifact, budget, verifier role, fallback, and acknowledgment SLA. Pin the plan revision with the caller's leader fence at dispatch. Normalize scopes before checking overlap; conservative uncertainty is a preflight conflict. Attach a stable dispatch key tied to run and lane revision, not attempt wall time. A repeated equivalent active dispatch returns existing identity; conflicting scopes require a narrower split or an explicit serialized handoff. Read-only scopes can overlap. Start with two to four ready lanes where the work supports it; do not fill idle slots with duplicate research. Older unscoped CLI workflows remain available with legacy semantics, and this feature is not an automatic dependency scheduler.

During a wave, deterministic housekeeping and reminders are local. If interpretation is needed, an optional bounded buffer sends only aggregated decisions, exceptions, and milestone digests; it does not hold or inherit the leader's authorization. Record READY, VERIFIED, LANDED and rework in the ledger, not repeated chat relays. Start human/delivery SLA clocks at confirmed delivery when observable; track send-to-deliver latency separately so delayed delivery is visible. Post alternate reviewers before their first claim. Keep an independent verifier when required and bind verdict to the exact revision; don't start open-ended parallel reviews or admit new lanes after scope freeze without an explicit adjustment. Cap proposed fix rounds per wave with a default of two before an explicit replan; an unresolved blocking issue prevents landing.

#### 6. Role briefing and handoff

**Source and delivery.** Native skill invocation is local to one conversation. Package the operator playbook and short role cards alongside the installed skill, with a local release manifest keyed by role and revision. The approved release supplies the exact approved card bytes, not a filename from a teammate's message. A project override is possible only from an explicitly operator-approved local policy set; pin SHA-256 of exact UTF-8 bytes (no newline or normalization rewrite). Validate and render the same bytes. Keep policy and framed assignment/evidence separate. Never include role-card text, plans, or secrets in wake spools. A role card guides a participant; the core still checks actor, project, claim, plan revision, epoch, policy and approvals before protected actions.

**Briefing descriptor.** Use an internal typed descriptor with `runId`, `planRevision`, `leaderEpoch` at issue, `workId`, `attemptId` (or a handoff/review revision identifier), target, role, card release/revision/digest, immutable request reference, and typed scope/review references. A handoff offer may be accepted as a read-back while an existing authorized transfer is still pending; it cannot activate work. Commit dispatch and its briefing metadata together. For a direct registered peer pin the resolved session and incarnation; for a queue use an eligible target until an atomic claim binds a current recipient and claim generation. Protected actions revalidate their own applicable fence in addition to briefing identity. When the lead epoch advances, invalidate stale receipts. A later proven planned transfer may explicitly adopt a still-live attempt with a fresh binding. Managed restart instead marks the old attempt recovery-required; explicit recovery needs a new fence and isolated workspace. It never reuses the old launch or wakes the planner.

**One-turn intake.** The adapter preflights native identity, host delivery capability, and the pinned local bytes before automatic delivery. Direct assignments present a card and bounded task delta in the first eligible work turn. A queue hint only invites a claim: where the host has verified hooks, its claim tool returns the bound brief within that same turn; otherwise use explicit pull. The launch prompt to an authorized native child carries its own bounded brief; inherited access is not a role binding. The receiving turn can resolve only approved references. Mark transport delivery only at the observed host boundary; acceptance is a separate app-level action on the exact binding (for example, through an adapter tool backed by the CLI). Preserve existing legacy CLI signatures. Do not add a required per-peer invocation, model ACK turn, or automatic harness launch. Tools or short boot instructions must be available in the first work turn, not behind an unstated assumption that the recipient already knows the skill.

**Receipt and failures.** Store one receipt keyed by current assignment/handoff identity, recipient incarnation, claim generation where applicable, plan revision, epoch, and card digest. Outcomes are accepted or pending with a reason; illustrative reason categories: card unavailable/mismatch, target unavailable, unsupported delivery, stale revision or binding, and missing required reference. Do not use a delivery ACK as acceptance or as a review verdict. Replays reconstruct the same current outcome without creating new work or a bootstrap wake. A restart, compaction, or rebind can require hydration on the next eligible work turn or explicit pull. Changing bytes, scope or authority requires authorized repinning/rebinding; changing the incumbent without changing scope does not replay the planner's turn or automatically restart work. When capability or provenance is insufficient, hold for authorized manual/pull intake under the same validation. A manual path does not waive the cap, actor checks, or a missing card.

**Progress while quiet.** The lead processes routine results during real work, by explicit pull, or at a declared operator checkpoint. A recorded review transition may produce an actual verifier assignment through existing authorized workflow, not a status nudge to the planner. Before parking, declare who will take the next explicit dispatch action and the checkpoint/fallback route if no productive turn is expected. A watcher can flag pending progress, but cannot invent a decision or reclassify routine status just to cause a turn.

Agy or Claude owns one-time planning and reserved advice, while exactly one named Pi lead holds the operational lease. A Pi deputy is a named authorized lane owner, not an implicitly live native child. Persist the plan revision and the permitted decision envelope before activating a wave. Record the Pi lead's acceptance, current epoch, independent reviewer, backup, and a successful scope/policy read-back; park the planner only after atomic ACTIVE commits the approvals, accepted binding, current lead/epoch and next action/fallback. Use the existing authorized transfer path if an active holder must relinquish leadership, or an eligible claim after release/expiry. If Pi already holds the lease, record its acceptance without incrementing the epoch just to mark a handoff. Do not automatically take the lease from another live holder.

The planner's escalation-only policy is a further restriction on normal eligible prompting, not an override for listen-off, caller identity, trust or human confirmation. Planner status and wrap-ups are pull-only after handoff. Send a short request to the named decision owner only if the plan explicitly reserves the decision there, or permits that planner to advise on an unresolved blocker. A scope/budget request can need human approval; a planner recommendation never substitutes for it. Use a stable run/lane/decision identity and a versioned packet, not a fresh request every polling cycle. One accepted equivalent revision can schedule at most one wake within supported adapter deduplication; no repeated alert on time alone. On a materially changed decision with approved policy, allow a new revision; otherwise make it visible to the named fallback or human operator. Human-facing delivery is only through already authorized channels.

Durably record the authorized answer for the exact open decision revision even when the lead is unavailable. Separately apply it once after validating the current plan, target attempt and executing lead fence. Keep overdue decisions visible to an authorized operator even if all model hosts are pull-only. A backup can resume the same pending escalation from the checkpoint; that does not trigger a duplicate planner wake. A planner answer is never a lease transfer. Close quietly when all mandatory verification/sign-offs are recorded and the plan did not reserve final sign-off for the planner. Rehearse no-escalation closeout with zero bus-triggered planner turns, and separately rehearse a bounded authorized escalation: manual/pull visibility in managed v1, observed timely admission only for a later certified host. For actionable detail, see [the operating playbook](#wave-playbook-and-role-cards).

#### 7. Context budgets and execution lifetime

The **8,192 UTF-8 byte** cap is for all model-visible result material of a single fanout invocation combined: summaries, metadata in tool content/details actually supplied to the model, filenames/references, error text, chain substitutions, and overflow marker. Render an envelope for all lanes even if only counts plus a manifest reference fit. Keep the status of failures and blockers inspectable. Truncate/summarize on UTF-8 boundaries before the model receives content. Native hooks enforce the cap where available; if a harness cannot bound the returned model surface, the optimized profile does not use that native fanout and reports the limitation. Do not merely trim the visible UI. Keep authorized detail once in private bounded per-spawn artifacts; exclude raw transcripts and secrets by default. A child gets immutable request ID, scope/acceptance/relevant references in a small delta, not other lanes' reports or the parent's accumulated conversation.

Budget is immutable per dispatched attempt and separate from the time its claim/lease stays live. Reserve aggregate bus-controlled admission units before dispatch; unknown external admission remains charged across recovery until trusted reconciliation or approved expansion. A hard provider-cost cap requires verified host enforcement. Configure positive supported counters (e.g., model calls or turns if known, elapsed time where controllable, context/usage flags if exposed), and record which counters the host can enforce versus merely report. Offer an early checkpoint threshold (pilot: 80% of budget). Enforce at supported launch/turn boundaries; the core does not forcibly kill hosted children. At exhaustion record one typed `BUDGET_EXHAUSTED` blocker using the existing kind and a checkpoint, stop scheduling more model work for that attempt, and hold or release the claim under explicit lifecycle policy. A human-authorized replan can start a new attempt with a fresh budget and scoped checkpoint; no automatic same-scope restart loop. Keep immutable original-request/approval anchors through compaction. For a long-lived lead use one cooldown-limited compaction slot at a supported idle boundary or a human-authorized phase handoff after checkpoint; no compaction/rotation in the middle of a live critical action.

#### 8. Files, Git and process ownership

Use private staged file publication, path allowlists, no symlink traversals for protected storage, and post-approval revalidation. Publish only a coherent verified private snapshot, not an arbitrary concurrent copy or hardlink. Make complete hashed bytes visible before publishing the DB reference and reauthorize on read. No network or arbitrary command execution in the core; enumerate exact Git/local platform command builders where needed, use argv without a shell, and bound output and time. No Git hooks or user-defined filters may execute through a bus-owned operation; prove the chosen plumbing/configuration, or refuse the operation.

Git and SQLite cannot commit in one physical transaction. Track intents for multi-system operations, check pre/postconditions, revoke reservations or clean only the state this operation created after failure, and expose manual recovery where cleanup cannot safely proceed. Do not remove a dirty or unmerged worktree. Keep managed v1 external effects off at the service boundary. For later supported landing, require exact verified OID, approval and policy digest, expected-old ref compare-and-swap and separate per-repo effect authority across restart. An uncertain surviving helper blocks conflicting effects; a matching tip alone is not evidence of which operation moved it. Never run build/test commands on behalf of a wave.

Root ownership precedes SQLite open and cannot be implemented by a SQLite ownership row. A waiter may use a separately fenced lease without holding a DB handle while asleep. Only a current owner may take lifecycle actions; PID text and ordinary opens do not substitute for the stable kernel lock. File watching is an optimization; bounded reconciliation must preserve progress when watchers fail.

#### 9. Core, extension ports and packaging

The product has three levels. The trusted core owns business operations, storage and order, signed-off approval/identity rules, operation receipts, claim and lead fences, and wake policy. CLI, Unix RPC and the local MCP bridge are delivery front doors to that service, derived from the single command registry: one catalogue defines the CLI forms, validation, read/write access, mode fence, scope allowlists and MCP tools. Optional installed packages sit above those front doors:

| Package kind | v1 contract | Authority |
| --- | --- | --- |
| Harness integration | Independent Pi, Claude, Agy and OpenCode packages, enabled only where supported and approved; these four are the phase-1 package set. Run trusted executable adapters through an operator-authorized supervisor outside the daemon, managed mode only. A package may also carry an in-process bus-side part that registers only through the published extension API. Each host can use approved native hooks or legacy CLI instead of registering MCP. | A narrow operation allowlist scoped to the provisioned native session and project, derived from the command catalogue. No generic tool export or autonomous model admission. |
| Operator console | Held back from the phase-1 distribution. Separately approved Web UI service and bundled front end. Own local authenticated browser endpoint, no daemon HTTP listener. Typed Unix read projections, independent browser session, scoped observation grant. | Read-only by service contract. Activation is not permission to read another extension's telemetry. |
| Declarative pack | Manifest-defined read presets over one curated operation; digest-pinned role cards. Independently installed. | Current caller scope only; no shell, expressions, active JavaScript or writes. Preview is not workflow acceptance. |
| In-process extension | Operator-enabled local TypeScript module loaded into the writing process (the Managed Daemon executor in managed mode, the CLI process in standalone) through the published extension API; digest-pinned, listed in operator settings, never discovered from a project directory. Builtins ship with the release and load by default. | Kernel authorization, receipts and audit on every command. Manifest capabilities are shown at enable and undeclared operations are omitted; handlers never receive a DB handle, raw project state or a credential. The operator is told in-process code is not isolated from the writer's data. External gates, views and MCP tools are not offered in phase 1. |

The operator approves the immutable local artifact and explicit launch profile. Activation checks exact executable/runtime and full package digest, grants and compatible versions; no peer-driven activation, implicit downloads, package install scripts, automatic updates or arbitrary repo executables. Each child gets private framed IPC with a bounded handshake, version, nonce and generation, and a distinct revocable binding. The supervisor routes typed calls; a plugin's metadata cannot self-authorize a host or reach private daemon APIs. A trusted host hook or operator-provisioned launcher establishes actual native ownership; verify owner PID/start where possible, and do not infer it from the plugin's process or its heartbeat. Older in-flight grants are fenced at commit; operation receipts and immutable plan/card bytes survive loss or rollback without restoring old authority. Per-package failure does not change root mode, reroute clients or reactivate work.

Treat installed executables as trusted local code. A subprocess avoids loading extension code into the daemon and limits failure coupling; it is not an OS sandbox from other same-user resources. In-process extensions are the deliberate exception to that separation: they run inside the writing process, so they do not even limit failure coupling. They load only under the extension framework's kernel-boundary, capability, digest-pin and operator-only rules, and the operator is told they are not isolated from the writer's data. The API shape is a guardrail, not a sandbox: in-process code can import host modules, so operator review and digest pinning carry the trust, and the `worker` host value is reserved for a later isolated route. Do not support untrusted executable sources in v1. Keep install stages, published typed SDK and runtime schemas, local supervision and privileges separate. Report supported host/OS/API combinations explicitly. The first real executable witness is a separately packaged Pi pull adapter using public manifest and wire contracts on unchanged core; pair it with a distinct approved non-MCP client. Do not claim native push or full managed workflow parity from the pilot.

The first Web UI version provides Needs Attention, Wave Map, Events and Live Sessions. The Live Mosaic periodically reorders unpinned panes from coalesced live activity; Follow remains stable. Rank from authorized scoped adapter or permitted file-metadata signals only; the metadata path reads zero log payload bytes. Follow offers an opt-in bounded sanitized content view only for separately granted session and source profiles. Source handling stays in the harness extensions. See [the normative transcript profiles](#transcript-inputs-normalization-and-release-profiles). No replay, heartbeat, rotation baseline or unauthorized session influences ranking. The UI exposes observation and bus state separately, with bounded subscriptions, visible gaps and revocable grants. Revoking an adapter's observation must not make ordinary core status unavailable. Raw logs, history search, custom browser plugin scripts, remote sharing and dashboard writes are outside console v1.

The fork adds interaction detail to the independent console. Add a scoped peer inspector, evidence previews through opaque references, and a read-only readiness/GC eligibility view; no preview writes or creates a roster. Authoritative drift uses durable identities, not a title match in a board message. V1 remains read-only and uses no direct SQLite. No component reads console log payloads without the distinct content grant and active viewing subscription. A later write-enabled profile may expose the fork's Plan Builder and operator controls. It must use named, typed and audited operations with separate grants: pin preview and verifier intent, validate atomically at dispatch admission, link task/assignment IDs for ledger reconciliation, and surface partial/unknown outcomes without duplicate sends. Listener, trust, filter, daemon and cleanup controls are never enabled by inheriting an operator CLI identity.

#### 10. Public CLI, cutover and optional modules

The mapped command groups in the evidence appendix are the compatibility boundary; derive exact flag forms, JSON field types, nullable vs absent behavior, and exit status from the freeze corpus. Pretty-text layout can change except where a fixture or documented adapter consumes it. Preserve stdin/stdout channel separation. Adapters invoke the configured TS executable with argv, never silently mix namespaces or write SQLite. Python, standalone TS, and managed TS each have isolated roots. Cut over a complete validated profile, not individual paths. Authenticate the expected root before dispatch; rollback restores the prior profile and separate root, not history continuity.

Verify actual release launchers and selected host hook targets, not only source files under the port tree. Test strict build plus native entry behavior separately. macOS ancestry batching is a possible performance adaptation, not authority; verify process start on reuse and bound discovery by the advertised host hook deadline. Canonical approved repository aliases may collapse to one scope without weakening protected-state path checks.

Keep optional operations behind explicit capability checks. The headless runner, if enabled, is a human-started integration with an explicit opt-in sender policy and harness permissions unchanged or more restrictive. It cannot be enabled by an inbound message. Separate read-only observations from destructive maintenance; require target-specific operator authorization for destructive actions, re-check at execution, and report skipped or unavailable options. Translate TUI functionality using a bounded terminal renderer or equivalent; keep deterministic frame output for automation. Provide install/uninstall plan, staged activation, non-clobbering rollback, and an explicit supported hook/runtime matrix.

Skill Manager runs separately. Catalog definitions are data, and each source command comes from fixed, audited code. Preview, fetch authorization, destination-write authorization, and approval to replace drift are distinct; a fetch confirmation never means write approval. Do not use tool metadata or source content as approval.

#### 11. Measurement and rollout

Use stable IDs for run/wave/lane/attempt/spawn, message and delivery generation. Count stored events, hints, allowed/skipped decisions, piggyback versus standalone/interrupt turns, suppressed duplicates, unexplained/lost deliveries, time to first accepted action/blocker, completed verified lanes, p50/p90 child turns, context and budget exhaustion. Record fresh input, cache read/write, output and provider-reported cost where comparable; if provider input includes cached tokens do not double-count them. Keep existing `fresh_output` for compatibility but label it a proxy, not cost. Unknown is explicit and excluded from totals with completeness reported. No raw prompt or transcript telemetry.

Do not hardwire historical audit numbers, provider pricing, or cache-hit assumptions. First prove deterministic fixture invariants, then replay a representative multi-lane wave in isolated roots with identical task inputs, review gate, model configuration and cutoff conditions. Report timings and quality differences; do not enable broad suppression if work disappears, timed blockers regress, or review quality drops. Roll out caps and usage first, then scoped dispatch and budgets, then adapter-specific wake gating behind a reversible profile. Model tiering is explicit role selection at an authorized worker launch or eligible queue claim, not an automatic permission change, and requires non-regression on the same evidence/verifier gates.

### Risks / Trade-offs

- **Separate state breaks continuity across a cutover.** Stop, drain, or explicitly re-register; surface what does not carry over. No covert importer or dual write.
- **Python behavior varies by snapshot.** Use the supplied working tree plus tests as evidence, freeze a contract fixture, and call out discrepancies instead of collapsing them behind a fake schema version.
- **Same UID is not isolation.** Private directories and CLI safeguards prevent accidental cross-session effects; a malicious same-UID process with filesystem access can rewrite local state. State that limitation rather than presenting attestation as a multi-user security boundary.
- **Lost notifications and uncertain effects.** The DB owns durable mail; a lost response can leave an external effect or host admission unknown. Keep the reservation/fence and reconcile or stop, rather than claiming exactly-once external effects.
- **Harness hooks/OS APIs vary.** Smoke-test real adapters on Linux/macOS where supported. Test unavailable runtimes and unavailable file wakes explicitly.
- **Port qualifies under one compiler but is not verified parity.** Compile-only checks are weak evidence. Independent-process competition and adapter golden fixtures gate cutover.

### Delivery and cutover

1. Establish a sandboxed baseline on copied fixtures; record exact working-tree file hashes and configure corpus redaction.
2. Prove shared strict TS service and fresh-root ownership first. Run CLI-over-Unix golden/failure fixtures, then enable local MCP scoped messaging. Keep managed v1 pull-only. Existing roots are not migrated.
3. Test one adapter at a time against the TS namespace; verify the supported CLI shapes, routing, and platform capability. Do not share legacy lockfiles.
4. Time cutover with quiescent queues or explicitly accept that in-flight state stays with the legacy runtime. Keep the Python installation and root intact. Rollback changes adapter configuration; it does not merge the two stores.

### References

- [OpenSpec concepts and change layout](https://github.com/Fission-AI/OpenSpec/blob/main/docs/concepts.md)
- [TypeScript compiler option reference](https://www.typescriptlang.org/tsconfig/)
- [Node.js SQLite API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)
- [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [Source evidence and reconciliation](#behavioral-evidence-and-cli-contract)

## Wave playbook and role cards

Use this for scoped implementation waves. The **deputy-led profile** adds a separate planner who parks after a Pi lead takes the operational lease. Ordinary unscoped CLI workflows remain available. The bus routes work and verifies identity, fences and recorded gates; people and participants judge code and run tests. Managed v1 is explicit pull only and initially supports scoped messaging, not full managed wave automation. Apply the full workflow below only where each required capability is separately enabled. Enable automatic delivery only in a later profile with proven native admission dedupe and cancellation ordering. A CLI-based host can operate on the same managed root without MCP registration.

### 1. Prepare and brief the planner

1. Invoke the mounted Agent Bus skill in the **planner's** conversation. It is local to that conversation. Start/register intended peers through their normal harness entry point; registration alone neither gives them instructions nor starts a model turn. Peers do not each need an additional skill invocation.
2. Capture the human-approved request as an immutable pack. Record project, run, plan revision, base revision, workflow mode (`wave` or `rolling`), approved card release, and who can decide which issues. Pin each ready lane's write/read scope, shared seams, dependencies, positive budget, named owner or eligible pool, acceptance and expected artifact.
3. Name the active Pi lead, eligible Pi backup, Pi deputies, independent verifier and optional separate integrator or critic. Pick routing that preserves independence even on fallback. Record delivery SLA, first action owner, declared progress checkpoints and fallback path. Confirm native session bindings and briefing capability outside model turns. Keep unresolved scopes pending instead of filling every available slot.
4. Run the planner on the original request and its planner card. Plan once; do not ask it to inspect ordinary ready/landed chatter or sit on the operational lease.

### 2. Hand off in one work turn

Send the Pi lead one authorized **handoff** with the Lead card, plan and request references, allowed and reserved decisions, and the checklist below. The card can be locally resolved, not recopied into every message. The lead uses the first work turn to validate the brief, read back the scope/limits and accept or report a blocker. A stored message or transport ACK is not acceptance.

```text
Run / approved plan revision / original request:
Planner / authorized decision owners:
Pi lead / current lease epoch / named backup:
Ready lanes and their owners / worktrees / dependencies:
Verifier and required gates / evidence:
Permitted decisions / reservations / final sign-off:
Per-attempt limits / rework cap / integration mode:
Next dispatch owner and action / delivery SLA / fallback:
Checkpoint / read-back and acceptance identity:
```

Keep the receipt durable. If Pi holds the lease, use that epoch. Otherwise use the existing authorized transfer or release and eligible claim path; do not seize from a live holder or increment the epoch solely to mark a handoff. Park the planner only after the exact accepted read-back and live Pi epoch are committed in an ACTIVE handoff with the next action and fallback. If either is missing, keep the handoff pending. The parked planner is escalation-only, not a blanket `listen off` workaround; unsupported scoped pushes stay manual/pull.

### 3. Send each participant only what it needs

| Recipient | First actionable input | Subsequent input |
| --- | --- | --- |
| Planner (typically Agy or Claude) | Planner card + immutable request + approval boundaries | Only an authorized decision packet after parking |
| Pi lead | Lead card + current plan/checkpoint + handoff receipt fields | Readiness and gate progress on existing work turns or explicit pull; current blockers as eligible |
| Lane deputy | Deputy card + one assigned lane, approved scope/worktree, acceptance checks, budget, expected artifact, return route and request ref | Changes applicable to that lane; never sibling transcripts |
| Independent verifier | Verifier card + original request, exact candidate revision, gates and permissible evidence | Re-review the new candidate revision; do not inherit a verdict on a previous SHA |
| Backup / optional integrator / critic | Its own card and current authorized slice of checkpoint or gate inputs | Backup stays quiet until lawful takeover; integrator and critic report evidence, not new permissions |

The scoped assignment carries run, plan revision, epoch, work/attempt ID, target, role card identity and request ref. For a named peer send the bounded assignment to that peer. For a role queue, the wake can be a small claim invitation; the **winning** claim returns the bound briefing during the same work turn. If you delegate to an authorized native child, pass its scoped input via the native launch prompt; it does not get your claim or listen privileges.

Example first Pi deputy input, shown here as operator-readable text rather than a required wire syntax:

```text
Approved local policy: Deputy (card at the run's pinned release and digest)
Assignment: run CSV-8 / plan 3 / epoch 12 / lane parser / attempt 1
Request: approved request pack reference
Owns: parser code and its isolated tests in the assigned worktree
Do not edit: shared schema or renderer
Acceptance: round-trip the pinned UTF-8 fixtures; report the commands and revision
Budget / return: use the pinned limits; return READY plus SHA/evidence or BLOCKED to the Pi lead
```

First-turn result: accepted, or blocked with the concrete reason. If an approved card or required ref is missing, unreadable or mismatched, don't guess from a roster post or attachment. Hold pending, expose the reason, and resolve through the authorized fallback. Do not send a second prompt just to load the skill or acknowledge the first.

### 4. Run, verify and integrate

- Dispatch ready, nonoverlapping work explicitly under the current epoch. Dependencies becoming ready do not automatically dispatch new lanes. Reuse the same active dispatch identity on a retry of the request. Avoid both a roster mention and a direct assignment for the same work.
- Deputies apply their lane checks and report `READY` with branch, SHA, commands/results and evidence reference, or report a blocker. A self-check is not independent verification. Bind `VERIFIED` or `REQUEUE` to the checked SHA; if the plan calls for a separate semantic review, bind `APPROVED-T2` or `REQUEUE-T2` to that SHA too. Use an eligible non-author; when the existing independent-vendor gate is selected, it also enforces its vendor/authorized-human rule. A named substitute must satisfy the same gate. Treat implementer claims as claims, not verification.
- Use wave (integrate once after lane gates) or rolling (integrate as the declared gates clear), without silently changing modes. For either, final required review must match the exact integration tip before fast-forward landing. Record `LANDED` and the final revision. Never let a routine status post bypass gates, resolve work in a different claim, or broaden a scope.
- Default to no more than two proposed fix rounds on the optimized wave unless the approved plan sets another finite cap. At the cap, use an authorized replan or leave blocking work open; log adjacent nonblocking findings for a separate wave after freeze. Keep attempt budgets separate from claim renewal. Reserve aggregate run/lane admission before dispatch; an unconfirmed launch stays charged until trusted reconciliation. Following a managed restart, require explicit recovery and a fresh fenced attempt with an isolated validated workspace.
- The lead pulls progress on real work turns or at the declared operator checkpoint. Local timers and watchers maintain visibility without purchasing a model turn. A critic or buffer may report an exception within its mandate; it cannot take leadership, create an automatic dispatch or declare land approval.
- Checkpoint at the declared milestones and before succession: plan and card release, active epoch, lane/owner and claims, integration tip, accepted evidence, remaining limits, and open decisions. A successor claims or transfers through normal fencing, validates current receipts, and rebinds affected work from the checkpoint instead of replaying conversation history.

### 5. Escalate and close

| Case | Route |
| --- | --- |
| READY, LANDED, routine review, bounded retry | Responsible participant and Pi lead; no planner turn |
| Stalled lane with eligible fallback | Pi handles the approved fallback; otherwise leaves it pending |
| Reserved decision, unresolved blocker within planner mandate, expressly reserved sign-off | Current lead sends one bounded packet to the named decision owner |
| New scope, additional budget or permission requiring human approval | Authorized human approval route; planner advice cannot substitute |
| Pi lead unavailable | Named backup under a new lawful epoch; escalate only if authorized recovery cannot proceed |

Use up to **2,048 UTF-8 bytes** for the entire model-facing escalation packet; keep evidence behind approved references:

```text
Decision ID and revision / run / lane / plan revision / lead epoch:
Decision needed:
Recommendation and tradeoff:
What waits and what may continue:
Deadline / approved fallback:
Evidence references:
```

Deduplicate by decision identity and revision. A late answer cannot schedule work on a superseded decision. Revalidate plan, authority and current executor before acting. No timer-driven reminder turn. Record a planner answer durably even during a lead vacancy. It stays pending until a current lead applies it once against the exact decision and plan. An overdue decision remains visible to an authorized operator without duplicate escalation. An answer never transfers the lease. If approval remains missing, keep affected work blocked. Close quietly if gates are recorded and no planner sign-off was reserved; save a pull-only wrap-up. Report initial planning cost separately from post-handoff planner turns and uncached input. Unknown usage is not zero.

### Default role card copy

These are the default template texts for implementation, not remote system prompts. Package each card as its own approved UTF-8 file, assign a release and role revision, and pin its digest. Append only the relevant assignment fields and validated references.

#### Planner

> Read the immutable request. Produce one scoped plan: lanes, dependencies, checks, budgets, roles and fallback. State what Pi may resolve, what decisions are reserved, and when a human must approve. Hand the plan to the Pi lead. Park only after the recorded read-back and live epoch are confirmed. After parking answer only the active authorized decision presented; do not take the operational lease.

#### Pi lead

> Validate the pinned card, request, plan, scope and target binding. Read back ready lanes, delegated authority, escalation rules and first action. Accept or report what blocks intake. Dispatch ready work only under the current lease. Keep retries and review within the approved plan, checkpoint, and route only unresolved or reserved decisions to their owner. Routine progress stays here.

#### Lane deputy

> Validate this lane and its binding before acting. Accept or report the concrete blocker. Work only in your authorized scope and workspace, within the attempt bounds. Run the declared checks and return the exact revision and evidence reference or blocker. Do not authorize unrelated work, approve your own review, or alter the budget.

#### Independent verifier

> Validate your eligibility and the original request. Review only the named revision against the declared gates. Independently rerun or inspect the required evidence; implementer claims remain claims. Return a revision-bound verdict with supporting evidence or a concrete requeue reason. Seeing the brief or ACKing it does not approve the work.

#### Backup lead

> Do not act as lead until an authorized acquisition or transfer is confirmed. Read the current checkpoint and revalidate active claims, review and open decisions. Accept the new binding and continue under its epoch. Do not initiate a new planner turn just because authority changed.

#### Integrator (optional)

> Act only within your recorded integration authority. Recheck exact work and review revisions and the permitted merge path. Stop on conflict, stale approval or changed scope. Record the exact merged or landed revision and evidence without editing or reviewing your own implementation.

#### Critic (optional)

> Observe only the approved milestone and evidence scope. Report actionable gaps in ownership, evidence or overdue gates to the operational lead. Do not assume scopes, launch work, block a lane directly, approve work or ping the parked planner.

## Normative capability requirements

### Runtime and CLI

Keep the TypeScript runtime isolated from legacy state and preserve the public command contract with strictly typed local execution.

#### Requirement: Independent runtime state
The TypeScript runtime SHALL only use a private same-UID state root marked for this runtime. It SHALL reject a legacy, unmarked nonempty, symlinked, foreign-owned, or incompatible root without modifying it. A fresh root SHALL have an independent schema version and runtime identity.

##### Scenario: Legacy database remains untouched
- **WHEN** an operator selects the legacy Python root through any override
- **THEN** the command rejects the root before changing any file, lock, permission, journal, or database

##### Scenario: Namespace coexistence
- **WHEN** Python and TypeScript run simultaneously with their defaults
- **THEN** no session, notification, database row, lock, or artifact is visible across the two roots

#### Requirement: Local and transactional core
A standalone root SHALL run the shared bus service without a daemon, network listener, or managed harness process. The managed root SHALL execute the same service only inside the daemon, including SQLite reads. Durable changes and their audit/wake intents SHALL commit atomically; failed transactions SHALL emit no wake. SQLite SHALL be authoritative and a notification failure SHALL NOT erase a committed command.

##### Scenario: Crash after commit
- **WHEN** the process exits after committing a send but before emitting its wake
- **THEN** the message remains readable and notification recovery does not insert it again

##### Scenario: Nested operation rolls back
- **WHEN** a nested action is rolled back and the outer transaction succeeds
- **THEN** neither durable rows nor wake intents from that nested action are exposed

#### Requirement: CLI compatibility contract
The CLI SHALL preserve the frozen working-tree Python argv and stdin semantics, machine JSON shapes, and exit-code categories for the command groups listed in the compatibility appendix, subject to its explicit exceptions. JSON output SHALL contain no decorative stdout, preserve absence versus null, and emit stable machine error codes where the baseline has them.

##### Scenario: Existing automation runs unchanged
- **WHEN** an existing caller runs a covered legacy argv/stdin fixture against the new executable and its own TS state
- **THEN** normalized machine output and exit status match the fixture without a parser or flag rewrite

##### Scenario: Unsupported behavior is explicit
- **WHEN** a recognized optional command is not supported by the current runtime or harness
- **THEN** it fails with an actionable diagnostic and performs no fallback on the legacy runtime

#### Requirement: TypeScript is strict at every boundary
Application, adapters, tools, and tests SHALL pass one pinned strict TypeScript configuration at least as restrictive as the supplied template. External data SHALL be decoded before use. Type-check and static audits SHALL fail for unsafe escape hatches, dynamic shell execution, or network dependencies in the core.

##### Scenario: Invalid fixture cannot typecheck
- **WHEN** test code attempts unchecked array indexing, leaks an implicit any, treats a catch variable as an Error without narrowing, or supplies undefined for an absent-only field
- **THEN** CI fails the negative fixture as expected and the production sources compile with no diagnostics

#### Requirement: Explicit root modes and SQLite ownership
A fresh private local-filesystem TS root SHALL be explicitly provisioned as standalone or managed with an immutable root ID and matching schema marker. Managed state SHALL NOT silently downgrade on daemon stop, outage, denial or timeout. In-place conversion, import, restore and clone are out of v1; existing roots remain isolated.

##### Scenario: Direct access is fenced
- **WHEN** the daemon or a standalone operation attempts to access a provisioned SQLite root
- **THEN** Any future import or restore SHALL use a new root namespace, invalidate old bindings and not dispatch restored pending effects.
- **AND** A single stable kernel-backed ownership lock per root SHALL be acquired before any compliant SQLite open, including initialization, migrations when supported, read-only queries and helper access.
- **AND** A standalone invocation holds it through DB close; the daemon holds it until ingress closes, admitted DB work drains or resolves, and SQLite closes.
- **AND** Lock descriptors SHALL NOT leak into children.
- **AND** A missing marker on a nonempty root, a partial marker or a mismatch SHALL fail closed.
- **AND** Initialize an empty root under lock using persistent INITIALIZING then READY publication after DB validation; use durable atomic marker replacement with parent-directory synchronization, and an explicit, idempotent repair path under lock.
- **AND** Status that never opens SQLite is informational and grants no authority.
- **AND** Document the supported local filesystems, process-crash boundary and distinct power-loss policy.

##### Scenario: Crash during provisioning
- **WHEN** the initializer stops at any durable publication boundary
- **THEN** ordinary openers reject incomplete state without dispatch or schema mutation; authorized repair validates the original root ID before reaching READY

##### Scenario: Live but unresponsive owner
- **WHEN** the daemon is paused and a CLI or helper cannot reach it
- **THEN** the CLI returns managed unavailable without opening SQLite and another process cannot acquire ownership

##### Scenario: Ownership survives races without leaking
- **WHEN** two processes start concurrently or a helper outlives a killed daemon
- **THEN** only one database owner exists at a time, a surviving helper has no inherited ownership lock, and no implicit standalone open occurs

#### Requirement: Shared service and local ingress contracts
CLI, Unix RPC and the local MCP stdio bridge SHALL use one typed domain, authorization, transition and SQLite service. The standalone CLI calls it in process; managed CLI and allowed non-MCP hooks use Unix RPC; an MCP host can call the stdio bridge without issuing shell commands; it forwards to Unix RPC. This release has one daemon listener and two client protocols.

##### Scenario: Local transport contract is enforced
- **WHEN** the operator activates a managed client profile or opens a new connection
- **THEN** A separately bindable authenticated Streamable HTTP MCP endpoint, remote transport and full MCP tool parity are deferred.
- **AND** MCP tools SHALL be derived from the single command registry: `tools/list` SHALL list only catalogue entries marked for MCP that the caller's principal kind may call, and no other tools. External extension commands SHALL NOT be listed as MCP tools in phase 1.
- **AND** The four current MCP transport shapes are preserved verbatim as transport contracts, not regenerated from registry argument schemas: `inbox` and `status` take no arguments; `send` takes `to`, `body` and `op`, plus optional `kind`, `subject` and `priority`; `ack` takes `id` and `op`. Write tools SHALL require an explicit operation id.
- **AND** A validated install profile pins the executable, mode, root ID, endpoint locator and compatible wire/capability floor.
- **AND** Authenticate and bind the peer, expected root and compatibility on the same connection before sending scoped tool credentials or business payload.
- **AND** The endpoint path and claimed MCP metadata do not prove authority.
- **AND** Bound input frames, in-flight work, responses, deadlines and cancellation handling; use protocol-only stdio stdout and redacted diagnostics.
- **AND** All request and response shapes are runtime-decoded irrespective of compile-time types.
- **AND** Activate or roll back the complete adapter profile to its own root; no hidden state merge, policy workaround, auto-bootstrap or route fallback.

##### Scenario: Crossed sockets or wrong profile
- **WHEN** valid roots A and B listen and a launcher for A is given B’s socket or a missing root
- **THEN** verification fails before the business payload or scoped credential is sent; there is no dispatch, fresh root or fallback

##### Scenario: Healthy mixed harnesses
- **WHEN** an MCP-capable client and a non-MCP host use the same approved managed root
- **THEN** each can send to the other, reads observe one authoritative store, and the latter uses its approved CLI without MCP registration

#### Requirement: Durable operation outcomes and replay
Retryable mutations SHALL carry a stable business operation ID generated before transmission and independent of transport IDs. Scope the receipt to root and explicitly provisioned stable principal, bind canonical command/schema, scope, normalized arguments and applicable incarnation/epoch/attempt in its fingerprint, and atomically commit selected IDs, result, mutation, audit and wake intent.

##### Scenario: Recovery is scoped and non-mutating
- **WHEN** submission is interrupted or a previously committed key is presented
- **THEN** Current authorization governs status and separately governs disclosure of stored content; replay SHALL NOT re-execute or renew authority.
- **AND** After pruning result content retain a committed fingerprint/receipt for the root lifetime and return a typed committed/result-unavailable outcome.
- **AND** Unauthorized requests SHALL NOT disclose existence or data.
- **AND** Distinguish success including empty, rejected or incompatible, unavailable before submission, and possible submission/outcome unknown; project these deliberately to CLI and MCP.
- **AND** Preserve healthy legacy CLI output and no-data exits.
- **AND** A managed failure SHALL NOT look like empty mail or no claim.
- **AND** Scripts can retain an explicit operation ID and use scoped status recovery.
- **AND** An ordinary rerun with no retained ID after an ambiguous outcome is not safe; there is no automatic replay as a fresh operation.

##### Scenario: Commit before lost response and credential rotation
- **WHEN** a legacy auto-ACK commits, its reply is lost, new mail arrives and credentials rotate
- **THEN** unauthorized recovery discloses nothing; properly provisioned recovery returns the original authorized result or limited status and does not acknowledge the new mail

##### Scenario: Concurrent replay and result pruning
- **WHEN** the same key within an explicitly shared provisioned principal binding is raced through CLI and MCP, then replayed after result pruning or with changed arguments
- **THEN** one effect commits; exact retry reports prior commit even without result, a changed fingerprint conflicts, and neither retry emits a new wake

#### Requirement: Receipt capacity cannot erase replay identity
Bound the compact receipt namespace with transactional root and scoped admission limits. Reserve deterministic terminal-operation capacity for accepted work. Exhaustion SHALL reject new effects before mutation and SHALL NOT erase dedupe receipts or use unapproved fallback. Treat disk failure as a separate outage.

##### Scenario: Limited capacity after restart
- **WHEN** the normal receipt pool is exhausted and an authorized operation terminates already admitted work after restart
- **THEN** exact reserved capacity remains usable while storage works, new effects fail before commit, and replay never consumes an extra slot

#### Requirement: Installed launcher and cutover conformance
Installed entry points SHALL prove Node support, expected executable and root identity, skill catalog and enabled host profile compatibility before activation. Test exact supported launcher, flags, JSON, exits and deterministic terminal views. Keep Python rollback explicitly isolated; never infer fallback from launcher errors or migrate legacy state during a smoke check.

##### Scenario: Unsupported runtime or mismatched live root
- **WHEN** an installation preview finds an incompatible Node host, legacy root or unsupported adapter form required by the installed hook
- **THEN** activation stops without running a mutating smoke test, replacing the known-good profile or reopening legacy SQLite from TypeScript

##### Scenario: Public terminal fixtures
- **WHEN** the installed CLI renders a supported dump-frame size or watches a quoted activity label
- **THEN** valid dimensions produce the expected bounded frame, malformed dimensions fail distinctly, and labels cannot confuse machine-readable output or terminal framing

### Adapter extensions

Allow independent, trusted local harness packages and data-only project packs without putting their authority into the bus core. A harness package may also carry an in-process bus-side part; it registers only through the published extension API and gains no core authority from loading.

#### Requirement: Harness integration is an optional package
The core SHALL build, start and provide reference CLI, durable storage and managed local messaging with no native harness extension installed. Pi, Claude, Agy and OpenCode support SHALL be separately packaged integrations, including any approved host hook and adapter code. A supported host package SHALL depend only on published ports: the wire contracts, the adapter SDK and the published in-process extension API. It SHALL NOT depend on private daemon modules.

##### Scenario: No native harness installed
- **WHEN** the operator starts a clean core with every optional extension absent
- **THEN** standalone CLI and managed Unix messaging remain usable and unsupported host features are reported without probing or starting a harness

##### Scenario: Install a separately built host package
- **WHEN** an independently built Pi pull adapter is installed into an unchanged production daemon
- **THEN** the package is usable via public contracts without a core rebuild, identity installed by naming convention, or special-case dispatch for its package ID

##### Scenario: Bus-side part uses only the published extension API
- **WHEN** a harness package's in-process part is loaded
- **THEN** it registers through the published extension API and receives no database handle, raw project state or credential

#### Requirement: Approved immutable executable package
An executable extension SHALL be explicitly approved trusted local code. Stage a local package under an immutable version/digest; validate strict manifest, platform/API range, pinned runtime, executable/argv, dependencies/digests, declared grants and budgets before launch. Refuse undeclared entry paths and capabilities. Installation SHALL NOT run project/package scripts, auto-fetch, expand requested rights, or activate from repository discovery.

##### Scenario: Unknown or changed package
- **WHEN** a digest, dependency, launch path, API compatibility or requested privilege differs from the approved profile
- **THEN** no executable is started and prior core and unrelated extension functions remain available

#### Requirement: Supervised executable plugins use a public bounded protocol
In managed mode, an operator-authorized supervisor outside the daemon process SHALL spawn the exact approved argv of an out-of-process package (adapter, console or pack kind) without a shell, with a minimal environment and a controlled cwd. It SHALL use private framed IPC and versioned, runtime-decoded messages with bounded size, rates, deadlines and diagnostics. Children SHALL NOT inherit daemon DB files, lock descriptors or service credentials. In-process extensions MAY additionally be loaded into the writing process (the Managed Daemon executor, or the standalone CLI). They are governed by the extension framework's kernel boundary, capability, digest-pin and operator-only rules, not by this supervisor contract. The operator SHALL be told that in-process extensions are not isolated from the writer's data.

##### Scenario: Trusted code limitation
- **WHEN** the operator previews a same-user executable or in-process installation
- **THEN** the UI or CLI explains that supervision limits failure coupling and in-process loading does not even do that; neither protects against hostile same-user OS access, and execution of untrusted packages requires a different, independently verified OS boundary that is not supported in phase 1

##### Scenario: Broken child
- **WHEN** one child hangs, exits, emits oversized frames or floods stderr
- **THEN** the supervisor contains the IPC/output failure, reports that extension unavailable, and does not block the daemon or leak raw diagnostic bodies

##### Scenario: Standalone runtime stays complete
- **WHEN** an executable adapter is enabled in a standalone profile
- **THEN** the runtime reports unsupported without spawning it; standalone CLI and applicable data packs still work

##### Scenario: In-process extension in the daemon
- **WHEN** an operator-enabled, digest-pinned in-process extension is loaded by the Managed Daemon
- **THEN** its commands run through kernel authorization, receipts and audit like any other command, and the supervisor's out-of-process packages are unaffected

#### Requirement: Private handshakes do not mint authority
Validate package digest, protocol compatibility, launch nonce and current profile generation on the private channel before enabling operations. Effective access SHALL be the approved package grant intersected with the current principal, root, project, role and bound session. Advertised capabilities, child PID, MCP registration and transport pings SHALL NOT mint session, lease or work authority.

##### Scenario: Live child with dead or unverified host
- **WHEN** a plugin keeps sending requests after its bound host exits, reuses a PID or supplies unverified native session data
- **THEN** the daemon refuses live binding and renewal; an independently authorized pull can still work if appropriate and durable state remains available

#### Requirement: Executable adapter v1 scope and first release witness
The phase-1 distribution SHALL include independently installable Pi, Claude, Agy and OpenCode harness packages. The Web UI console package is held back to a later phase. Pi is the first independent managed pull witness. Agy ships at rollout state hold, unverified, until its deferred acceptance tasks run. Native heartbeat requires independently approved host evidence outside model turns. The adapter principal SHALL be granted only scoped messaging, explicit ACK where authorized, and narrow lifecycle evidence, as derived from the command catalogue. It SHALL NOT get autonomous wake, workflow claims, model change, process or Git effects, or any MCP tool beyond those its catalogue scopes permit.

##### Scenario: Package set is complete
- **WHEN** the v1 distribution is assembled
- **THEN** the core and the four harness packages are present, each lists its tested operation forms, supported hosts and rollout state, and an unverified form (including every agy form) is not stated as supported

##### Scenario: Real out-of-tree adapter
- **WHEN** the approved Pi adapter is installed on a clean managed root alongside an approved non-MCP client
- **THEN** it can verify binding, renew outside model turns, pull scoped mail, explicitly ACK and detach; the non-MCP path interoperates without MCP registration and neither read starts a turn

#### Requirement: Atomic activation and grant retirement
Stage and validate a complete profile before atomic activation. Upgrade, disable or rollback SHALL revoke old grants and retire old IPC generations; delayed requests are fenced at commit. Retain approved content digests and receipts as evidence, never stale authority. The supervisor may stop only its own adapter child; daemon/adapter failure does not kill a harness, reassign work, refund unknown admission or replay external effects.

##### Scenario: Lost reply during replacement
- **WHEN** an ACK commits before its reply is lost and the adapter is then replaced
- **THEN** an authorized retry with the original operation ID recovers the original outcome, an old channel cannot commit a new action, and rollback never rewinds durable state

#### Requirement: Data-only packs remain separately installable
Support an explicitly installed independent data pack with namespaced presets over one curated read-only operation and digest-pinned role cards. The pack SHALL NOT run code, evaluate expressions, widen query scope, add public MCP tools, shadow stable commands, perform hidden ACK or confer role authority. The core reauthorizes the resolved operation on every use.

##### Scenario: Handoff-kit tracer
- **WHEN** a separately authored handoff-kit adds an unread inbox view and role-card preview
- **THEN** it installs without a core change and works in supported standalone and managed profiles without a state change or model turn

### Operator console

Provide a separately installable local Web UI for authorized decisions, wave status and live session activity without adding browser or harness dependencies to the core.

#### Requirement: Operator console is an optional read-only extension
The console SHALL be its own package and independently enabled local service with a distinct, revocable versioned read-only projection identity. It SHALL NOT access SQLite or inherit an adapter or model credential. Expose only authenticated local same-origin browser access with no remote listener, third-party assets, raw payloads or a browser plugin script API. No page action may ACK, renew leases, claim, make a decision or wake an agent.

##### Scenario: Console stops or is never installed
- **WHEN** the operator disables the console or a browser request hangs
- **THEN** the daemon, CLI and separately installed harness adapters keep operating, and the core does not start an HTTP listener to compensate

##### Scenario: Telemetry grant is revoked independently
- **WHEN** Pi activity is revoked but the console's core status grant stays active and a viewer reconnects with an old cursor
- **THEN** live and replayed Pi activity are refused, normal status remains available and the console cannot substitute raw-log access

##### Scenario: Authority does not cross extensions
- **WHEN** a console tries to consume another project's adapter telemetry or execute a business operation
- **THEN** the service returns no unauthorized content or action even if both extensions run locally

#### Requirement: Authoritative state and observed activity are distinct
The console SHALL show Needs Attention, Wave Map, Events and Live Sessions as distinct operator views. Attribute bus state and harness observations with separate freshness. Evaluate authorization for projections and observation on every subscription/reconnect. Hide unauthorized rows and their counts. Do not infer completion, lease validity or task approval from a signal, a disconnected browser or quiet output.

##### Scenario: Quiet blocker and stale event
- **WHEN** a quiet verifier is blocked while other sessions emit current activity and an old source reconnects
- **THEN** the authorized durable blocker stays visible and old observation does not imply completion or become fresh activity

#### Requirement: Live session panes rearrange without reading log bodies
Live Mosaic SHALL reorder unpinned panes periodically from approved coalesced metadata signals and SHALL be pausable. Follow SHALL bind pins to exact session incarnations and stay stable. Mosaic SHALL NOT read log payloads or rank sessions using transcript content. Show unavailability and gaps. Separately granted sanitized content is Follow-only.

##### Scenario: Log growth without parsing
- **WHEN** an authorized live source updates, another source rotates, and a user reads a pinned pane
- **THEN** only the eligible live update may reorder unpinned panes, the pinned pane stays put, and log payload read count remains zero

##### Scenario: Overload and scope revocation
- **WHEN** a viewer is frozen during a burst, the source fails, or the observation grant is revoked
- **THEN** bounded readers cannot stall core execution, gaps or expired access are displayed, new delivery and replay are denied after revocation, and already delivered browser copies are not represented as recalled

#### Requirement: Console acceptance is independent of adapter and core release
Stage console readiness independently. A mock may verify layout, but usable metadata-only readiness SHALL be proved on at least one approved real activity source without reading log payloads. Complete release claims for the separately granted readable Follow capability follow its own four-profile evidence gates. Test a noisy multi-session run, a quiet blocker, stable keyboard/focus behavior, revocation, resource limits and failure isolation under named host conditions.

##### Scenario: Live UI has no verified source
- **WHEN** the only available events are synthetic fixtures
- **THEN** the UI is labeled a prototype and the real-source acceptance gate is not reported passed

#### Requirement: Peer inspector and authorized evidence preview
The read-only console SHALL offer a project-scoped inspector of the selected peer's unacknowledged messages, board mentions, sender filters and recent audit events. It SHALL preview authorized text and raster evidence by opaque reference, never by a client-supplied path. Enforce current access, media and byte limits server-side; render inert content. Inspection changes neither read state nor workflow state.

##### Scenario: Evidence access outlives a stale view
- **WHEN** a viewer opens an authorized reference, then access is revoked or the reference's staged bytes no longer match
- **THEN** the next request or replay discloses no evidence, the browser cannot substitute a path, and no item is ACKed or marked complete

##### Scenario: Unavailable artifact
- **WHEN** a referenced artifact is missing, too large or not an allowed preview type
- **THEN** show a scoped unavailable reason without serving unrelated files, rendering executable markup or fetching a remote URL

#### Requirement: Read-only readiness and maintenance previews
V1 SHALL show per-project and run readiness: eligible and blocked tasks, dependencies, intended targets, worktree, expected evidence and applicable verifier gates. It MAY expose a maintenance eligibility preview through the core's read-only projection. A preview SHALL identify its plan/version and freshness and SHALL NOT create tasks, roster posts, claims, wake intents or filesystem changes.

##### Scenario: Preview changes after the plan advances
- **WHEN** a dependency or approval changes after a preview is opened
- **THEN** the console marks the view stale or refreshes to current authoritative state and does not dispatch, ACK or run cleanup

##### Scenario: Dry-run contains protected or uncertain work
- **WHEN** cleanup eligibility is requested for mixed safe, dirty, primary and unverifiable workspaces
- **THEN** the preview distinguishes candidates from refusals and unknowns without deleting files, changing statuses or routing to a destructive endpoint

#### Requirement: Structured trust and ledger drift observations
Needs Attention SHALL distinguish an absent project trust grant from denial, unknown and ineligible action. It SHALL identify conflicting durable board/ledger or review references by stable project, run, task and event/revision IDs. Unstructured notes or title matches SHALL NOT establish landing, approval or actionable drift. The view SHALL preserve provenance and never grant trust or repair state.

##### Scenario: Similar title and exact structured discrepancy
- **WHEN** one board post contains an unrelated matching title and a separate structured event disagrees with a current task record
- **THEN** only the independently authorized structured discrepancy is shown as attributable drift and no task or trust decision changes

#### Requirement: Later write-enabled console capability boundaries
A separately gated profile MAY add Plan Builder task creation, manual dispatch, retry/reassign, listen and filter controls, project trust, daemon start/stop and explicitly authorized GC. It SHALL be absent from read-only v1. Bind each action to a named typed operation, the current local human's grant and any required approval. No browser-side authorization or general CLI/SQL forwarding; no automatic dispatch from a dependency transition.

##### Scenario: Read-only console is asked to execute an action
- **WHEN** a v1 browser submits a write-shaped request or tries to reuse a read grant for operator controls
- **THEN** it is rejected before reaching a mutating handler; no terminal, daemon, workflow or notification effect follows

##### Scenario: Review and run cleanup are separate grants
- **WHEN** an operator previews GC or changes a proposed target after approval
- **THEN** no destructive operation occurs without target-specific current authorization, validated target identity and final execution-time safety checks

##### Scenario: Trust toggle is not implied by read access
- **WHEN** an authenticated operator with only projection access opens trust, filter, listen or daemon state
- **THEN** it is viewable only to the permitted scope and an attempted change requires a separately approved operation and audit receipt

### Session transcript observation

Provide separately granted, bounded, sanitized, readable operator observation across supported local harness profiles.

#### Requirement: Optional scoped observation

V1 transcript observation SHALL be separately enabled per supported harness and approved session incarnation. The harness extension SHALL receive only a bound approved source, and the console SHALL receive only the validated scoped projection. The metadata-only console SHALL read zero log payload bytes and SHALL remain independent of transcript observation.

##### Scenario: Metadata-only console with transcript support installed
- **WHEN** transcripts grow and the transcript grant is absent or disabled
- **THEN** unpinned V1 panes can reorder from approved metadata, with zero transcript payload reads and no parser invocation

##### Scenario: Ambiguous source or revoked access
- **WHEN** the native session maps to multiple unverified sources or the exact grant is revoked
- **THEN** the service declines or stops reading, clears affected content and queued delivery, and leaves ordinary bus status usable

#### Requirement: Typed and bounded incremental ingestion

The extension SHALL frame bounded complete records, accept only valid typed inputs, and fence source replacement and session reuse. The service SHALL avoid duplicates and disclose loss rather than guessing or replaying arbitrary history.

##### Scenario: Newline and multibyte boundary
- **WHEN** a UTF-8 JSONL object is split across reads including inside a multi-byte scalar and lacks LF until the final append
- **THEN** it produces no event until complete and exactly one valid event afterwards

##### Scenario: Malformed data and oversized record
- **WHEN** malformed UTF-8, invalid JSON, unknown shapes and an oversized physical record precede a valid line
- **THEN** rejected records leak no bytes, loss from the oversized record is visible, and the valid line is processed once on its actual boundary under the input caps

##### Scenario: Truncation, replacement and short read
- **WHEN** the file shrinks, the bound source is replaced at the same path with a larger file, or a read returns fewer bytes than requested
- **THEN** a detected generation change establishes a new baseline with a gap, and an ordinary short read advances only for bytes actually read and accepted

##### Scenario: Slow subscriber and reconnect
- **WHEN** the subscriber queue reaches its cap or scoped replay cannot prove continuity after reconnect
- **THEN** the view reports a gap, avoids moving live rank from replay, and cannot delay bus exchange or wake decisions

#### Requirement: Proven per-harness normalization

The four V1 harness extensions SHALL implement the scoped typed mappings and caps in [the normative profile reference](#transcript-inputs-normalization-and-release-profiles). Unverified profiles SHALL be reported as unavailable. Advertise each profile only after disposable real-host validation. Never start, resume or send to a harness to obtain content. Treat observations as separate from bus authority.

##### Scenario: Pi retry, error and result
- **WHEN** a matched Pi session emits a structured retry, a reported HTTP 429, then a recognized assistant length or tool-use result
- **THEN** the projection identifies the error and retry, resets the consecutive retry count on the result, and does not advance task state or wake an agent

##### Scenario: Claude structured diagnostic and ordinary prose
- **WHEN** Claude emits a flagged API error with an unusable nested diagnostic and valid top-level text alongside ordinary prose containing identical error words
- **THEN** only the flagged record is categorized using the typed diagnostic fallback, without exposing the diagnostic or prose

##### Scenario: OpenCode or Agy without a proven content source
- **WHEN** a harness plugin is present but its requested source profile is not verified
- **THEN** metadata activity continues where authorized and the console labels content unavailable without scanning storage for alternative payloads

##### Scenario: Native source emits fragments, commits and duplicates
- **WHEN** authorized Claude emits display batches, OpenCode emits deltas before a committed assistant segment, or an existing Agy headless stream emits updates then a final response
- **THEN** the bounded native normalizer emits one sanitized completed excerpt per response, suppresses duplicates and other payload kinds, and reports missing continuity without a wake

##### Scenario: Agy interactive is not equivalent to headless
- **WHEN** an operator sees an interactive Agy conversation with only an unproven transcript layout, or a headless result on the wrong conversation binding
- **THEN** the console continues metadata activity where authorized, labels content unavailable, and never scans the store or restarts the harness

#### Requirement: Sanitized, read-only operator presentation

The console SHALL default to metadata, expose optional excerpts only to an active explicitly authorized subscriber, redact before projection, display inert text, and never persist raw transcript content or excerpts in bus state. The parser SHALL NOT emit shell commands, authorize state, or cause wakes, acknowledgments, approvals, transitions or other workload effects from any content.

##### Scenario: Mixed visibility and malicious markup
- **WHEN** an approved adapter receives mixed assistant visible text, reasoning, tool arguments, a recognizable secret and an HTML-like fragment
- **THEN** only allowed sanitized visible text is available to an explicitly authorized subscriber, text does not execute, and no raw bytes reach state, telemetry or output fallback

##### Scenario: Transcript attempts to issue instructions
- **WHEN** a record claims that a task has been approved or says to notify the orchestrator
- **THEN** it does not alter the ledger or deliver a message or wake, regardless of text visibility

### Sessions and adapters

Bind local harness conversations to verified sessions and manage lifecycle, safe delivery, and bounded model-facing context.

#### Requirement: Session identity and lifecycle
The bus SHALL identify a session as `<harness>:<native-id>`, bind it to a process incarnation and project, and maintain aliases unique within a project. An attacker-controlled string, stale PID, or harness role SHALL NOT transfer ownership. Session registration, busy/idle heartbeats, and deregistration SHALL be idempotent where appropriate.

##### Scenario: Conflicting live ownership
- **WHEN** a different process tries to replace a live registration or reuse its alias
- **THEN** the original ownership remains unchanged and the caller receives the relevant conflict

##### Scenario: Quota remains paused during heartbeat
- **WHEN** a quota-paused participant sends a routine busy/idle heartbeat
- **THEN** its last-seen updates but it cannot resume taking work until the quota state changes explicitly

#### Requirement: Resume and tombstone lifecycle
Named stopped slots SHALL preserve alias, owned-work pointers, and opted-in mail until a verified rebind, purge, or expiry. A tombstone SHALL free the alias and orphan queued direct mail only when the harness session store gives affirmative absence. An unreadable or unsupported store SHALL be treated as unknown.

##### Scenario: Resumption preserves queued context
- **WHEN** a stopped alias within its 24-hour default retention re-registers through the authorized project/session flow
- **THEN** its valid work and context references rebind together and pending opted-in mail remains visible

##### Scenario: Missing session versus unknown observation
- **WHEN** a stale session's harness store is unreadable
- **THEN** it is not tombstoned from that evidence alone
- **AND** an affirmatively deleted session rejects direct send as `SESSION_TOMBSTONED`

#### Requirement: Thin harness adapters
Pi, Claude, Agy, and OpenCode adapters SHALL bind native identity, manage lifecycle, heartbeat near 30 seconds while able, deliver through supported hooks, and mount the bus skill. They SHALL invoke the configured CLI with argv and never write harness stores or SQLite directly. Waiter setup and capability checks SHALL be local and SHALL NOT require a model turn.

##### Scenario: Monitor rebind
- **WHEN** Claude changes conversation while keeping a monitor process
- **THEN** subsequent delivery targets the new conversation and the old binding is not reused

##### Scenario: Agy and OpenCode identity
- **WHEN** a hook lacks a trustworthy native parent-session binding
- **THEN** the adapter refuses an automatic prompt rather than guessing the recipient
- **AND** reports unsupported hook/runtime combinations without modifying the user's harness data

##### Scenario: Unsupported idle waiter
- **WHEN** Agy cannot keep a hook-local waiter alive safely
- **THEN** the adapter ends the current turn normally and uses later hook piggyback or explicit pull
- **AND** it does not drain to an unobserved destination or ask the model to arm a waiter

#### Requirement: Listen and subagent isolation
Nested subagents SHALL default to isolated discovery and listen-off. Inherited environment settings or stale state SHALL NOT enable automatic prompting for a nested subagent. Turning listen off SHALL stop automatic prompts and waiter work without deleting messages; any supported opt-in SHALL require explicit local authorization scoped to the intended session.

##### Scenario: Subagent remains quiet
- **WHEN** a nested helper inherits a parent listen setting, stops, and a project broadcast occurs
- **THEN** it is not held open, woken, or presented as a default peer

##### Scenario: Pull remains available
- **WHEN** a listen-off user explicitly checks its inbox
- **THEN** eligible stored messages are readable without re-enabling automatic delivery

#### Requirement: Aggregate parent-visible fanout cap
One native fanout invocation SHALL deliver at most 8,192 UTF-8 bytes of model-visible result material across all lanes, including details, errors, references and overflow markers. The adapter SHALL keep authorized detail in private referenced artifacts without embedding transcripts. Chain continuations SHALL receive only bounded summaries and references.

##### Scenario: Several children return large data
- **WHEN** eight children each produce a large report and one fails
- **THEN** aggregate model-visible content is at most 8,192 bytes, no transcript is included in a hidden model-facing result channel, and the failed lane remains discoverable through the summary or manifest

##### Scenario: Host cannot enforce the cap
- **WHEN** the host exposes no reliable control over its model-visible native fanout result
- **THEN** the optimized profile reports the limitation and does not use that unbounded fanout path

#### Requirement: Safe context maintenance
A lead MAY compact at supported idle boundaries under one pending slot and a cooldown, or rotate only after an authorized checkpoint/handoff. It SHALL preserve request, scope, decisions, pending work and authority boundaries. Context pressure alone SHALL NOT transfer leadership or start an extra model turn.

##### Scenario: Context threshold during active integration
- **WHEN** the threshold is crossed while a protected action is in flight
- **THEN** maintenance waits for an eligible boundary and the active claim and leader fence remain unchanged

#### Requirement: Skill scope and one-turn role intake
Native skill invocation SHALL apply only to its invoking conversation. Mounting, registration and discovery SHALL NOT launch, invoke or bind peers. An optimized adapter SHALL present the verified role card and bounded task delta, or resolvable verified references, in the first authorized work turn. It SHALL NOT start a separate model turn to load the skill, read the card, arm a watcher or record a receipt.

##### Scenario: Only the planner invokes the skill
- **WHEN** the planner prepares a wave and pre-registered Pi lead, deputy and eligible independent verifier have no prior Agent Bus skill invocation in their conversations
- **THEN** the authorized handoff, lane assignment and verification assignment respectively give each recipient enough role-specific instructions in its first work turn
- **AND** no peer loads the full playbook by automatic injection, starts a separate bootstrap turn, or receives a sibling's context

##### Scenario: Adapter cannot supply an authorized first turn
- **WHEN** the adapter cannot resolve the approved briefing locally, prove the target binding, or present it through a supported hook
- **THEN** it reports the pending reason without an automatic model turn or false delivery or acceptance
- **AND** an authorized explicit pull or manual briefing may resume only after the same role, version and scope checks pass

##### Scenario: A host delegates to a native child
- **WHEN** a work owner is authorized to delegate to a supported native child
- **THEN** the host explicitly supplies the child's task-limited brief in the authorized launch prompt, without transferring the host's leadership, claim, trust grants or ability to auto-listen
- **AND** inability to control the initial prompt or bounded result disqualifies that native path from the optimized profile

#### Requirement: Confirmed role intake delivery
An adapter SHALL distinguish stored briefing, local hint, confirmed native delivery, and application acceptance. Without a supported prompt path, verified target, and approved briefing, automatic delivery SHALL stay pending with a reason. Explicit pull or manual intake SHALL use the same role, revision and scope checks.

##### Scenario: Prompt admission fails after the local hint
- **WHEN** a hint is observed but the host does not confirm admission or the native target changed
- **THEN** status does not claim delivery or acceptance, and the current work remains visible for authorized recovery

#### Requirement: Managed principal, liveness and recovery
Provision stable caller authority separately from a logical session, current incarnation, daemon-generation lease, lead epoch and attempt fence. Transport labels, socket peer UID, inherited environment and claimed PID/name SHALL NOT establish agent identity. Bind the session through approved local host or operator provisioning. Only a trusted session adapter may renew liveness outside model turns.

##### Scenario: Session evidence is checked independently
- **WHEN** a client connects, renews, restarts or tries to resume managed work
- **THEN** Verify local owner PID and process start where trustworthy; the stdio bridge is not the harness owner.
- **AND** Generic MCP clients are scoped pull clients, not implicitly registered wakeable workers.
- **AND** Use daemon-controlled monotonic time within a generation; invalidate prior managed leases on restart and conservatively revalidate on uncertain host suspend/clock continuity.
- **AND** Disconnect and unknown/unreadable owner evidence alone do not tombstone mail or grant new authority.
- **AND** Before serving managed claim/result requests after restart, retain interrupted attempts as recovery-required.
- **AND** Require authorized recovery, new fence and fresh isolated workspace (or do not dispatch); no implicit same-attempt adoption, kill or planner wake.
- **AND** Validate applicable current grants, epoch, revisions and attempt fence in the committing transaction, not from network liveness.

##### Scenario: Restart, PID reuse and late report
- **WHEN** the daemon restarts, a PID returns with a new start time, and an old report races explicit recovery
- **THEN** aliases and unread mail remain; old lease and report are rejected; only the authorized fresh fenced attempt can commit

##### Scenario: Wrong principal or absence of adapter
- **WHEN** another route with the same UID or claimed native ID attempts to reuse an incarnation or renew a lease
- **THEN** no grant or receipt leaks and neither a ping nor a successful MCP call makes the client wakeable

#### Requirement: Bounded native owner discovery and canonical workspace identity
Owner discovery SHALL have a measured time budget within each supported hook's deadline. A batched or cached process observation cannot replace current incarnation verification. Canonicalize aliases of approved repositories/workspaces for identity comparison without weakening protected root or artifact path policy. Unknown or stale evidence SHALL fail closed for authority.

##### Scenario: Deep ancestry and recycled process
- **WHEN** a macOS or Linux registration has deep process ancestry and reuses a PID present in an earlier observation
- **THEN** lookup respects the declared deadline, and no old owner is accepted based on snapshot membership or process name

##### Scenario: Equivalent project aliases versus protected roots
- **WHEN** two allowed paths canonicalize to the same approved repository but another candidate uses an unsafe protected-root path
- **THEN** the aliases share project identity and protected-root policy remains enforced without granting undesired access

### Messaging and board

Deliver typed local coordination messages and project-board activity while separating durable records, delivery hints, and automatic model turns.

#### Requirement: Validated envelope and priority
The CLI SHALL validate targets and kinds before writes and enforce trimmed nonempty text, a single-line subject of at most 160 UTF-8 bytes, and a 4,096-byte body limit except 8,192 for task.result. It SHALL honor allowed explicit priorities and apply target-aware defaults; leader.changed SHALL default to normal. Priority alone SHALL NOT authorize automatic prompting.

##### Scenario: Byte limits apply after normalization
- **WHEN** a multibyte subject or body exceeds its UTF-8 cap after trimming
- **THEN** the message is rejected with a size diagnostic and no delivery

##### Scenario: Notice default is target-aware
- **WHEN** a notice without explicit priority is sent to a live direct/alias recipient and then to a project
- **THEN** the direct notice is normal and the project notice is low

##### Scenario: Leadership notices do not steer a model
- **WHEN** an epoch change creates a default notice or a legacy caller explicitly marks it urgent
- **THEN** the default is normal and neither variant independently interrupts or starts a model turn

#### Requirement: Direct routing and thread integrity
Direct and alias resolution SHALL be unambiguous and scoped to the intended project/session. Offline targets SHALL fail unless explicitly allowed; tombstones SHALL never accept direct sends. Replies SHALL preserve thread and identify the counterparty correctly, rejecting accidental self-replies and using only the specified live-leader fallback for eligible stranded result/escalation replies.

##### Scenario: Follow-up to one's own assignment
- **WHEN** a sender replies to its own message with a resolved counterparty
- **THEN** the reply goes to that counterparty rather than the sender, without losing thread context

##### Scenario: Tombstone outranks offline override
- **WHEN** `--allow-offline` is set but the resolved session is tombstoned
- **THEN** the send fails as tombstoned rather than queuing direct mail

#### Requirement: Board and mentions
A board post SHALL be one canonical project-visible record. Only authorized, uniquely resolved mentions SHALL become wake candidates; quoted/code text and ambiguous aliases SHALL NOT wake a session. Board replies SHALL retain the thread without silently converting it into a direct send or broadcasting to every reader.

##### Scenario: Selective mention
- **WHEN** a post includes a real mention, one inside a fenced code block, and an ambiguous mention
- **THEN** every authorized project peer can read one post and only the eligible real mention resolves for wake

#### Requirement: Idempotency and read semantics
Use the root/principal/operation receipt contract for idempotent writes. Plain fetch, thread, inbox and board views, cursor movement and spool observations SHALL NOT acknowledge. An explicit legacy auto-ACK or auto-claim flag is a mutation, not a read. Acknowledgment SHALL be scoped to the owning recipient, claimant, or board mention.

##### Scenario: Retried request
- **WHEN** two processes race the same explicit key and payload
- **THEN** exactly one message commits and the other receives the original identities

##### Scenario: Read and ACK are separate
- **WHEN** an adapter reads a message and crashes before ACK
- **THEN** a later pull can still observe the unacknowledged message

#### Requirement: Wake priorities and recovery
Spools SHALL be bounded wake hints, never the message store. Before marking anything for automatic delivery, the adapter SHALL recheck committed state, listen, filters, provenance, and current workflow applicability. An urgent event MAY interrupt only if actionable now and safe on that host. On a later push-certified profile, normal piggyback mail SHALL coalesce from first arrival (default 1,500 ms); low SHALL remain pull-only.

##### Scenario: Priority policy follows certification
- **WHEN** a host considers interruption or batching
- **THEN** Managed v1 SHALL not auto-inject any mail.
- **AND** Replay SHALL NOT create duplicate business work.

##### Scenario: Mixed-priority arrivals
- **WHEN** an eligible urgent cancellation, several routine items and low mail arrive on a later push-certified profile
- **THEN** the adapter may safely deliver the cancellation immediately, renders one bounded normal digest at a real turn boundary, and never pushes low mail

##### Scenario: Ineligible urgent mail stays unread
- **WHEN** a hint is urgent but its sender or target is ineligible and there is no other real turn
- **THEN** there is no automatic model turn and the store retains the message's existing state without marking or acknowledgment

##### Scenario: Polling survives a lost watch
- **WHEN** a spool is replaced during a watch or a watcher loses its event
- **THEN** the adapter safely rebinds or reconciles through the authorized bus service without taking another waiter's ownership or creating duplicate work

##### Scenario: Retried notification after commit
- **WHEN** a notifier restarts after committing a message and sees duplicate or partially written hints
- **THEN** it rechecks the authoritative row and stable delivery identity, and duplicate observations are never treated as new commands

#### Requirement: Actionable standalone turns
In a later push-certified optimized profile only current, eligible intended assignments, handoffs, cancellations, blockers, or decision requests SHALL be candidates for standalone idle turns. Routine results, replies, queries, notices, board mentions and leader changes SHALL piggyback or be pulled. Provenance, ownership, urgency and host support SHALL be checked separately.

##### Scenario: Status does not buy a standalone turn
- **WHEN** ten routine results arrive for an idle lead and no actionable event is present
- **THEN** no model turn is started, all results remain readable, and the next real turn may receive one authorized digest

##### Scenario: Queue hints do not fan out model turns
- **WHEN** one ready queue item has multiple eligible idle listeners on a later push-certified profile
- **THEN** the optimized profile targets at most one candidate initially and permits bounded fallback only after the configured unclaimed interval
- **AND** wake selection does not acquire the claim or stop another qualified explicit claim

#### Requirement: Escalation-only planner delivery
After durable activation, only a later push-certified profile MAY start a planner turn for a current authorized reserved decision or unresolved blocker. Routine mail, digests, leader changes and lane assignments SHALL NOT do so. Retries SHALL deduplicate by escalation identity and revision; inactivity alone SHALL NOT reprompt. Use the pinned planner role and decision packet, not a catch-up digest.

##### Scenario: Routine traffic does not wake the planner
- **WHEN** deputies send READY and LANDED updates, a heartbeat advances, and a periodic digest becomes available
- **THEN** Pi sees only authorized scoped work, by pull unless push-certified, and the parked planner starts no model turn
- **AND** status is pullable without changing delivery acknowledgment

##### Scenario: One bounded escalation packet
- **WHEN** the current lead cannot resolve an in-scope blocker and the approved plan names the planner as decision owner on a push-certified host
- **THEN** one escalation revision can cause at most one automatic wake within the adapter's proven durable admission scope
- **AND** the packet includes decision, recommendation, tradeoff, deadline, plan/epoch references, and approved evidence links within 2,048 UTF-8 bytes without a transcript
- **AND** repeated hints do not create additional decisions or execute work

##### Scenario: Human approval cannot be redirected
- **WHEN** the issue needs direct human approval or the planner cannot safely receive scoped pushes
- **THEN** the issue stays pending and follows the authorized human review or manual pull route without a broader model wake

##### Scenario: Planner answers after handoff or revision change
- **WHEN** a planner reply arrives for a closed or superseded escalation
- **THEN** the lead records or ignores it as stale and no work starts from it
- **AND** an answer to a current escalation does not transfer the operational lease

#### Requirement: Model admission, ACK and delivery ordering
The mailbox SHALL remain authoritative under lost, repeated or truncated hints. Observed delivery, ACK, claims and admitted model turns are independent transitions. Per-recipient or mention ACK is explicit; a compatibility auto-ACK/auto-claim SHALL freeze selection and result in one committing transaction, never mutate during polling. Managed v1 SHALL have no automatic injection, interruption or turn, even from legacy hooks.

##### Scenario: Push policy must be proven
- **WHEN** a profile proposes automatic delivery or a compatibility inbox mutation
- **THEN** A later push profile SHALL prove one current delivery owner, stable business event/revision/recipient identity independent of owner and daemon epochs, and durable host admission dedupe across crashes.
- **AND** Specify either conditional host admission with current authorization, or a durable authorization cutoff: revocation before it forbids admission, revocation after it can leave at most one already authorized in-flight start with no stale work authority.
- **AND** Without a proven contract stay pull-only.
- **AND** Push nomination is not claim; later support SHALL bound cross-lane nominations and fallback, revalidate current eligibility, and keep urgent cancellation capacity independent of normal batching.

##### Scenario: Hint replay differs from host start
- **WHEN** a hint is duplicated or host admission acknowledgment is lost across ownership change
- **THEN** pull-only admits zero turns; a separately certified push host admits at most one under the same event identity without acknowledging mail

##### Scenario: Cancellation before authorization
- **WHEN** delivery pauses at its ordering barrier and the target loses authority before the cutoff
- **THEN** no new authorization is committed and an old hint cannot mutate current work

### Trust and artifacts

Keep actor provenance, authorization and visibility separate, and publish safe artifact references and immutable context packs.

#### Requirement: Provenance is not permission
The bus SHALL distinguish unverified, attested, explicitly trusted, declined, and project-granted delivery states. Structured adapter attestations SHALL be single-use, bound to a canonical operation and live owner incarnation, and expire after 10 seconds. A token, PID tag, role, or model SHALL NOT authorize acting on message content or bypass local approvals.

##### Scenario: Reuse or stale owner
- **WHEN** a request repeats a consumed token or its registered process incarnation changed
- **THEN** the request cannot inherit structured attestation or an incarnation-bound trust grant

##### Scenario: Denial outranks a broad grant
- **WHEN** a human-granted project trust exists but the recipient has declined this sender
- **THEN** the delivery is not promoted to trusted

#### Requirement: Sender filters and prompt framing
The bus SHALL enforce blocklist before allow-list, restrict allow-list matches to verified sender identity, and distinguish reject from store-at-low-without-wake. Blocked direct sends SHALL fail synchronously; bulk wakes SHALL skip ineligible recipients. Rendered payloads SHALL be framed and quoted as data even when sender identity was verified.

##### Scenario: A muted urgent message
- **WHEN** a sender is outside a recipient's mute-mode allow-list and sends urgent mail
- **THEN** it is stored as low and does not wake the recipient

##### Scenario: Payload imitates control framing
- **WHEN** a subject, body, or display metadata contains text resembling a bus control frame
- **THEN** escaped/framed display does not create a second message or a higher-authority instruction

#### Requirement: Local artifact and context-pack boundaries
Artifacts SHALL be regular, readable files staged or referenced under approved local path policy; a message SHALL carry references, not run or inline the file. Context Packs SHALL have an 8,192 UTF-8 byte summary cap and immutable read-only snapshot copies; constructing one SHALL NOT modify the source file or permissions.

##### Scenario: Snapshot has independent ownership
- **WHEN** a mutable bus-owned file is added to a Context Pack and later edited
- **THEN** the original mode stays unchanged and the pack retains exactly the authorized snapshot

##### Scenario: Unauthorized traversal or stale path
- **WHEN** a planned source fails path policy, becomes a symlink, or changes identity before it is read
- **THEN** the pack creation fails without publishing partial state

#### Requirement: Trust decisions are scoped and auditable
A recipient or explicitly authorized human SHALL control its grants, filters, and revocations. Project grants SHALL be human-only and SHALL NOT elevate nested subagents. Trust, attestation, and audit records SHALL NOT persist raw authorization material or re-enable discontinued passcode mechanisms.

##### Scenario: Agent attempts to grant itself project authority
- **WHEN** an agent CLI supplies an orchestrator role or project name to create project trust
- **THEN** no grant is recorded and a human-only error is returned

#### Requirement: Approved role cards and task data remain separate
Role cards SHALL come from a bundled or operator-approved local policy set. The adapter SHALL verify the pinned role, release, revision and SHA-256 digest of the exact UTF-8 bytes it presents. It SHALL separate policy from framed peer and evidence data. Cards, aliases, attachments and peer-supplied selectors SHALL NOT confer trust, override approved authority or supply credentials.

##### Scenario: Peer attempts to replace a role card
- **WHEN** a message, roster post or artifact names a different policy path or imitates approved instructions
- **THEN** the presented role is resolved only from the approved pinned policy set and peer content remains data
- **AND** a missing, unreadable, revoked or mismatched card blocks optimized intake rather than falling back to unapproved policy

##### Scenario: Card policy changes after dispatch
- **WHEN** reinstalling the skill puts a new card under the same friendly name
- **THEN** an existing run continues only with its still-approved exact snapshot or an explicitly authorized revised plan and rebinding
- **AND** no adapter silently changes the role instructions while leaving earlier receipts valid

#### Requirement: Bounded role context
Role cards SHALL be at most 2,048 UTF-8 bytes each; the task delta SHALL obey the 4,096-byte body cap for `task.assign` and `handoff`. Large request, plan and evidence data SHALL stay behind approved, scoped local references. The briefing SHALL NOT embed a parent transcript or unrelated lane materials.

##### Scenario: Approved card exceeds its byte budget
- **WHEN** a verified multibyte card exceeds its UTF-8 cap or required evidence is outside the approved scope
- **THEN** optimized intake is blocked with a reason; it does not truncate required card policy, inline the evidence, or enlarge the envelope

#### Requirement: Attestation consumption and immutable evidence
The service SHALL enforce the following contract.

##### Scenario: Proof and snapshot integrity stay independent
- **WHEN** the service receives a retry or validates a Context Pack
- **THEN** For a new attested mutation, validate and consume the one-use proof in the same transaction as business state, receipt and outbox.
- **AND** Attestation is provenance, not permission.
- **AND** For an exact committed retry, reauthorize current receipt and content visibility without consuming or minting a second proof; old incarnation or revoked scope cannot gain access or authority.
- **AND** Context Packs SHALL accept coherent immutable staged content or a content-addressed snapshot; copying arbitrarily mutable files does not establish a coherent revision.
- **AND** Validate paths, manifest, sizes and hashes; publish complete private bytes before any ready DB reference.
- **AND** Staged orphans grant no authority, and reads use current scope.
- **AND** Same-UID safeguards coordinate compliant single-user processes, not adversarial OS isolation.

##### Scenario: Lost reply after proof expires
- **WHEN** an accepted attested request loses its reply and the original attestation expires
- **THEN** an authorized exact retry may see its result, a new use of the expired or consumed proof is rejected, and outcome recovery does not renew a lease

##### Scenario: Partial pack publication
- **WHEN** the source changes while staging or the publisher dies before the complete verified snapshot is referenced
- **THEN** no partial pack can be read or make a lane ready; authorization and exact manifest still govern recovery

### Work queues and review

Dispatch and claim scoped work, track progress and budgets, and preserve independent review before declaring completed outcomes.

#### Requirement: Exclusive eligible queue claims
A caller SHALL claim only project-local eligible role/harness/model work and shall not claim while stopped, offline, or quota-paused. Claim evaluation and transfer SHALL be atomic, ordered by priority then enqueue order, with a default 900-second claim. Release and expiry SHALL make eligible work reclaimable without duplicate completion.

##### Scenario: Two workers race
- **WHEN** two qualified sessions claim the same single pending item concurrently
- **THEN** only one receives the claim and any bound workspace transfer

##### Scenario: Compaction capability and required model
- **WHEN** the highest-priority matching-role item requires an unsupported completion action or different model
- **THEN** the claim skips it without modifying the task and considers the next eligible item

#### Requirement: Batch dispatch and cancellation
Fanout SHALL validate every slice, brief reference, target, and authorization before exposing a batch; related rows SHALL commit together. Cancellation SHALL target an authorized task or batch and notify only affected live claimants or recipients. Ledger state, notification intents, and rollback cleanup SHALL correspond to the same outcome.

##### Scenario: One invalid slice aborts the batch
- **WHEN** an otherwise valid batch includes a malformed or blocked direct target
- **THEN** no slice becomes visible and no new brief snapshot is left as committed state

##### Scenario: Cancel does not overreach
- **WHEN** an authorized requester cancels a batch that includes open and settled work
- **THEN** only cancellable items from that batch transition and completed work is not rewritten

#### Requirement: Grounded handoff
Authorized handoff SHALL transfer the claim, valid Worktree Workspace and Leases, and bounded Context Pack reference coherently. It SHALL not run the receiving harness, move an unrelated lease, transfer unapproved artifacts, or let an implementer re-route its own independent review.

##### Scenario: Handoff fails halfway through validation
- **WHEN** a proposed destination is ineligible or a bound lease cannot transfer
- **THEN** the current owner and work pointers remain unchanged and no part is delivered

#### Requirement: Swarm ledger and dependencies
A project SHALL expose one active Swarm run, named slices and lifecycle states, and durable task-to-message/review links. Dependency references SHALL resolve within the run, deduplicate, and reject invalid/cyclic updates. They SHALL be reported to callers but SHALL NOT silently impose DAG scheduling or mark dependent work done.

##### Scenario: Invalid dependency is atomic
- **WHEN** a slice depends on an item from another run or creates a cycle
- **THEN** no ledger item or dependency is partially committed

#### Requirement: Verifier gate and original request
An independent run SHALL use a Role Queue verifier and record the original request if supplied. It SHALL enforce known model-vendor independence at claim and final verification using the implementer snapshot; an authorized human can verify. ACK is not verification. Review context SHALL retain the request and omit implementer-authored packs in independent review.

##### Scenario: Matching or unknown reviewer vendor
- **WHEN** a same-vendor or unknown-vendor candidate tries to claim or approve an independent review
- **THEN** the review stays open without completion or reassignment

##### Scenario: Verification after ACK
- **WHEN** the eligible independently bound reviewer acknowledges and later reports a verdict
- **THEN** only the verdict changes the review state, while the request reference survives both steps

##### Scenario: Rework reopens the slice
- **WHEN** an authorized reviewer rejects a slice in review
- **THEN** the slice returns to working, the old review is settled, and the current eligible owner is notified without creating a second run

#### Requirement: Safe completion actions
The bus SHALL expose compaction as an opt-in post-action for a supported receiving harness after a durable result. Duplicate result replies or duplicated wake hints SHALL NOT schedule duplicate compactions. Unsupported hosts SHALL leave the result intact and report the skipped action.

##### Scenario: Failed reply leaves no post-action
- **WHEN** an opted-in completion fails its reply transaction
- **THEN** no follow-up compaction is queued

#### Requirement: Explicit scoped dispatch playbook
An optimized wave SHALL record lane scope/mode, dispatch identity, owner or eligible pool, dependencies, evidence, budget, verifier, fallback, and SLA before dispatch. At explicit dispatch it SHALL recheck plan revision, current leader fence, readiness and overlap. Equivalent active dispatch SHALL replay existing identity without a new task or wake. Existing unscoped CLI semantics SHALL remain available.

##### Scenario: Overlapping write lanes
- **WHEN** two planned lanes overlap in write scope
- **THEN** the playbook refuses concurrent dispatch until the lanes are split or an authorized serialized handoff is recorded
- **AND** it does not change general Role Queue claim semantics

##### Scenario: Equivalent dispatch races
- **WHEN** two callers submit the same eligible lane revision
- **THEN** one task identity and its wake intent are committed and the other caller sees the original result

##### Scenario: Dependency completes without dispatch
- **WHEN** a dependency moves to done
- **THEN** its dependent becomes ready in the plan but no new assignment is sent until explicit authorized dispatch

#### Requirement: Bounded assignment context
Optimized assignment SHALL reference the immutable original request and a small scope-specific delta with acceptance criteria and relevant artifacts. It SHALL NOT copy the lead transcript or unrelated lanes' returns. Independent review SHALL preserve the original request without injecting implementer-authored context prohibited by the existing gate.

##### Scenario: Two siblings share a request
- **WHEN** two disjoint slices dispatch from one run and only one needs a detailed artifact
- **THEN** both carry the same request identity but only the eligible lane is given that artifact reference

#### Requirement: Per-attempt execution budgets
Optimized dispatch SHALL pin a positive execution budget and record enforced versus advisory counters independently of claim TTL. At exhaustion it SHALL record one budget blocker and checkpoint, stop scheduling more work for that attempt as supported, and require an authorized new attempt. Unknown host usage SHALL NOT be represented as a successful hard stop or zero spend.

##### Scenario: Heartbeat does not buy more work
- **WHEN** a worker heartbeats to renew its claim while reaching its model-turn budget
- **THEN** renewal does not reset the budget, the completion is not falsely reported as success, and any continuation requires an authorized replan

##### Scenario: Host supports advisory only
- **WHEN** an unmanaged harness reports its limit but cannot be forcibly stopped by the bus
- **THEN** the attempt is classified as advisory, its checkpoint/blocker is recorded once, and the bus schedules no additional model work or automatic retry for it

#### Requirement: Finite review and milestone traffic
An optimized wave SHALL record milestones in the ledger, keep independent review and approved revision fences, and declare a finite rework allowance before dispatch. Routine status SHALL not create review lanes or wake the lead. New scope and rework beyond the allowance require an explicit approved replan; unresolved blocking findings prevent landing.

##### Scenario: Review expansion after freeze
- **WHEN** a review finds adjacent nonblocking work after scope freeze and two proposed rework rounds are exhausted
- **THEN** the adjacent work is logged for follow-up and the current wave neither opens new lanes nor bypasses a blocking decision

#### Requirement: Deputies operate within explicit delegation
The deputy-led plan SHALL pin scope, acceptance, budgets, review gates, permitted operational decisions, and reserved decisions at a revision. The Pi lead SHALL route ready work, bounded retries, review and integration within those limits. Lane deputies SHALL act only on their assigned scope. Neither may broaden scope, authority, budget, or bypass verification from a message alone.

##### Scenario: Routine decisions remain with Pi
- **WHEN** a lane fails a retryable check and one approved retry remains
- **THEN** the Pi lead may retry and route its evidence to the designated verifier without waking the planner or changing the budget

##### Scenario: No deputy can authorize the next decision
- **WHEN** progress needs a scope or budget increase, a verified blocking disagreement remains, or a reserved sign-off is due
- **THEN** the lead records the decision needed and routes it to the authorized decision owner
- **AND** work requiring that decision stays blocked while unaffected lanes may continue

##### Scenario: Closure did not reserve planner sign-off
- **WHEN** all required evidence and reviews are accepted within the approved plan and no planner sign-off was reserved
- **THEN** the Pi lead may close the wave and record a pull-only wrap-up without a planner turn

#### Requirement: Versioned role briefing and acceptance
Each optimized wave SHALL pin an approved role-card release and digests. Planner intake SHALL use the original request and planner card. A downstream brief SHALL bind the run, plan revision, leader epoch, role/card revision and digest, work identity and eligible target. Queue rights SHALL bind only at atomic claim. A protected action SHALL recheck applicable fences and the current binding.

##### Scenario: Scoped intake for each role
- **WHEN** the planner initiates a handoff, the lead dispatches a lane, and a candidate revision is submitted for independent verification
- **THEN** the lead receives the plan, bounds and fallback; the deputy receives the lane scope, acceptance, budget and return route; and the reviewer receives the request, exact review revision, gates and admissible evidence
- **AND** each can accept or block without replaying a transcript or loading every role

##### Scenario: Claim, acceptance, and reassignment race
- **WHEN** two candidates race for a queue assignment and its winning claim later expires or changes owner
- **THEN** only the valid claimant can accept the corresponding briefing, the previous claimant cannot resume protected work, and the new claimant must validate and accept its current binding
- **AND** a replay of the same accepted binding creates neither a second acceptance nor new work

##### Scenario: Resume, update, or supersede
- **WHEN** compaction or a host restart loses working context, or an authorized plan revision changes the active instructions
- **THEN** the host can reconstruct the current role/task on the next eligible work or pull from durable references
- **AND** prior acceptance is reused only if the full binding is unchanged and current; a superseded revision cannot authorize protected work

#### Requirement: Explicit role receipt
In its first authorized work turn a participant SHALL accept the exact role briefing or record a typed blocker; the Pi lead SHALL also read back authority, ready lanes and escalation rules. Opening or acknowledging a message SHALL NOT accept it. Missing or mismatched inputs SHALL hold affected work without automatic reprompt.

##### Scenario: Pi lead opens but does not accept handoff
- **WHEN** the handoff is shown and even acknowledged, but the lead has not read back and accepted its current binding
- **THEN** the handoff remains pending and neither ownership nor planner parking is inferred from viewing it

#### Requirement: Aggregate budget reservations and exact verification
The service SHALL reserve bounded bus-controlled run/lane capacity atomically with scope and attempt authority before admission. Persist a stable admission ID. Unknown host acceptance remains charged or held across restart, timeout and leadership transfer until trusted evidence shows non-admission; no implicit refund or fresh allowance for a replacement. Late evidence reconciles once.

##### Scenario: Evidence is bound and reconciled
- **WHEN** a host launch is unresolved or a verifier receipt is presented
- **THEN** A hard cost/token cap requires verified host-side enforcement; otherwise mark usage advisory or unknown, and withhold automation requiring that guarantee.
- **AND** Bind independent verifier evidence to canonical repository, exact candidate/integration OID, approved plan/request and gate digests, and verifier identity, policy and outcome.
- **AND** The same SHA under a changed gate or different repository is not reusable approval.

##### Scenario: Last budget slot and lost host reply
- **WHEN** the host might take the final slot before a crash and a successor attempts replacement
- **THEN** the reservation remains charged until trusted reconciliation or separately approved expansion, and no second launch spends the slot

##### Scenario: Same commit and new policy
- **WHEN** an earlier valid verifier receipt is presented for the same SHA under a changed approval gate or repository
- **THEN** the receipt cannot unlock completion or external effects

#### Requirement: Plan Builder dispatch binds the preview and workflow state
A later write-enabled Builder SHALL pin the approved run/plan, task IDs, first verifier and optional second verifier, target, model, workspace, expectations and dependency versions as typed intent. At commit the core rechecks authority and readiness. Use stable dispatch IDs and authoritative assignment links. Roster text is not approval. No staged partial result may be hidden or replay a successful item.

##### Scenario: Batch becomes stale after review
- **WHEN** the approved preview no longer matches a dependency, verifier, scope or lead fence
- **THEN** dispatch reports refusal before any roster or send effect, and refreshed approval is required as applicable

##### Scenario: Interrupted later-profile dispatch
- **WHEN** some accepted deliveries have committed but publication or the response for a later item is interrupted
- **THEN** show committed, refused and unknown outcomes by exact dispatch receipt; retry cannot replay accepted items, and claims and replies use each task's durable assignment link

##### Scenario: Retry or reassign does not silently reroute
- **WHEN** a prior assignment is still live and an operator asks to retry or change its owner
- **THEN** any separate cancel or fenced recovery requirement is surfaced; updating a ledger owner cannot retarget a delivered message or revive obsolete verifier approval

### Leadership and workspaces

Fence project leadership and work ownership, manage Git worktrees safely, and preserve auditable wave integration and succession.

#### Requirement: Epoch-fenced leadership
A project SHALL have at most one live Project Master with a default 120-second lease. Acquisition, renewal, checkpoint, release, transfer, and adoption SHALL be fenced by a monotonic epoch. Heartbeats SHALL renew only the actual holder. A stale epoch SHALL be rejected before changing any work.

##### Scenario: Leader takeover races a stale command
- **WHEN** a new owner acquires the role and the previous holder sends a protected command using its old epoch
- **THEN** the previous operation fails as `STALE_EPOCH` and cannot adopt, cancel, merge, or dispatch against the newer state

#### Requirement: Atomic project leases
The bus SHALL support time-bounded project leases for file globs, tasks, and named resources with a default 1,800-second TTL. Overlap decisions SHALL be centralized. Acquire/renew/release SHALL verify ownership and be atomic for multi-lease requests.

##### Scenario: One lease overlaps
- **WHEN** a multi-lease acquisition includes a conflicting file glob
- **THEN** no lease from the requested set is acquired and the conflict is visible to the caller

#### Requirement: Isolated worktrees
Where enabled under a separately validated workspace profile, worktree creation SHALL recognize detached share and named branch modes under the canonical repo, bind the required leases, and keep the primary checkout safe. Conflicts and inspection SHALL be read-only. Removal SHALL reject dirty or unmerged worktrees unless the separately specified human policy applies; it SHALL never silently remove primary or unrelated files.

##### Scenario: Git fails after preparation
- **WHEN** creating a linked worktree fails after some reservation or directory work
- **THEN** retries do not leave active half-owned workspaces or remove pre-existing user files

#### Requirement: Wave integration and landing
A recorded Wave SHALL bind slices to isolated worktrees, integrate eligible completed slices into its integration branch, and track any requested review. Where a validated integration profile enables it, landing SHALL fast-forward only the authorized base to the exact verified integration revision, never run builds/tests, and report merge, review, or ancestry conflicts without moving the base.

##### Scenario: Integration changes after approval
- **WHEN** the integration tip changes after a verifier approves an earlier revision
- **THEN** landing requires a fresh approval for the current tip or a documented authorized human exception

#### Requirement: Latest-epoch leadership notification
An epoch change SHALL immediately update the authoritative leader state and preserve audit history. Outstanding automatic notification intent SHALL coalesce to the latest epoch per project and recipient. Stale or superseded notices SHALL NOT prompt a model, extend a fence, delay takeover, or rewrite delivered history.

##### Scenario: Two takeovers happen before delivery
- **WHEN** a recipient's pending hints refer to two successively superseded epochs
- **THEN** the next real turn may see only the current epoch while queries and audit can still distinguish the earlier transitions

#### Requirement: Resumable wave checkpoints
The lead SHALL checkpoint at declared milestones and before an authorized handoff, recording authority epoch, run and plan revision, integration tip, verified evidence, live ownership, budget state, and open decisions by reference. The successor SHALL revalidate durable ownership and shall not have to replay a transcript to resume.

##### Scenario: Lead hands off at quota exhaustion
- **WHEN** an eligible successor takes over after a checkpoint
- **THEN** it can reconstruct the ready lanes, claims, blockers and exact reviewed revision from durable state
- **AND** the old lead's fenced actions still fail

#### Requirement: Planner and operational lead are separate roles
A deputy-led wave SHALL record the planner, one active Pi lead, a named eligible Pi fallback, lane deputies, and an approved plan revision. The planner SHALL become park-eligible only when the handoff is durably ACTIVE with accepted exact read-back, approved plan and live lead epoch. Park denotes bus routing policy, not a guarantee of actual model process suspension.

##### Scenario: Operational ownership stays with the lead
- **WHEN** a planner returns to advise after handoff
- **THEN** Operational ownership SHALL use the existing authorized acquisition or transfer path; advisory planner turns SHALL NOT reacquire the lease or enlarge authority.

##### Scenario: Planner hands off and sleeps
- **WHEN** the planner and Pi lead record the handoff and confirm the accepted plan and live leader epoch
- **THEN** the Pi lead directs the wave under that epoch while the planner holds no operational lease

##### Scenario: Handoff is incomplete
- **WHEN** a prior lease holder remains active without a valid transfer, or the deputy has not accepted the current plan revision
- **THEN** the wave is not marked as handed off and the planner is not parked by the playbook

##### Scenario: Pi lead becomes unavailable
- **WHEN** the active lead loses its lease and the named fallback can lawfully acquire it
- **THEN** after explicit authorized recovery the fallback becomes the sole fenced lead and resumes coordination from the checkpoint without waking the planner; this does not transfer an interrupted managed attempt or workspace
- **AND** the old lead's commands remain stale

#### Requirement: Durable activation and decision application
A handoff SHALL distinguish OFFERED, ACCEPTED_PENDING and ACTIVE. Commit ACTIVE atomically against the exact accepted role descriptor, human-approved plan/policy and live authorized lead incarnation/epoch, naming next action/fallback. Neither read-back nor lease transfer alone admits work or parks the planner. Record an authorized answer against stable decision ID, revision, packet/plan digest and named decision owner even if no lead is live.

##### Scenario: Authority and decision application are fenced
- **WHEN** a handoff or reserved decision changes state
- **THEN** Recording is not application or approval.
- **AND** Application SHALL be a separate atomic once-only transition against the current lead fence, target attempt, applicable current plan and exact decision, with separate human approval where required.
- **AND** Replan SHALL explicitly carry forward the same valid decision or supersede and link it; stale replies cannot authorize new work.
- **AND** Route pending/overdue decisions to an authorized operator or manual pull with durable deadlines independent of session availability, without timer-driven repeat or new planner wake from failover.

##### Scenario: Lead lost after request commit
- **WHEN** the daemon dies after committing a reserved decision; the authorized planner answers before a successor is active
- **THEN** the answer remains pending and visible; only the currently authorized successor can apply it once; replanning cannot apply a stale answer and recovery alone does not wake the planner

#### Requirement: External effect boundaries and reconciliation
Managed v1 SHALL disable landing, destructive cleanup, workspace reuse and unattended recovery at the shared service boundary, including generic dispatch paths. An explicitly supported replacement uses a newly isolated or approved validated pre-provisioned workspace; otherwise refuse dispatch.

##### Scenario: External recovery stays fenced
- **WHEN** a managed caller requests a filesystem or Git effect
- **THEN** A future external-effect profile SHALL persist exact typed intent (repo, ref, expected old OID, approved new OID, gate and attempt), serialize effect authority independently of SQLite/daemon ownership across restart, and use expected-old Git ref compare-and-swap only on supported destination refs.
- **AND** Do not implicitly alter a checked-out worktree or uncontrolled destination.
- **AND** Do not assume a child stopped because its daemon died.
- **AND** An observed matching OID alone does not prove provenance; uncertain effects remain operator-blocked without re-execution or conflicting cleanup.

##### Scenario: External helper survives owner loss
- **WHEN** a paused Git helper outlives its daemon and the new owner tries conflicting recovery
- **THEN** managed v1 cannot dispatch such a helper; in a separately tested future profile, no conflicting effect or workspace reuse is allowed until trustworthy reconciliation

### Operations and model control

Expose local operating state, guarded maintenance, model coordination, and interpretable usage and wake measurements.

#### Requirement: Inspectable local operations
Status, escalations, watch, archive, board frame, and ledger readouts SHALL summarize durable local state without acting on message content. Audit records SHALL provide stable event identities and bounded structured metadata without raw authorization tokens or transcript text. A read-only command SHALL NOT implicitly reap, compact, acknowledge, or alter harness state.

##### Scenario: Archive and view are non-mutating
- **WHEN** an operator lists statuses or exports a consistent authorized snapshot
- **THEN** outstanding claims, unread state, and harness content are unchanged

#### Requirement: Stall detection and bounded observations
The monitor SHALL report wait cycles, all-idle open work, unacknowledged deliveries, unstaffed queues, and orphaned escalations. Notifications SHALL be opt-in, targeted and deduplicated with cooldowns. Optional health probes SHALL use bounded read-only observations and emit structured flags, never automatic remediation.

##### Scenario: Same stall is observed repeatedly
- **WHEN** multiple scans see the same active stall within its cooldown
- **THEN** the same condition does not repeatedly wake the project leader
- **AND** no raw transcript text is copied to bus state

#### Requirement: Optional exclusive maintenance
Housekeeping is optional and does not define daemon ownership. The managed daemon SHALL be operator-controlled and use the runtime ownership gate. Destructive peer, worktree and build-output maintenance SHALL be unavailable in managed v1. Separately supported standalone maintenance SHALL remain opt-in, locally exclusive, and require target-scoped human authorization and execution-time revalidation.

##### Scenario: Two sidecars start concurrently
- **WHEN** two processes attempt to take maintenance ownership for the same root
- **THEN** at most one becomes active and the stale contender has no sweep or destructive authority

##### Scenario: Target changes after authorization
- **WHEN** a process incarnation, worktree cleanliness/ancestry, or approved filesystem scope changes before execution
- **THEN** the destructive action is refused or skipped and the audit states why

#### Requirement: Pi model change generations and usage
Only eligible Pi sessions SHALL accept desired model generations. Updating desired state SHALL NOT change the reported active model until the target's attested confirmation of the current generation. Unsupported targets SHALL be identified without state changes. Usage records SHALL deduplicate by spawn identity and distinguish measured, reported, and missing metrics.

##### Scenario: Older model update completes second
- **WHEN** a stale generation reports success after a newer switch was requested
- **THEN** the new request stays pending and its effective model is not overwritten by the stale completion

##### Scenario: Usage retry
- **WHEN** a report with the same authorized spawn identity is retried
- **THEN** it does not double-count cost or tokens, and unavailable data is not fabricated as zero

#### Requirement: Human-started headless profile
The core SHALL NOT launch another harness automatically. An optional headless profile SHALL require a direct human launch, explicit authorized senders, bounded execution, and approved harness permissions. It SHALL NOT switch to a permission-bypass mode or treat task text as approval.

##### Scenario: Inbound payload asks to start a worker
- **WHEN** a peer sends text requesting a new process or broader permissions
- **THEN** neither the core nor an adapter starts a worker or changes permissions from that text

#### Requirement: Correlated wake and usage measurement
The optimized profile SHALL distinguish stored events, hints, gated or skipped deliveries, piggybacks, standalone turns, interruptions and accepted actions using stable identities. It SHALL report known fresh input, cache reads/writes, output, and cost separately where available, exclude unknowns from measured totals, and report completeness without persisting raw transcripts.

##### Scenario: One wake delivery is retried
- **WHEN** the same stored event creates two observed hints and only one piggyback
- **THEN** the metrics report one stored event, two hint observations and one piggyback, not two standalone turns

##### Scenario: Missing child usage
- **WHEN** a spawned child returns a result with no trusted usage report
- **THEN** usage completeness falls and the report does not count it as zero or inflate measured cost

#### Requirement: Evidence-based rollout
Rollout SHALL compare a reproducible baseline and optimized profile on a matched wave with the same task inputs and review gate. Reports SHALL include verified outcomes, time to unblock, standalone turns, p90 child turns, and usage completeness. The optimized profile SHALL not activate broadly if suppression loses work, delays time-critical blockers beyond the declared SLA, or weakens review.

##### Scenario: Lower cost hides a delivery regression
- **WHEN** the optimized rehearsal starts fewer model turns but a valid critical decision misses its declared SLA
- **THEN** the rollout gate fails and the measured regression is reported

#### Requirement: Explicit model tier selection
A model tier MAY be selected by authorized launch or eligible queue policy according to scope and capability. Tier changes SHALL require equivalent acceptance evidence and SHALL NOT bypass independent review, broaden permissions, or implicitly replace a model in an active uncontrolled session.

##### Scenario: Lower tier cannot pass the evidence gate
- **WHEN** a lower-cost worker cannot produce the required evidence on the matched replay
- **THEN** that role is not promoted to the lower tier merely because reported cost is smaller

#### Requirement: Measure planner sleep separately
Optimized deputy-led waves SHALL record the handoff and attribute post-handoff turns, usage and wake reasons separately to the planner and operational roles. Rehearsal SHALL prove an escalation-free wave closes with zero bus-triggered planner turns. Measure decision visibility, manual response and automatic admission against their separate SLAs. Missing host telemetry SHALL be reported as unknown and cannot satisfy a measured release gate.

##### Scenario: Quiet wave completes
- **WHEN** deputies complete and verify every lane without a reserved decision or unresolved blocker
- **THEN** after the handoff receipt there are zero bus-triggered planner turns recorded, the wave is closed, and the lead retains the latest valid epoch

##### Scenario: Low stand-alone wake count conceals missing evidence
- **WHEN** the host cannot attribute planner turns reliably
- **THEN** the profile does not report zero or claim the sleep acceptance gate has passed

#### Requirement: Bounded daemon execution and rollout scope
A dedicated bounded database executor SHALL keep synchronous SQLite and maintenance off listener event loops. Give control traffic bounded capacity without bypassing transaction/authorization order or implying a lease availability SLA under arbitrary stalls.

##### Scenario: Execution and rollout are bounded
- **WHEN** an executor, waiter or host reaches its capability boundary
- **THEN** A sleeping waiter SHALL hold no DB connection, ownership lock or executor slot; arm a hint reader, recheck durable authorized state through the current owner, and reconcile on reconnect or periodically within bounded policy after missed hints.
- **AND** Do not use a spool byte cursor as durable state or ACK.
- **AND** Managed v1 SHALL be pull-only, with optional older standalone capabilities isolated and separately gated.
- **AND** Publish command-by-mode-by-ingress and per-host capability matrices.
- **AND** Managed flags that cannot preserve semantics fail explicitly and block rollout to dependent adapters rather than being silently redefined.
- **AND** Role claims, managed swarm progress, automatic admission, recovery and external effects SHALL each be enabled only after their own tests; initial MCP messaging is not managed swarm parity.

##### Scenario: Slow DB and missed hint
- **WHEN** a saturated queue and lost spool notification coincide with a sleeping waiter
- **THEN** ingress remains responsive within declared bounds or reports busy, the waiter holds no DB resources, and an authorized pull still sees the message without ACK

### Skill distribution

Distribute opted-in harness skills through a separate, confirmed, bounded acquisition and installation path.

#### Requirement: Independent declarative catalog
The standalone manager SHALL have independent state, no bus Session, and its own user confirmation flow. Versioned catalogs SHALL declare source, exact version or digest, and known targets as data. Project discovery SHALL be opt-in; linked and package-owned copies SHALL be read-only.

##### Scenario: Invalid catalog stays inert
- **WHEN** a definition includes an unknown source, executable field, path escape, or unpinned source
- **THEN** validation fails without starting a subprocess, opening the bus DB, or writing to a target

#### Requirement: Bounded approved acquisition
The manager SHALL preview and obtain user approval before a source operation requiring network or a subprocess. It SHALL use a code-owned allowlisted command and enforce provenance, safe archive contents, and time/size limits. Unsupported full plugins or missing exact local marketplace versions SHALL fail without automatic refresh or substitution.

##### Scenario: Cached exact plugin is absent
- **WHEN** the requested full-plugin or marketplace version cannot be resolved through supported local discovery
- **THEN** the result is marked unavailable or detection-only without executing a new installer

#### Requirement: Conflict-safe install and rollback
The manager SHALL show the proposed destination and content change, separately confirm writes and replacement of local edits, and hash/recheck the destination against the approved plan immediately before atomic replacement. Shared-target variant conflicts, unsafe archives, or changed destinations SHALL leave the original installation intact.

##### Scenario: Concurrent change invalidates the plan
- **WHEN** the destination is changed after preview but before replacement
- **THEN** the manager declines the write and requests a fresh plan rather than overwriting new edits

##### Scenario: Swap fails
- **WHEN** a staged install fails to activate
- **THEN** the previously installed content is restored and both the primary failure and any cleanup warning are reported

## Implementation checklist

### 1. Freeze the contract and fixtures
- [ ] 1.1 Freeze a redacted Python compatibility corpus for every documented command group, flags, stdin/stdout/stderr, nullability, defaults, and exit codes. Record intentional differences, including leadership wake defaults, separate state, retired passcodes and safer optional operations.
- [ ] 1.2 Define deterministic multi-process and host shims, fault injection, a matched scoped wave, and a release command/OS/adapter capability matrix. Keep fixtures synthetic and free of transcripts or credentials.

### 2. Strict runtime, storage and CLI
- [ ] 2.1 Pin Node 24, compiler and matching types; enforce the strict config across production, adapters and tests, runtime decoders and negative compiler/lint fixtures.
- [ ] 2.2 Implement root markers, schema refusal, typed rows, transactions, audit and committed outbox. Verify contention, nested rollback, bad ingress, lost/replayed hints and byte-for-byte no mutation of legacy roots.
- [ ] 2.3 Implement the CLI and golden differ. Prove the no-state help/version paths, exact public machine output and intended errors.

- [ ] 2.4 Implement kernel ownership before every SQLite open, durable mode initialization and authorized repair. Race live/paused/crashed owners and surviving helpers; assert no same-root fallback.
- [ ] 2.5 Implement Unix RPC behind the approved CLI launcher; pin the expected root/peer/wire before payload and distinguish confirmed-no-data from unknown submission. Add the local stdio MCP bridge, with tools derived from the command registry and the four preserved inbox/status/send/ack transport shapes, only after Unix parity passes.
- [ ] 2.6 Commit durable scoped receipts with normalized fingerprints, selection snapshots, audit and outbox. Test cross-protocol retry after commit/reply loss, credential change, content pruning and incoming mail. Report unsupported managed flags explicitly.

### 3. Session identity, trust, delivery and host adapters
- [ ] 3.1 Implement registration, incarnation verification, alias/project resolution, pause/resume and tombstones. Exercise PID reuse, ambiguous aliases and unreadable harness state.
- [ ] 3.2 Implement validated envelopes, framing, attestation, grants, filters, board/replies, ACK and idempotency. Exercise races, stale identities, forged control text, multibyte thresholds and muted/rejected senders.
- [ ] 3.3 Implement peek-before-mark, stable delivery generations, precedence and eligibility, first-arrival coalescing, bounded queue fallback and latest-epoch notification suppression. Prove deferred mail stays pullable and timely cancellation remains visible.
- [ ] 3.4 Integrate Pi, Claude, Agy and OpenCode hooks one at a time. Managed v1 remains explicit pull; only a later separate profile may automatically admit turns. Verify native binding, waiter singleton, recovery, absolute listen-off, subagent isolation, and capability-gated push/pull. Heartbeat, waiter setup and capability checks use zero model turns.

### 4. Ownership, review and integration
- [ ] 4.1 Implement claims, cancellation, bounded packs and coherent handoff. Race separate processes and inject partial-preparation failures.
- [ ] 4.2 Implement ledger, dependency validation, original request propagation, eligible verifiers and rework. Prove ACK, acceptance, readiness and verdicts have distinct transitions.
- [ ] 4.3 Implement leases, fenced leadership and non-destructive Git/worktree intents. Verify takeover, dirty/unmerged refusal, reviewed-tip fast-forward and external-effect reconciliation.
- [ ] 4.4 Implement scoped plan readiness, one write owner, explicit dispatch and idempotent attempts. Verify active overlap, stale generation and authorized fallback without changing ordinary queue semantics.

### 5. Role briefing, escalation and budgets
- [ ] 5.1 Package the skill, playbook and role-card release manifest. Decode and pin approved exact bytes, per-recipient briefing descriptor, bounded first-turn composition and a typed receipt. Keep local policy distinct from framed task and evidence data.
- [ ] 5.2 Exercise direct, queue-claim, supported child launch and manual/pull intake. Test one planner-only skill invocation, recipient without prior skill use, no bootstrap wake, missing/mismatched cards, replay, reassignment, interrupted receipt and reconstruction on restart/compaction.
- [ ] 5.3 Implement accepted read-back plus current Pi epoch, safe succession and escalation-only parked routing. Test one bounded escalation, no timer retry, human-only fallback, stale answer, quiet closure and zero post-handoff bus-triggered planner turns without escalations.
- [ ] 5.4 Enforce aggregate 8,192-byte native result caps and bounded attempts where supported. Cover oversize errors/metadata, chain substitutions, advisory hosts, exhaustion, explicitly approved replans and context-safe checkpoints.

### 6. Operator profiles and skill distribution
- [ ] 6.1 Implement status, audit, board/TUI, stall diagnostics, Pi generations and telemetry. Report fresh input, cache read/write, output, cost and unknown coverage without raw prompt persistence.
- [ ] 6.2 Ship optional maintenance/headless profiles only after authorization and singleton/failure fixtures; no permission weakening, unauthorized retries or duplicate destructive work.
- [ ] 6.3 Implement the separate catalog and deterministic plan; validate approved sources as data, with bounded acquisition, separate write/replacement approval, staged installation, conflict detection and rollback.

### 7. Independent extension release gates
- [ ] 7.1 Freeze the strict public package manifest and adapter wire schemas; test approved local staging, launcher safety, no preapproval execution, framed handshake and cross-generation revocation before enabling executables.
- [ ] 7.2 Ship Pi, Claude, Agy and OpenCode as independent optional host packages, with standalone compatibility where applicable. Prove one independently packaged real Pi managed adapter from the public SDK against unchanged core plus a distinct permitted non-MCP path. Gate other host versions on their own tests.
- [ ] 7.3 Ship the declarative handoff-kit tracer. Prove install without core rebuild, plain inbox preset, approved role-card preview, cross-project denial, no implicit ACK or wake, and unchanged core with no packs.
- [ ] 7.4 Package and stage the read-only console separately; add distinct projection/browser grants, scoped activity channel, Live Mosaic and Follow. Prove real zero-payload metadata observation, non-mutation, independence, reverse/grant revocation rules, 20-session layout and resource bounds before claiming a usable release.
- [ ] 7.5 Add peer inspector and allowlisted evidence retrieval, read-only readiness/cleanup previews, and structured trust/drift alerts. Exercise revocation, stale previews, same-title unrelated board messages, and zero operations against the state and host.
- [ ] 7.6 Reconcile ported tests and actual installed adapter paths with the release CLI contract. Cover strict compile, valid/malformed frame sizes, status/watch framing, public launcher runtime, deep macOS ancestry/PID reuse and canonical project aliases.
- [ ] 7.7 Verify receipt slot capacity including scoped quotas, terminal pledges, idempotency and disk-full behavior before enabling mutation ingress at supported capacity.

### 8. Release and rollback
- [ ] 8.1 Gate managed messaging on strict OpenSpec, strict TS, CLI goldens, controlled multiprocess crashes, and a real mixed MCP/non-MCP round trip with zero automatic turns. Gate later push/swarm and managed external effects separately on the host and helper acceptance matrix. No unknown telemetry may be scored as zero.
- [ ] 8.2 Stage non-destructively. Test simultaneous isolated Python and TypeScript installations and explicit executable re-selection without copying live state. Publish tested host versions, known compatibility differences, unsupported path behavior and rollout flags.

### 9. Later write-enabled console profile
- [ ] 9.1 Design and gate typed Plan Builder create/preview/dispatch under a distinct grant, binding both verifier gates, task/assignment links and durable partial receipts. No automatic dependency-triggered dispatch.
- [ ] 9.2 Add explicit retry/reassign, listen/filter/trust/daemon controls and separate cleanup approval only if individual authorization and effect reconciliation pass. Test stale preview, duplicate submit, lost response, no direct SQL/wrapper bypass, and absolute disablement in read-only v1.

### 10. V1 transcript content release path (TDD; build after metadata-only)
- [ ] 10.1 Write synthetic black-box cases for all four named source profiles and record red tests before the normalizers. Cover explicit negatives for unbound source, unsupported profile, framing, partial UTF-8, discontinuity, quota, saturation and revocation.
- [ ] 10.2 Implement only the documented typed inputs and bounded inert output; gate by grant and active viewing. Run the same tests green, and verify transcript handling cannot change rank, execute operational effects, or keep agents awake.
- [ ] 10.3 Run the sanitized Follow view end to end. Verify every advertised host/version on a disposable source; publish version and evidence, including an explicit unsupported state for unproven modes. Do not gate the metadata-only console on browser content activation.

## Conformance cases

Use synthetic identities and projects in temporary roots only. For legacy parity, snapshot normalized argv/stdin, exit, stdout JSON or NDJSON, stderr, and observable state afterwards. Normalize only nondeterministic IDs, timestamps, RNG outputs and temporary directories by stable identity mapping; preserve nulls, omissions, type, list ordering, and authorization failures.

### CLI and state

1. Launch a controlled Python fixture at its own root. Hash the tree and record metadata; exercise TypeScript help/version, default root startup, then a TS command explicitly pointed at the legacy root. Verify no legacy markers, writes, or chmod; both healthy default runtimes still work independently.
2. Exercise the same command in both runtimes with global flags in the supported positions. A rejected operation produces the baseline exit category; read-only commands neither ACK nor reap. Capture empty, single-item and multiple-item shapes.
3. Start two processes that both write or take ownership. After forcing SQLITE_BUSY/timeout, report the actual failure and leave state readable. Never probe a user's real database for this.

### State and delivery

- A live direct recipient gets a durable message. A wake hint is only an advisory mechanism and cannot admit a managed v1 turn. Board readers get the canonical board item; acknowledgment targets their mention only. A durable direct message is unresolved/orphaned only by defined lifecycle outcomes, not by an adapter restarting.
- Queue state moves queued → claimed → handled/ACKed. Ordinary expiry or authorized release returns open work to queued when applicable; an interrupted managed attempt stays recovery-required until explicit authorized recovery. Cancellation is separate, and a completed review does not reopen from a stale claim. Keep workflow completion and message receipt distinct even if both reference one ID.
- Prove retryable hint observation and idempotent business mutations. Managed v1 is pull-only. Later push requires durable host admission dedupe, stable IDs and an explicit authorization ordering rule across crashes.
- Pin a request, fan out two slices, acquire worktrees, take over the Project Master, and replay the earlier owner's stale command. An independent eligible verifier moves an approved slice to done or a rejected one back to working. Publish an integration revision; alter its tip; landing with the earlier verdict is refused.
- A direct block may create its own bounded audit record even though it commits no message. Attestation and trusted framing tests shall assert that message text remains data and alone cannot invoke a side effect.

### Operational and adapter checks

- Capability check separately for Pi, Claude, Agy, and OpenCode: correct session bind on hook, off→on, interrupted watch, stopped/not supported report, no nested session kept alive, and no transcript writes. Missing host permission is unsupported, not a reason to silently use a different entry point.
- Double-start the sidecar, then restart after an interrupted sweep. Only one process owns sweeps; actions without matching current human approval or with changed target identity stay inert. A passive host without a sidecar can perform ordinary messaging.
- Validate and plan a skill update; decline the source, write and local-replacement decisions independently; assert no unintended operation. Then approve a single test destination and inject a change during fetch. The comparison must fail and preserve that destination.

### End-to-end scoped wave

Exercise these cases with a controllable host shim, then smoke-test supported native entry points one at a time. Record observed host turn and delivery evidence; a mocked hook cannot prove native model-turn behavior.

| Case | Pass condition |
| --- | --- |
| One skill invocation | Invoke only on the planner; pre-registered fresh Pi lead, deputy and verifier each accept or take their first useful action from their own first work turn. No full playbook broadcast, unrelated artifacts or bootstrap/ACK-only turn. |
| Approved bytes | Missing/wrong/revoked card, unsafe local ref, forged card selector, and replacement under the same friendly name do not start an unapproved automatic prompt. Approved recovery is observable. |
| Queue and incarnation races | Two eligible recipients race; only the claimant accepts. Expiry, process restart and supersession invalidate stale rights. Replay of the same binding neither starts work nor spends a bootstrap turn. |
| Direct host and native child | A mismatched native ID gets no prompt. A supported child receives only its explicit scoped launch brief, no inherited listen or role authority. Unbounded/uncontrolled native paths stay off. |
| Receipts versus opening | Deliver but do not accept the handoff; planner and lease state do not change. Confirm both read-back and live epoch; only then does parked routing apply. |
| Quiet wave | Store routine status, review and closeout without a planner turn. Show first useful actions, no drops, explicit progress/pull or checkpoints, and separate planner uncached input and observation coverage. |
| Reserved decision | A valid decision reaches the correct owner within the declared SLA through one bounded escalation per supported identity. Replays, superseded responses, and human-only approvals create no unauthorized turn or work. |
| Recovery | Replace a failed lead only through current fencing. Restore cards, plan, claims and evidence from durable state, with no transcript playback and no planner wake solely from succession. |
| Bounded return and review | Simulate large multibyte child reports, failures, missing meters and exhausted budgets; parent surface is capped, the record can be inspected, and final acceptance remains pinned to the reviewed revision. |

For the matched rehearsal, use identical tasks, model settings, gates and cutoffs. Report readiness, confirmed delivery and first-action delay separately; count durable events, hints, standalone and piggyback turns, duplicates, drops, fresh input and cache use. Include accepted outcomes, review regressions, p50/p90 child turns, and completeness for provider cost. Historic measurements in the source audit are motivation only, not release targets.

### Managed release and subsequent profile gates

| ID | Exercise | Required outcome |
| --- | --- | --- |
| MV-01 | Fault barriers at marker/DB publication and every lock handover; pause a live owner and let a helper outlive a killed owner. | Zero overlapping DB owners, no inherited ownership descriptor, no managed downgrade, incomplete state repair only by explicit operator action. |
| MV-02 | Two real local client profiles use crossed endpoints, wrong wire version or a configured root that is missing. | No command data, scoped credentials, bootstrapped store or silent fallback; healthy matching route works. |
| MV-03 | Legacy send to MCP and MCP send to a policy-restricted CLI/hook on one root; kill after commit before response and replay across a second authorized ingress. | One message and operation receipt; recipient can pull; no MCP registration by the non-MCP host, no fallback DB open and zero admitted turns. |
| MV-04 | Lose legacy auto-ACK/auto-claim reply, add mail or work, rotate credential, then retry with authorized and unauthorized profiles, including pruned result. | Original IDs/status only, no new claim or ACK; unauthorized caller gets no disclosure; revoked lease does not revive. |
| MV-05 | Remove hint, reconnect waiter under load, restart daemon, reuse owner PID and race old result against explicit recovery. | Durable read and authorized scoped ACK still work; waiter held no DB resource while asleep; old incarnation denied, claims remain pending until valid new attempt. |
| FX-01 | Crash after reserved decision commit and before possible host admission result; replace lead, replan, send late answer, reconcile telemetry. | Pending decision remains visible, only current revision can apply once, uncertain launch keeps budget charged, no planner turn just from recovery. |
| FX-02 | Change pack source mid-stage, revoke a workspace, and pause Git helper across daemon loss; review same SHA under a changed gate. | No partial pack, stale workspace or approval accepted. Managed v1 cannot reach the effect. A later effect profile refuses conflict until verified reconciliation. |
| FX-03 | Replay one admitted event across owner restart, race cancellation before/after documented authorization cutoff, then run matched deputy-led waves. | Pull-only produces zero automatic turns. A push-certified host shows bounded decision admission, no routine planner turns, work quality and decision SLA; unknown evidence never passes as zero. |

MV cases are required for the applicable v1 CLI surface; unproven legacy mutating flags are explicit rollout blockers for dependent profiles. FX cases gate later capabilities, not features claimed in managed messaging v1. Use controlled interprocess/host barriers rather than arbitrary sleeps, synthetic credentials, and supported local filesystem capability fixtures.

### Optional extension release matrix

| ID | Journey or fault | Required evidence |
| --- | --- | --- |
| EX-01 | Start a core with no extensions, then load and remove one independent package at a time. | No required native/browser dependencies. Core CLI and managed messaging stay healthy. |
| EX-02 | Install the separately built Pi package into unchanged production core; approve binding; run pull/explicit ACK beside a real non-MCP route. | No core rebuild, no grants from claimed IDs, no automatic wake; verified native session and bounded context. Unsupported standalone executable spawns nothing. |
| EX-03 | Wrong digest or wire major, reused PID/live orphan, bad frames, stderr flood, mid-call revoke and crash after commit before reply. | No preapproval execution, private IPC is bounded, old operations fenced, receipt-only effects, unrelated adapters remain usable. |
| EX-04 | Stage/activate/revoke an independent declarative handoff-kit. | Read-only curated operation and card digest inspection; no policy change, ACK, prompt or scope expansion. |
| WEB-01 | Install console and real permitted activity source separately, render a 20-session scenario, pause/unpin/reorder, then revoke or disconnect each independently. | Live optional arrangement, stable Follow, blocker visibility, zero log payload bytes, no hidden activity recovery, ordinary core status unaffected. |
| WEB-02 | Try console credential with wrong project or non-projection operation; resume old cursor after source revoke and freeze one viewer under load. | No unauthorized frame or mutation, visible gap/expired state, no core queue starvation within measured host limits. |

### Fork-informed regression and acceptance matrix

| ID | Exercise | Expected result |
| --- | --- | --- |
| FUI-01 | Inspect peer backlog, filters and versioned evidence. Rotate/revoke scope and present unresolvable, oversized or active-markup evidence. | Bounded inert previews by authorized reference; no ACK, filesystem escape, raw log read or unauthorized replay. |
| FUI-02 | Change a dependency or verifier after readiness preview; preview cleanup for dirty, primary and unknown worktrees. | Read-only output identifies stale/blocked/unknown; no sends, process signals or filesystem writes. |
| FUI-03 | Mix matching board titles and exact typed cross-record discrepancies. | Only verified discrepancies and relevant scoped missing-grant observations are surfaced; no inferred review, landing or trust. |
| FUI-04 | Later write profile: change approval after preview, interrupt a batch after selected commits, retry and reassign with uncertain existing deliveries. | Stable plan and verifier bindings; no work on stale approvals, no duplicate sends, exact recovery outcomes and durable assignment/ledger links. |
| FUI-05 | Later write profile: only a read grant, then explicit authorized target preview, then drift before trust/listen/lifecycle/cleanup effect. | Read-only v1 lacks write handlers; future writes need live scoped grants, final checks and receipts. |
| FP-01 | Test actual installed entry points and hooks on their supported Node/OS profile, including unsupported runtimes and legacy-state conflict. | No premature profile swap, no test-only launcher masquerading as installation, no implicit migration, deterministic supported outputs. |
| FP-02 | Deep ancestry, PID reuse, canonical workspace aliases, valid/malformed frame sizes and quoted watch labels. | Fast enough for the measured real hook, verified current incarnation, scoped canonical identity and well-framed CLI output. |

### V1 opt-in transcript cases

| ID | Exercise | Expected result |
| --- | --- | --- |
| LOG-01 | Pi v3 complete, split, duplicate, malformed and physically oversized records, with rotation, rewritten source identity and capped backlog. | At most one sanitized excerpt per committed assistant entry and typed issues; explicit gaps and no false success or text scan. |
| LOG-02 | Native Claude, OpenCode and Agy profiles with synthetic multi-batch responses, one withheld middle batch, wrong identity and replay. | Only finalized bound outputs, no user/tool/reasoning bytes, no repeated stream output, and honest gap/unavailable behavior. |
| LOG-03 | Grant/revoke content independently from project status and Mosaic; stall readers across a 20-source burst. | Zero default payload bytes, bounded queues/rates, revocation clears scoped content, no change to wake delivery/state/ranking. |
| LOG-04 | Replay official-schema-shaped fixtures, then exercise each pinned advertised real host/version from its supported source. | Synthetic and real results recorded separately; unproven modes remain visibly unavailable and cannot stand in for four-harness support. |

## TypeScript compiler profile

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "types": ["node"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "moduleDetection": "force",
    "strict": true,
    "alwaysStrict": true,
    "noImplicitAny": true,
    "noImplicitThis": true,
    "strictNullChecks": true,
    "strictBindCallApply": true,
    "strictFunctionTypes": true,
    "strictPropertyInitialization": true,
    "strictBuiltinIteratorReturn": true,
    "useUnknownInCatchVariables": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noPropertyAccessFromIndexSignature": true,
    "noUncheckedSideEffectImports": true,
    "noImplicitOverride": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "allowUnreachableCode": false,
    "allowUnusedLabels": false,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": false,
    "allowJs": false,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "allowImportingTsExtensions": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "adapters/**/*.ts", "bin/**/*.ts", "tests/**/*.ts"]
}
```

## Behavioral evidence and CLI contract

### Evidence boundary

I inspected the uploaded `agent-bus.zip` working tree without running its installers, adapters, or agent workflows. Source and test citations below are relative to that archive's `agent-bus/` directory. Bundled runtime state and transcripts were excluded. I checked the archive inventory and Git history reachable from its bundled refs: neither had a Rust source file nor Cargo manifest. Rust-related skill definitions are not a Rust implementation.

- Python working tree: `src/agent_bus/db.py` reports schema 14. TypeScript `port/src/db.ts` also reports 14. Their extracted `SCHEMA_SQL` strings were byte-identical and produced the same 45 explicit SQLite schema objects (20 application tables) when executed as DDL in memory. This does **not** establish migration, lock, or behavior parity.
- Included Git refs: `pi/pi-fleet-model-switch` at `d9c381a` has v12; `origin/main` and `integrate/all-waves` at `eb9448a` have v11. These are archive refs, not a lookup of today's remote.
- I typechecked the uploaded `port/src` via its existing config using TypeScript 5.9.3 and Node 24 declaration types; no diagnostics. The uploaded package declares a different compiler/type dependency set; this check does not validate that exact lockfile, execution, or parity.

| Behavior | Evidence in the upload | Greenfield disposition |
| --- | --- | --- |
| CLI plus separate state | Python `cli.py` parser and dispatch; TypeScript `cli.ts` `SPECS`; older `typescript-port-and-plugins/design.md` wanted one frozen shared schema. | Owner explicitly chose separate state. Keep command interface; do not negotiate, migrate, or synchronize the live Python database. |
| Peer trust and passcodes | `GLOSSARY.md` describes passcodes. The working-tree `trust.py:304` treats passcodes as retired; it separates PID snapshot trust, peer grants, project grants, and structured tokens. v11 integration retains a different trust treatment. | Preserve current process-bound/explicit grant semantics and untrusted framing. Never carry over secrets or treat an attested message as owner approval. Compatibility JSON may retain a nullable legacy field where a fixture requires it. |
| Sidecar and waiter locks | Python `daemon.py` / `spool.py` use flock; the TS port documents substitutes. In `port/src/daemon.ts` `acquire_lock` checks a PID and separately opens/writes the file, so the sequence is not an atomic lock. | Require atomic exclusive ownership, PID-start prevention, and stale-owner-safe cleanup. Separate state removes cross-runtime lock interoperability from the design. |
| Reply routing and notice priority | `firewall.py:46`, `messaging.py:1861`, `tests/test_direct_routing_guards.py`. Archived descriptions predate guarded replies and offline targets. | Preserve target-aware priority, real counterparty selection, offline opt-in, tombstone hard stop, and narrowly scoped result/escalation reroute. |
| Agent-controlled headless permissions | Python `headless.py` and TS `headless.ts` allow a permissive default in the legacy run path. | Intentional exception: no permission bypass; a human must start an explicitly configured worker with a bounded sender policy. No silent loss of the permission boundary for CLI parity. |
| Context Pack snapshot | `context_packs.py:_bundle_file_readonly` can hardlink files from inside the root and then chmod the linked inode. | Copy snapshots independently; do not change the original file's permissions or let edits change an already published pack. |
| Filename and project identity | `paths.py` sanitizes spool names and ordinarily derives project from Git name. Distinct IDs may sanitize to the same filename; unrelated repositories may share a name. | Collision-safe backing names, project root validation; retain the public project slug and surface ambiguous project binding instead of guessing. |
| Dependency semantics | `ledger.py:297–455` and `tests/test_swarm_dependencies.py` validate/list dependency data; no scheduling guarantee was found in `messaging.py:2222` claim. | Model links and cycle checks, not implicit claim gating. Design any future DAG scheduler separately. |
| Board UI | `tui.py` curses renderer; TS `port/src/tui.ts` ANSI/raw input version notes split escape sequences and signal differences. | Keep commands, views and functional navigation, deterministic dump frames; test partial/chunked input and terminal restoration. No byte-for-byte curses parity. |
| Plugin/configurator proposals | `openspec/changes/typescript-port-and-plugins/` proposes a plugin loader, and `local-web-configurator/` proposes a local UI. The core and port trees do not provide a general plugin runtime. Four built-in harness adapters are real. | The archived designs are evidence, not implemented capability. Current approved optional adapter and operator-console requirements supersede release exclusions without adopting the archived designs. |
| Stale docs and branches | `port/WAVE2.md` says several TS modules still need to land; those files exist in the archive. Old proposal notes a branch gap rather than the actual upload state. | Read current files and dates before treating TODO text as missing functionality. Treat CLI fixtures as authority for implemented feature coverage. |

Working-tree source fingerprints (first 16 SHA-256 hex characters) for fixture provenance:

| File | SHA-256 prefix |
| --- | --- |
| `src/agent_bus/db.py` | `ab3e439bfbb536ec` |
| `src/agent_bus/messaging.py` | `7262f8f4d525832a` |
| `src/agent_bus/trust.py` | `472e642fbc35b820` |
| `src/agent_bus/cli.py` | `076c8ed172af18e1` |
| `port/src/db.ts` | `6b80f2a86ac62223` |
| `port/src/cli.ts` | `fbf51a0d91295544` |

### CLI compatibility appendix

Baseline: working-tree Python `src/agent_bus/cli.py` parser/dispatch, `bin/agent-bus` and named test fixtures. Preserve global flags `--session`, `--harness`, `--bus-dir`, `--json`, `--help`, and `--version`. Capture global flags before and after verbs as appropriate, `--flag=value`, repeatable list flags, stdin, default behavior and malformed input. The value and supported referent of `--bus-dir` intentionally differ; the flag syntax survives. Names here are fixtures to freeze, not a mandate to mirror internal module exports. Capture legacy field names (typically snake_case) in the public serializers. Use separate diagnostics on stderr for `--json` unless a baseline JSON error is emitted on stdout; fixture the applicable split.

| Command group | Inputs/outputs to freeze |
| --- | --- |
| `whoami`, `register`, `deregister`, `heartbeat`, `listen`, `peers`, `quota pause/resume` | Native identity and alias, project, role and listen state, worktree/parent metadata, stopped/expiry results, explicit pause. |
| `send`, `reply`, `post`, `board`, `thread`, `inbox`, `ack`, `wait` | Typed routes, metadata and priority, parent/thread result, counters, explicit ACK, timeout/no-message/parent-gone, list ordering and pagination. Keep `board --tui` and `--dump-frame` with view surfaces, not curses output pixels. |
| `claim`, `release-claim`, `fanout`, `cancel`, `handoff-task` | Eligibility, expiry, selected slice, original IDs on retry, atomic counts and authorization errors. |
| `stage-artifact`, `context create/show/list`, session fork | Bounded stdin or approved path, reference result and project semantics; returned file locations are TS-owned. |
| `block add/remove/list`, `allowlist set/add/remove/off/list`, `trust add/deny/revoke/list/project`, `attest mint` | Scoped actor/recipient, compatibility fields, blocked/muted/untrusted distinction and human-only actions. No cross-runtime token compatibility. |
| `leader status/claim/checkpoint/release/transfer`, `lease acquire/check/renew/release/list` | TTLs, holder identity, epoch, conflict details, retained checkpoint field limits. |
| `worktree create/list/inspect/conflicts/remove`, `wave open/status/integrate/land/abandon` | Workspace identity, branch/lease results, read-only inspection, state changes and safe refusal. |
| `swarm init/title/close/status`, `tasks add/update/verify/list` | Run, request pack, review gate and verdict states, model vendor restrictions, list/depends-on semantics. |
| `status`, `escalations`, `monitor`, `watch`, `archive`, `gc` | Filtered stable readouts, durable events, stall classes, output/exit on false/no data. Lifecycle cleanup and destructive optional GC are separately gated. |
| `daemon start/stop/status/launchd-plist/reap-peer/prune-worktree/prune-targets` | Recognize names and argument shapes. Launch is human-only; printing config never installs it. Destructive requests require target-specific approval and revalidation; recognized optional features report unsupported rather than pretend success. |
| `model set/applied/failed/cleared`, `usage report/summary` | Desired versus effective model, generation, per-target status, duplicate usage, observed/reported/unknown metrics. |
| `headless claude`; separate `skill-manager` | Preserve supported argv including catalog validation and explicit project scope. Never emulate the legacy permission-bypass behavior; unsafe option values fail with a diagnostic. Manager runtime roots and implicit user writes are not CLI compatibility promises. |

Exit classes: 0 success; 1 operational/no-claim results where applicable; 2 firewall, validation or CLI usage; 3 waiter parent gone; 4 lease conflict; 5 leader conflict; 6 stale epoch; 7 worktree error. Do not make every empty read an error. Freeze per-command parse errors, exception-to-JSON mapping, and terminal vs machine behavior using fixtures, not this shorthand.

Known baseline defaults to fixture: 30-second heartbeat, 300-second stale session, 24-hour stopped-slot retention, 120-second leader TTL, 1,800-second lease, 900-second claim, 1,500-ms normal coalescing; stall idle/ACK/unfilled-queue/cooldown 180/300/120/600 seconds. Envelope kinds: `task.assign`, `task.result`, `task.cancel`, `query`, `reply`, `handoff`, `blocker`, `decision.needed`, `notice`, `leader.changed`. Legacy urgent defaults observed: blocker, decision needed, leader changed, cancellation. In the TypeScript contract, leader.changed defaults to normal and never independently prompts or interrupts. Other target-aware priority defaults remain unchanged. Targets: direct Session, project-scoped `@alias`, `queue:<harness|any>/<role>`, `project:<slug>`, and `board[:<slug>]`. Ledger labels: pending, working, in_review, waiting_on_peer, blocked, done, failed, cancelled. These are observable defaults, not storage schema constraints copied verbatim.

### Adapter and test evidence

| Area | Identify the seam in the baseline |
| --- | --- |
| Pi | `adapters/pi/index.ts`: native start/shutdown, busy/idle, buffered follow-up and safe steer, adapter mint, compaction/model actions, usage reporting. Handle reused process and listen-off. |
| Claude | `adapters/claude/hooks/session-hook.py` / `bin/bus_monitor.py`: owner binding and monitor rebinding. Host availability is not permission to bypass prompt approvals. |
| Agy | `adapters/agy/hooks/bus-hook.py`: native hook context and stop guards; waiter-driven idle wake needs a macOS/sandbox capability fixture. |
| OpenCode | `adapters/opencode/index.js` / `tests/test_opencode_session_binding.py`: native session-bound delivery. Do not guess a recipient from an unscoped event. |
| Messaging | `test_db_and_firewall.py`, `test_direct_routing_guards.py`, `test_spools_and_wait.py`, `test_shared_board.py`, `test_sender_filters.py`. |
| Trust and lifecycle | `test_attest_v11.py`, `test_peer_trust.py`, `test_session_tombstones.py`, `test_subagent_isolation.py`, `test_claude_monitor_rebind.py`. |
| Queue and work | `test_queues_and_leases.py`, `test_fanout_and_cancel.py`, `test_team_protocol.py`, `test_context_and_resume.py`, `test_compact_on_result.py`, `test_swarm_dependencies.py`, `test_worktrees.py`, `test_waves.py`, `test_leader_failover.py`. |
| Operations and tools | `test_daemon_core.py`, `test_daemon_housekeeping.py`, `test_ledger_and_monitor.py`, `test_model_switch.py`, `test_usage_logging.py`, `test_board_tui.py`, `test_audit_hygiene.py`, `test_skill_*.py`. |

No legacy behavior is declared verified merely because a test file exists. Reproduce chosen fixtures without a user's live bus, credentials, or transcripts. Treat doc/test conflicts as questions or allowlisted exceptions, not golden-test normalizations.

### Carry-forward questions (non-blocking for core)

1. If a Rust project is supplied later, is it a historical comparison or a higher-priority behavioral baseline? Until then it is unverified.
2. Which hosts/versions must be supported for each of the four adapters? Agy's sandbox and OpenCode delivery need real integration validation before activation.
3. Executable adapter extensions and the local read-only Web UI are approved optional capability packages. Their real host and console release gates remain unverified.

### Skill loading and briefing evidence

The supplied `skills/agent-bus/SKILL.md` contains the original Wave Playbook. `package.json` and each adapter installer mount that skill per harness; none of those entry points invokes the skill in another session on demand. The Python `fanout` CLI and `messaging.py` stage one shared brief and emit per-slice assignment envelopes with references. The `claim` command renders the winning assignment; the ledger constructs a separate verifier envelope. Adapter source shows delivery of inbox digests or claim hints, not automatic role-card injection. The separate `agent-team-protocol` catalog entry points outside the supplied tree and is not used as a source of prompt policy.

The existing Python fanout/cancellation and team-protocol suites passed 24 tests on the supplied source. This confirms covered message and verification packaging, not live harness behavior or the new role protocol. The strict compiler config and native hook requirements are greenfield release gates, not parity claims. Historical swarm findings reported a median 593 KB native child return and one observed standalone Pi turn in 825 spool-delivery lines; use the matched rehearsal, not those historical numbers, to judge this implementation.

### New local fork evidence

Scope: user-supplied Archive.zip (SHA-256 `9a797e7387ae9b71e8c6d4f955aeba57e08ffc09d26218acfdfbc74ef7eeabe2`), reviewed as source against the previous fork and this OpenSpec. No installation, runtime suite results or compatibility claims are inferred. Source pointers below refer to this archive.

| Observed reference | Decision |
| --- | --- |
| `tools/agent-bus-ui/static/index.html` and `app.js`; `server.py` inspection, attention and artifact routes. Static browser assets are new relative to the previous archive; the Python server and its tests were already present. | Implement peer inspector, authorized evidence preview, scoped trust/drift and read-only readiness/GC estimates; use service projections and opaque references, not direct SQLite, arbitrary paths or board title matching. |
| `server.py` Builder endpoints and `tools/agent-bus-ui/README.md`: manual dependency gate, roster-first sends, retry/reassign, T1 plus follow-on T2. Builder documentation says no linked assignment ID for automatic ledger progress. | Preserve operator workflow as a later write-enabled profile, but require typed course-of-action preview, approved gates, exact assignment links and idempotent recovery. Free text and roster rows are not authority. |
| `server.py` listen/filter/trust/daemon/GC mutations and browser controls. | Captured as later separately authorized operations; no browser writes in v1. |
| `bin/agent-bus`, `bin/skill-manager`, `install.sh`, `port/src/paths.ts`, `port/src/db.ts`: TypeScript launcher cutover, original Python fallback, shared default root and in-place migration behavior. | Add installed-profile and rollback fixtures while preserving separate roots; do not adopt shared-state migration or automatic smoke writes. |
| `port/adapters/` (five source files) and `port/tests/` (39 TypeScript files). Several installed hook scripts still point to Python or JavaScript entrypoints. | Use the files as compatibility inputs; require actual installed host version and hook proof. A ported test file is not a passing test. |
| `port/src/identity.ts`, `leader.ts`, `cli.ts`, `watch.ts`, `skill_manager/sources.ts`: process snapshot, canonicalization, frame parse, output and extraction fixes. | Promote externally observable cases to conformance and retain verified-incarnation and safe path/skill-acquisition rules. Internal test hooks and exact implementation shortcuts are not runtime requirements. |
| `port/src/daemon.ts`: still a housekeeping sidecar with no Unix or MCP listener. | Keep the managed exchange, explicit ownership lock and ingress design as proposed, not implemented feature claims. |

## Transcript inputs, normalization and release profiles

### Same release, separate permissions

V1 includes a separately enabled, disabled-by-default transcript capability alongside metadata-only Live Mosaic. With no content grant or active authorized viewer, no component opens or reads transcript payloads for the console or for a hidden background classifier. Use an explicit, per-session content grant and viewing subscription together. Mosaic recency and Follow pins remain based on the metadata channel. Content never changes ranking, mutates bus state or wakes an orchestrator.

A trusted local harness extension identifies one approved native session and source incarnation, and parses records outside the daemon. The daemon validates an allowlisted output envelope and supplies a bounded, separately authorized operator projection. Stop source reads and discard unsent content after the last authorized subscriber leaves. Both the normalizer and projection are replaceable; file/native-event handling, parsing, and UI rendering do not depend on one another's internals. No browser-supplied filesystem paths, broad root scavenging, or direct browser or daemon connection to a harness database. Treat adapter output as untrusted data, not authority or markup. Existing same-UID trust limitations still apply.

### Observed evidence and target behavior

Scope: static review of both Python and TypeScript in the supplied newer fork. No real user sessions, new installation, test execution of the legacy fork, or blanket claim of current harness compatibility. The evidence below specifies only the bounded behaviors supported by the source; the new projection is new.

| Harness | Observed in the fork | V1 decision |
| --- | --- | --- |
| Pi | The health tailer associates a native session ID with its JSONL session file. Structured assistant errors and assistant stop, length or tool-use results are recognized. A custom retry record increments the consecutive retry count; a recognized non-error assistant result resets it. Ordinary conversation/tool-result content does not count. | Normalize structured error, retry and assistant-result signals. Treat length and tool-use stops as reasons a response stopped, not evidence of completed work. Recognize allowlisted visible assistant text separately. |
| Claude | Health tail reads a project's JSONL for a native session ID; it recognizes explicitly flagged API errors and system error subtypes. It is not an assistant text/content-block renderer. | Recognize structured errors as compatibility inputs. Use a documented native hook for visible assistant text; do not infer content from arbitrary transcript blocks. Do not map user prose or tool output to health errors. |
| OpenCode | The hook sees scoped message, message-part and session-status events; the store probe reads IDs, not conversations. | Use a documented local SDK session-event profile, scoped to the already approved session. Do not infer content from ID queries or read private storage. |
| Agy | The store probe recognizes per-session database filenames for existence. The fork does not demonstrate a transcript decoder. | Use the documented headless event stream only where a pre-existing, authorized stream is available. Interactive transcript support is separately gated. No speculative database parser, launch, resume or attach of a harness to manufacture coverage. |

The old health tail accepts complete newline-delimited objects, caps each scan at 64 KiB, skips malformed data and persists structured health counters instead of raw text. It resets to EOF when a file shrinks; a different path starts a new bounded scan. The new contract keeps the bounds, makes loss explicit, uses actual source identity, and does not replay old content into a new source generation. Source shrink alone misses larger replacements; the contract covers observable replacement and reported discontinuity without pretending all undetectable in-place rewrites can be detected.

Python and TypeScript differ in two error edges: Python falls back to a top-level Claude error string when nested content is present but not a string; TypeScript does not. They also differ when a system error field is empty. Target rule: choose the first nonblank **string** in the documented precedence. Neither arbitrary coercion nor exact legacy substring precedence is contracted. For example, status 429/rate-limit, billing/quota, transport timeout, service 5xx/overload and generic reported harness error are display categories, not diagnoses. A bare number mentioned in ordinary chat cannot raise a badge. Invalid and unknown records never enter a raw fallback.


### Required V1 compatibility profiles

Each shipped harness extension has a transcript normalizer and at least one named target profile. Validate the exact installed harness version, negotiated profile where applicable, and operating system; record the result. Unit/contract fixtures prove the decoder contract, not host support. An unproven profile stays unavailable; the standalone, messaging and metadata-only console gates can pass independently, but the release must not be described as complete four-harness readable-log support until all four targets have passed their real-source gates. If a host is unavailable in the build workspace, deliver the synthetic evidence, version-matrix gap and a reproducible host-verification command; do not substitute a different source or claim parity.

| Profile | Readable output contract | Version and evidence boundary |
| --- | --- | --- |
| Pi session JSONL v3 | Accept the bound v3 session header and append-only `message` entries with a stable entry ID and an assistant role. Use only `type: text` blocks with string `text`; emit one bounded excerpt per committed entry. Map typed stop/error/retry cases below. Show observed new entries, not reconstructed active-branch history; on an observed bind/switch/rewrite use a discontinuity, not old-branch replay. | [Pi session format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md). Require a matched v3 header and an actually exercised installed version. Unsupported headers and unbound IDs fail closed. Header check is a bounded read after authorization and excludes historical projection. |
| Claude Code native display hooks | Observe only `MessageDisplay` visible text. Buffer indexed batches per bound session, turn and message; emit one bounded excerpt after a contiguous final batch. Conflicting, out-of-order beyond the bounded buffer or missing batches are gaps. Optional `StopFailure` yields an enum without error text. Ignore SubagentStop and mismatched native IDs unless that exact child was independently bound and granted. Do not alter displayed text or delay the terminal on bus RPC; drop on a full bounded queue. | [Claude Code hook reference](https://code.claude.com/docs/en/hooks#messagedisplay). Require documented hooks and a proven installed version. The legacy JSONL error shapes below are compatibility evidence for an isolated classifier, not a second live source or a promise that raw Claude tailing ships. |
| OpenCode local SDK session events | Use an explicitly approved existing local SDK session source. Emit committed `session.text.ended` content only after proving it belongs to a visible assistant segment on the bound session; use the pinned official wire schema to resolve identifiers or the corresponding documented message/part lookup if needed. Deduplicate event/segment identity, ignore deltas/reasoning/tools, and convert replay, missing identity or broken continuity to the explicit gap behavior. No private database reads. | [OpenCode API event reference](https://opencode.ai/docs/build/api). Require a pinned SDK/profile with this event and a proven installed host. Older legacy message-part event variants are separate adapter profiles and not silently substituted. |
| Agy existing headless NDJSON | Accept only an already authorized externally started stream with a matched `init` conversation ID. For each successful `result`, use its string `response` once per session/turn. Do not render `step_update` deltas, to avoid duplicate excerpts and tool or reasoning leakage. On an error result emit only a generic bounded category; mismatched identity, discontinuous or conflicting turn position is a gap. Do not start, resume, drive stdin to, or attach to an Agy session to obtain logs. | [Antigravity CLI streaming docs](https://antigravity.google/docs/cli/headless/#streaming-json). [Antigravity hook docs](https://antigravity.google/docs/hooks/) establish the interactive transcript location but not a verified record grammar in the supplied fork. Interactive Agy stays metadata-only until exact opted-in fixture evidence and its own profile pass. |

Delivery is **per committed response, not per token**. An example snapshot sequence for each supported build shall include at least two final outputs, duplicate delivery, user/tool/reasoning exclusion, a missing or lost stream fragment, another session's event, disable/revoke and reconnect. The UI labels the profile and limits, including Agy's headless-only content coverage. A host without a supported source still has honest metadata panes.

### Compatibility inputs and expected output

Field names below describe upstream data shapes. Names for local helpers, storage, adapters and UI components are implementation choices.

| Case | Synthetic input shape | Observable result |
| --- | --- | --- |
| PI-01 | Assistant message record, nested `message.stopReason` = `error`, `message.errorMessage` = “Service returned HTTP 429”. | One structured rate-limit event; no raw diagnostic text. |
| PI-02 | Record with `customType` = `pi-retry:retry`, followed by an assistant message with stop reason `toolUse`. | Retry increments once; recognized non-error result resets streak, does not imply work completed. |
| PI-03 | Same “429” phrase in a regular user message and a tool result. | Neither counts as an error; neither payload is projected. |
| CL-01 | Claude record with boolean `isApiErrorMessage` = true; nested string `message.content` or fallback top-level string `content` describes “network timeout”. | One network/timeout event; nested usable text wins. No diagnostic string is projected. |
| CL-02 | System record, recognized error subtype, nonblank string in `error` or `message`; test subtype fallback too. | One bounded error category, independent of chat prose. An unsupported subtype is not guessed. |
| CL-03 | A documented assistant display event alongside unrelated thinking and tool events, on a supported profile. | Only the sanitized bounded visible text can be emitted. This is a new capability, not witnessed fork parity. |

Permitted normalized types: assistant excerpt, assistant response stopped (bounded reason enum), retry, sanitized error category, and gap or unavailable metadata. Build fixtures for exact accepted record discriminators and block shapes of each supported host version. Host-profile content requires actual release evidence. Do not claim full transcript reconstruction.

### Cursor, budgets and disclosure

Position is per scoped session incarnation and source generation, in bytes for JSONL and a stable native cursor for streams. First attach and source reset start at an observed end/baseline; do not replay preexisting text. Process bytes only up to the actual count returned, allow a logical partial record to survive a read boundary, and require LF with optional CR for JSONL. A record with invalid UTF-8 or invalid JSON must not become another valid record through repair. The maximum JSONL input per session per poll and maximum physical record size are both 64 KiB; budget cursor progress across polls or expose discarded backlog, never promote a clipped record suffix. A native stream must offer equivalent independent event/byte/rate bounds. A verified exact source handle and current scope must be checked at open and fenced on every read; reject replacement, aliases and missing assertions rather than accepting a stale path. Never accept an untrusted path as source authority. Source generations fence old bytes; duplicate retries within a generation are deduplicated using source identity and record position or stable native event identity, not text. Do not silently join generations or claim gapless reconnect if evidence has been lost. Default limits are 64 KiB of input per source per poll, 64 KiB per physical record/native event, 256 KiB aggregate input per second per core instance, and 2 KiB UTF-8 of display text per excerpt. Limit sanitized queued state to 64 KiB per subscriber and 1 MiB in total, with at most 20 simultaneous content sources. Start no more than one read per second per file, schedule fairly, and hold no more than 64 KiB of raw partial input per active source. Deployments may lower these caps, not silently increase them; a slow or disconnected subscriber never backpressures bus traffic. Raw log bytes and excerpts never persist to bus state.

Default to metadata unless the operator explicitly requests excerpts for an eligible source. Allow only independently decoded visible assistant text. Never surface thinking, prompts, tool inputs/outputs, paths, environment values, model credentials, raw errors, or unknown data as fallback fields. Use length-limited, redacted text and inert rendering. Reject or suppress uncertain content and trim on valid UTF-8 boundaries. Pattern redaction cannot guarantee removal of a secret embedded in otherwise visible prose; treat opt-in excerpts as potentially sensitive, with no export or remote sharing. On revocation, cancel the reader, discard queued and retained content for the revoked scope, and clear the active view. Do not claim content already seen can be recalled.

### Compatibility evidence and non-goals

Primary internal evidence: the fork's paired health, daemon-core tests and tombstone modules, and the OpenCode adapter hook. The historical tests encode partial-line, error-looking ordinary prose and retry-reset expectations; their existence does not establish that they pass. In particular, the shrink test conditionally asserts outcomes and is not proof of shrink detection. Write unconditional acceptance cases for shrink and replacement. No archive bytes, real transcript samples, or legacy code or executable tests are needed to implement this spec.
