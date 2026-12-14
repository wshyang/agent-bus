# Extension seam ideation (feeds ticket 38)

Status: ideation, not a decision. Nothing here edits code. Vocabulary follows GLOSSARY.md (Managed Daemon, standalone, receipt, op id, principal, generation).

Facts from the code that shape every option:
- `service()` (service.ts) runs inside the daemon's executor worker thread (executor.ts) on synchronous `node:sqlite`. One `transaction(db, invoke)` wraps authorize, execute, receipt, audit. Handlers must therefore be **synchronous** inside the transaction.
- Project state is one JSON blob (`s: State`, domain.ts) that handlers mutate in place through `Context`. There is no row-level API to scope, so "a tx handle" today means "a mutable State". This is the real bypass risk.
- Table + switch + fence are three parallel lists of the same command names: `forms` (commands.ts), `execute` switch (service.ts), the managed regex and the adapter allowlist (service.ts ~447-470), `reads`, `shapes` in mcp.ts, and the CLI group list in `parse`. A registry collapses five lists into one.
- JS in one process cannot be made hostile-proof (`import "node:fs"`, `node:sqlite`, `process`). API shape only stops accidents and makes bypass reviewable. State this plainly in the decision record.

## 1. Constraints recap

Any seam must preserve:
1. Single writer: only the Managed Daemon executor (or the standalone CLI process holding the DB) writes; extensions never open the DB.
2. Identity and authorization stay in the kernel: `scope()`, binding, `who.kind` allowlists, stale-binding and host-verified checks run before any handler and cannot be skipped or widened by an extension.
3. Receipts, op ids, fingerprint, conflict check, capacity limits and audit are kernel-owned and wrap every write command, including extension commands.
4. Both modes: every extension command declares standalone/managed applicability; a fenced command is refused before the handler runs (replaces the regex).
5. Kernel is zod-only (+ node builtins); extension deps live in the extension's own package, never the kernel's.
6. Operator-only install/enable/trust; an agent session can never reach install, enable or settings through the bus.
7. Handlers are synchronous inside the transaction; no network or process spawn from inside a write tx.
8. A throwing or hanging extension must not corrupt the DB (the tx rolls back) or take down other extensions.
9. No signing (owner); trust = operator review + digest pin + owner-only dirs.
10. Phase 1 stays core coordination on macOS; the framework must be provable with one builtin and one external extension in both modes.

## 2. Seam designs

### Design A: Pi-style in-process registry, capability-scoped context, mutable state draft

Closest to Pi. Extensions are TS modules with a default-export factory; handlers get a context that exposes a **draft** of the project state with typed accessors (not the raw `State` object, not the DB).

```ts
// cleanroom/src/ext/api.ts (types only)
export const API_VERSION = 1 as const;
export interface Manifest {
  name: string;                       // "builtin:board" or "acme.deploy"
  apiVersion: typeof API_VERSION;
  kind: "builtin" | "external";
  requires?: string[];                // other extension names, load-order edges
  capabilities: Capability[];         // declared; operator sees them at enable time
}
export type Capability =
  | "state.own"                       // private namespace in State (ext:<name>)
  | "state.mail" | "state.peers:read" | "state.artifacts"
  | "events.gate" | "events.transform" | "mcp.tool" | "view";
export type Factory = (api: ExtensionApi) => void | Promise<void>; // async only at load

export interface ExtensionApi {
  readonly manifest: Manifest;
  registerCommand<A extends z.ZodType>(c: CommandDef<A>): void;
  on<E extends EventName>(e: E, h: Handler<E>): void;
  registerView(v: ViewDef): void;                // CLI group / TUI pane
  readonly log: (level: "info" | "warn", msg: string) => void;
}
export interface CommandDef<A extends z.ZodType> {
  action: string;                                // "board.pin" (namespaced; collision = load error)
  args: A;                                       // zod; replaces forms string + validate()
  access: "read" | "write";                      // replaces `reads` set and `write` derivation
  modes: { standalone: boolean; managed: boolean }; // replaces regex fence
  scopes: ("owner" | "session" | "adapter" | "view")[]; // replaces adapter allowlist
  needs?: Capability[];
  mcp?: { description: string; order: "session" };   // MCP tool derived from `args`
  cli?: { group?: string; positional?: (keyof z.infer<A>)[] };
  handler(ctx: CommandContext, args: z.infer<A>): Data; // sync, in tx
}
export interface CommandContext {
  readonly caller: { principal: string; kind: Kind; session: string; project: string };
  readonly now: number;                           // clock port (kernel-injected, monotonic-safe)
  newId(): string;                                // id port
  readonly peers: ReadonlyPeers;                  // read-only projections
  mail: MailOps;                                  // typed: send, ack, find (kernel domain.ts)
  own: Draft<unknown>;                            // ext's private State slice (only mutable thing)
  emit<E extends EventName>(e: E, p: EventPayload[E]): void; // buffered until commit
  fail(msg: string, code?: number): never;
}
// withheld: DB handle, raw State, other extensions' slices, bindings/tokens, receipt table,
// hub/revoke, fs/process (not enforced), the clock source, operator token.
export type EventName =
  | "command.before"      // gate: block a command (fail closed)
  | "command.after"       // notify
  | "mail.before_send"    // gate/transform (kind of Pi `input`)
  | "mail.committed" | "peer.registered" | "peer.stopped" | "leader.changed" // notify
  | "daemon.start" | "daemon.stop";                           // notify
```

Flow: front door (CLI / unix RPC / MCP) builds `Command`, kernel `request.parse` -> registry lookup (unknown = "unsupported operation") -> mode fence from `modes` -> `scope()` + `scopes` check -> `command.before` gates (fail closed; a throw = refuse) -> kernel opens tx, loads State, builds `CommandContext` -> handler -> kernel `result.parse`, size and capacity checks -> receipt + audit + project write -> commit -> buffered events delivered (`*.committed`, notify only, errors logged and swallowed) -> hints flushed.

Phase-1 mapping: `builtin:messaging` (send/reply/post/inbox/thread/ack/board), `builtin:trust` (block/allowlist/trust/attest*), `builtin:work` (claim/fanout/cancel/tasks/swarm), `builtin:leader` (leader, lease), `builtin:context` (packs, stage-artifact), `builtin:usage`, `builtin:model`. Kernel keeps: registration (`register/rotate/revoke/grant.*`), `whoami/peers/status/heartbeat/deregister/listen`, `recover/prune`, `trust.project`, observation hub, delivery/wait, storage, scope, receipts, audit, hints. Mail ops stay a kernel service injected as `MailOps` because messaging, work and trust all depend on `send()`.

Lifecycle: discovery `<root>/extensions/*/` (operator-owned, 0700, same UID) plus `~/.agent-bus/extensions/` (global); `<root>/extensions.json` settings: `{ "extensions": ["+builtin:board", "-builtin:work", "./local/acme", "npm:@acme/x@1.2.3#sha256:..."] }`; builtins load by default, `-builtin:x` disables, like Pi. Load order = builtins first (topological on `requires`), then settings order. `apiVersion` must equal kernel major; mismatch = skip + report. Isolation: factory and each handler wrapped in try/catch; a throwing write handler rolls back its tx and returns a coded error; N consecutive faults auto-disable the extension for the generation (`doctor` shows it). Reload: Managed Daemon reloads only on restart (new generation, per issue 11); no hot reload in phase 1. Standalone reloads naturally per process.

Trust without signing: enable/install are owner-only commands (`kind: "owner"`, not registered with `scopes` that include session, and absent from MCP); digest of the extension dir recorded in settings and rechecked at load (reuse `bin/extensions.ts` digest logic). Project-local `.agent-bus/extensions` load only after `trust.project`-style operator trust (new `project_trust` analogue, off by default). API shape: no DB, no raw State, namespaced private slice, gates fail closed, every write passes kernel authorization and receipt. Residual: any in-process code can still `import "node:fs"`. This is Pi's model too; trust = review.

| Pros | Cons / risks |
|---|---|
| Closest to owner intent and Pi mental model | Mutable `Draft` still lets a bug corrupt shared state through `MailOps` misuse |
| Smallest delta from today (handlers already take `Context`) | Authorization bypass by import is unfixable in-process |
| One registry removes five parallel lists | Handler sync-only limits extensions that want IO |
| Builtins prove the API for free | Spec section 9 amendment is large; third-party code in the daemon writer |

### Design B: Hybrid, in-process builtins plus existing out-of-process supervisor for third parties

Builtins use design A's API (trusted, shipped, digest-pinned with the release). Third-party and harness adapters stay out of process via `bin/extensions.ts` (handshake, nonce, digest approval) and may only call **public operations**, but can additionally **declare commands**: a manifest lists `{ action, argsJsonSchema, access, modes }` and the kernel registers a *proxy command* whose handler is an RPC to the child (no state access, pure computation or composition of other public ops).

```ts
export interface BuiltinFactory { (api: ExtensionApi): void }              // as design A, kernel-trusted
export interface RemoteManifest {                                          // extends today's `schema` in extensions.ts
  name: string; version: string; wire: 1; apiVersion: 1;
  kind: "pack" | "console" | "adapter" | "command-provider";
  grants: string[];
  commands?: { action: string; args: JsonSchema; access: "read" | "write"; modes: Modes }[];
  events?: EventName[];            // notify only; delivered via the existing frame channel
  files: Record<string, string>;
}
// Remote command call: kernel validates args, authorizes caller, sends {op, args, caller} to child,
// child replies with {data} and may issue public ops under ITS OWN grant; kernel never lends State.
```

Flow: same as A for builtins. For remote commands: kernel authorize -> fence -> RPC to supervisor child (timeout, frame cap 65536) -> child may call back public ops with its grant (each is its own kernel op with its own receipt) -> kernel wraps the proxy result in its own receipt for the outer op id. Gates are not allowed for remote (async, would stall the writer); notify events only.

Phase-1 mapping: same builtins as A. External proof in phase 1 = a `pack` or `command-provider` fixture through the existing supervisor. Adapters (pi/claude/opencode/agy) and `packages/web` unchanged.

Lifecycle: builtins as A (settings `+/-builtin:`); remote extensions keep today's install and approval path (`grant.adapter`/`grant.view`, digest pin, nonce) and gain the `commands` field. Reload: remote can be restarted independently of the daemon (no generation bump), a real advantage. Failure isolation is strong for remote (process boundary, timeouts); builtins are trusted.

Trust: honors spec section 9 for third parties (the spec conflict shrinks to "builtins registered through a registry", arguably no amendment beyond a note); owner's "Pi-style in-process" is only partly met. Bypass is impossible for remote by construction (only public ops), and builtins are first-party.

| Pros | Cons / risks |
|---|---|
| Real isolation for third-party code; little spec conflict | Fails the owner's stated intent (in-process third-party like Pi) |
| Reuses `bin/extensions.ts`, grants, digest approval already built | Two extension kinds, two APIs, two docs: double the surface to keep honest |
| Reload without daemon restart for remote | Remote commands cannot do multi-step atomic state edits; round-trip latency |
| Cheap to prove in both modes | Gates/transforms impossible for third parties, so Pi-style event power is lost |

### Design C: Effect-returning handlers over a read-only snapshot ("functional core"), one handler contract with two hosts

Handlers are **pure functions** from `(readonly snapshot, args, caller, ports)` to `{ data, effects }`. The kernel owns all mutation: it validates each effect against the caller's authority and applies it with its own typed ops, inside the one transaction. The same contract runs in-process (builtins and trusted externals) or, later, in a worker thread / child process, because inputs and outputs are plain JSON.

```ts
export interface Ext { name: string; apiVersion: 1; commands: CommandDef[]; events?: EventHooks; views?: ViewDef[] }
export type Factory = (api: { log: Log; manifest: Manifest }) => Ext;       // data, not imperative registration

export interface CommandDef<A extends z.ZodType = z.ZodType> {
  action: string; args: A; access: "read" | "write";
  modes: Modes; scopes: Kind[]; mcp?: McpMeta; cli?: CliMeta;
  run(i: Input<z.infer<A>>): Outcome;               // pure, sync, no I/O
}
export interface Input<T> {
  args: T; caller: Caller; now: number; rand: string;      // clock and id ports are inputs, so handlers are deterministic
  view: Snapshot;                                          // deep-frozen, redacted: peers w/o pid/start, mail the caller may read, ext's own slice
}
export interface Outcome { data: Data; effects: Effect[] }
export type Effect =                                       // closed union, kernel-implemented
  | { t: "mail.send"; msg: NewMail }                       // kernel runs send(): allowlist/block/trust checks stay in kernel
  | { t: "mail.ack"; id: string }
  | { t: "own.set"; path: string[]; value: Json }          // private slice only
  | { t: "peer.flag"; session: string; field: "paused" | "listen"; value: boolean } // whitelisted fields only
  | { t: "artifact.put"; kind: string; body: string }
  | { t: "emit"; event: EventName; payload: Json };
export interface EventHooks {                              // typed per kind
  gate?: Partial<Record<GateEvent, (e: Payload) => { allow: true } | { allow: false; reason: string }>>;
  transform?: Partial<Record<TransformEvent, (e: Payload) => Payload>>;
  notify?: Partial<Record<NotifyEvent, (e: Payload) => void>>;
}
```

Flow: front door -> `request.parse` -> registry -> fence -> `scope()` -> gate hooks (fail closed) -> kernel builds frozen snapshot -> `run()` -> kernel validates `Outcome` (zod over `Effect` union, per-effect authority from `caller.kind` and manifest capabilities) -> kernel applies effects through `domain.ts` ops -> receipt + audit + write -> commit -> notify events. If any effect is rejected the whole tx rolls back (nothing partial).

Phase-1 mapping: builtins become `Ext` objects; most of `domain.ts`/`work.ts` stays kernel *library* code that builtin handlers call through effects, so migration is mostly moving the `case` bodies into `run()` and replacing `s.x.push(...)` with effects. Heavy stateful features (swarm, tasks, claims, leases) need their own slice plus read access to mail/peers; this is where C is awkward (many effect kinds), so some builtins may hold a "privileged builtin" flag and receive a `Draft` as in A. That escape hatch should be a named, kernel-only capability, not available to externals.

Lifecycle: identical settings/discovery/`+/-builtin:` scheme as A. Because the contract is serializable, the host is a policy knob: `host: "inproc" | "worker"` per extension (worker_threads, same executor model already used). Reload on generation change. Isolation: pure handlers cannot hold state or do I/O by contract (not enforced in-process; enforced if hosted in a worker with no fs permissions via `--permission`).

Trust: strongest shape. No mutation handle exists to misuse, authority is checked per effect, receipt/fingerprint see the full effect list (auditable: audit row can record effect kinds). Third-party code can run in a Node permission-model worker (`--permission` without fs/net) and become near-sandboxed, which A cannot offer.

| Pros | Cons / risks |
|---|---|
| Best bypass resistance; effects are auditable and replay-testable | Largest refactor: today's handlers mutate `s` freely |
| Deterministic handlers (clock/id are inputs) fit tests and receipts | Closed `Effect` union becomes the real API and a bottleneck for extension authors |
| Same contract can host in-process now, worker later, closing spec section 9 gap in phases | Less Pi-like (Pi hands out a rich imperative API); owner may find it restrictive |
| Fits the repo's immutability rule | Complex features need the privileged escape hatch, weakening the story |

## 3. Migration sketch (order keeps tests green; no edits made here)

1. **Registry shell, no behavior change.** New `cleanroom/src/registry.ts` holding `CommandDef` records. Generate `forms`, `reads` and the CLI group list (`parse` in commands.ts) from it; keep exporting `forms`/`reads`/`validate` as derived values so `parse`, `bin/extensions.ts`, `bin/bus.ts` and tests are untouched. Existing `forms` strings become the arg order; zod schemas can start as `z.strictObject` of `z.string()` equal to today's checks.
2. **Handler map.** In service.ts replace the two `switch` blocks in `execute` by `registry.get(k).handler(ctx)`; the bodies move to `cleanroom/src/builtin/{kernel,messaging,trust,context,leader}.ts` unchanged (copy, then delete cases). `provision` stays kernel. `work.ts` becomes `builtin/work.ts` (it already has its own dispatch). Tests: the existing service/CLI tests must pass byte-identically at each step.
3. **Mode and scope rules as data.** Replace the regex at service.ts ~447 by each def's `modes`, and the adapter allowlist (~455) by `scopes`; add a one-time test that the derived managed-fenced set equals today's regex set (claim, release-claim, fanout, cancel, swarm.*, tasks.*, lease.*, leader.*, model.*, queue: sends) so issue 03/19 decisions can later flip flags without touching service.ts. The `queue:` check on `send` becomes a per-command `preflight` or a `mail.before_send` gate.
4. **MCP from registry.** mcp.ts: delete the hand `shapes` and `z.enum([...])`; build `tools/list` from defs with `mcp` metadata via `z.toJSONSchema(def.args)`; `op` required on writes (issue 20). Keeps the 4 current tools green, then issue 20's ~17 tools are flags, not code.
5. **Events.** Add a small `events.ts` bus (notify first); emit from the kernel at commit (`mail.committed`, `peer.registered`, `leader.changed`); then gate/transform kinds with fail-closed semantics and tests.
6. **Loader.** New `cleanroom/src/ext/load.ts`: read `<root>/extensions.json`, resolve `builtin:` / path, verify digest (reuse `digest`/`hash`/`modeOk`/`uidOk` from common.ts and the dir-inspection from bin/extensions.ts), `apiVersion` check, call factories in order, isolate errors. Executor.ts calls it once at worker start (daemon) and bin/bus.ts calls it for standalone before `service`.
7. **Narrow the context.** Replace `Context.s` exposure with the chosen API (A: draft; C: snapshot + effects) one builtin at a time, smallest first (`builtin:context`, then `usage`, `trust`, `messaging`, last `work`). Add the first external fixture extension under `cleanroom/tests/fixtures/ext-hello/` after step 6.
8. **Out-of-process path.** Leave `bin/extensions.ts` and `adapters/*`, `packages/web` as is. If design B or C-worker is chosen, add `commands` to the `schema` in extensions.ts as a later slice.
9. **Spec/docs.** Amend Agent-Bus-TypeScript-SPEC.md section 9 and add a decision record (ticket 38 output), then CLI.md/DESIGN.md updates; not a code step but a gate before step 6 ships.

Both-modes proof: step 7 fixture registered with `modes: both`, exercised by the existing standalone-vs-managed test harness; one `modes: standalone-only` command asserts the managed refusal path.

## 4. Weighted comparison

Weights sum to 1.0. Scores 1-5 (5 best).

| Criterion | W | A in-proc draft | B hybrid | C effects |
|---|---|---|---|---|
| Fits owner intent (Pi-style in-process, builtin: toggles) | 0.20 | 5 | 3 | 4 |
| Kernel invariants (single writer, authz, receipts) hard to bypass | 0.20 | 2 | 4 | 5 |
| Migration cost and test continuity | 0.15 | 4 | 4 | 2 |
| Extension author power / ergonomics | 0.15 | 5 | 3 | 3 |
| Failure isolation | 0.10 | 2 | 4 | 4 |
| Spec-conflict size (section 9 amendment) | 0.05 | 2 | 4 | 3 |
| Phase-1 proof effort (1 builtin + 1 external, both modes) | 0.10 | 4 | 4 | 3 |
| Future-proofing (worker/sandbox hosting later) | 0.05 | 2 | 3 | 5 |
| **Weighted total** | 1.00 | **3.55** | **3.60** | **3.65** |

Totals: A 3.55, B 3.60, C 3.65. The spread is small, so the pick is a judgement on risk, not a runaway.

### Recommendation: A's surface with C's discipline, shipped in two steps ("A-narrow, C-ready")

Not a fourth design: use A's imperative `ExtensionApi` and registry (what owners and extension authors expect from Pi), but constrain the handler context the C way from day one:
- Handlers get a **read-only frozen snapshot** plus **typed write ops** (`MailOps`, `own` slice setter), never the raw `State`; clock and id are injected ports. This is C's input contract with A's call style (ops are called, and the kernel records them as the effect list, so the audit/receipt and rollback story matches C).
- Registry, `modes`, `scopes`, `access`, zod `args`, MCP and CLI derived from the def, as in A and B.
- Events: notify and fail-closed gate in phase 1; transform deferred until a real consumer exists (YAGNI).
- Builtins are in-process; externals are in-process behind operator enable plus digest pin (owner intent), with `host: "worker"` reserved in the manifest for later without API change. Keep `bin/extensions.ts` untouched for adapters and the web console (both kinds supported, per ticket decision 5).
- Deciding reasons: (1) matches owner intent while the typed-op context removes the one real structural hazard (mutable `State` shared with all extensions); (2) migration is incremental and reuses today's `Context`, unlike full C; (3) B alone would not satisfy the owner and creates two APIs; (4) the manifest leaves a door to worker-hosting if the owner later wants real isolation.

OWNER-JUDGEMENT items:
- OJ1: in-process third-party code in the Managed Daemon writer is the owner's override of spec section 9; only the owner can accept that an extension can read the daemon's secrets/DB by import (API shape is a guardrail, not a sandbox).
- OJ2: whether third-party externals may register **write** commands in phase 1, or only builtins plus read-only/view externals first.
- OJ3: whether gates are available to externals (a gate can deny mail for the whole project) or builtin-only.
- OJ4: whether project-local extensions exist in phase 1 at all (an extra trust surface); recommendation: no, global operator dir only, add later with a project-trust gate.
- OJ5: whether some builtins keep a privileged mutable draft (escape hatch) during migration.

## 5. Open questions for ticket 38's grilling

1. Kernel boundary: is `send()`/delivery (mail ops, allowlist, block, trust checks) kernel or `builtin:messaging`? Trust and work both depend on it, so splitting it makes trust a gate on messaging rather than a peer.
2. Are `register/rotate/revoke/grant.*` kernel-only forever? (Recommended yes: they mint authority.)
3. May extensions add fields to a peer or project state, and if so how are they migrated or dropped when disabled (the `State` zod is strict)? Private `ext:<name>` slice with retained-but-ignored data on disable?
4. Does disabling a builtin remove its commands from MCP, CLI help and the adapter allowlists, and what happens to receipts for those ops after disable (replay returns stored result)?
5. Standalone: does each CLI invocation load all enabled extensions (cold start cost, node:sqlite open) or is there a cache? What is the startup budget?
6. Extension-registered commands vs the managed fence: who sets the default for a new write command in managed mode (issue 03 says managed workflow is fenced), and can an extension declare itself managed-safe?
7. Events: which are gateable in phase 1? Is `mail.before_send` gate worth the risk, given it can block escalations? Fail-closed policy for a gate that throws: refuse the op or skip the gate for notify-class safety messages?
8. Dependencies: may external extensions bring npm deps (loaded from their own `node_modules`), and does `npm:` install happen only as an operator command with `--ignore-scripts`? Digest-pin the whole tree or just the entry?
9. Update/rollback/uninstall channel (map Not-yet-specified item): keep previous dir + digest, `extensions.json` revision history?
10. Generations: does an extension enable/disable require a daemon restart (new generation, revoking leases per issue 11), or may read-only extensions reload live?
11. Agent exposure: if an extension registers an MCP tool, which scopes may see it (session only, per issue 20)? Must any extension tool be explicitly opted in by the operator, separate from enabling the extension?
12. Harness adapters and the web console: stay out-of-process permanently, or migrate to in-process views later? What does `view` mean for the Ink TUI package (contributed panes) versus the web console?
13. Test proof shape: where does the external fixture live, and does the phase-1 gate require a failing-extension fixture (throws in handler, throws in gate, bad apiVersion, digest mismatch) in both modes?
14. Spec amendment wording: keep section 9 "public operations only" as the rule for the out-of-process kinds and add a new in-process section, or retire section 9?
