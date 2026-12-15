# Design: phase-1 core extension kernel

See proposal.md for the motivation and scope. Specs: `specs/command-registry`, `specs/extension-framework`, `specs/harness-extensions`, `specs/adapter-extensions`.

Status: drafted on ticket 38's givens OJ1-OJ5 and the ideation's "A-narrow, C-ready" recommendation (`.scratch/cleanroom-parity/assets/extension-seam-ideation.md` section 4). Items marked **(proposed)** go beyond those givens and need ticket 38's grilling or the owner to confirm. Items marked **(pending NN)** wait on an open ticket.

## Context

Facts from today's clean-room code that shape the seam:

- `service()` (`src/service.ts:432-635`) runs synchronous `node:sqlite`. In managed mode it runs inside the executor worker thread (`src/executor.ts:16-24`). In standalone mode it runs inside the CLI process (`bin/bus.ts:87-96`). One `transaction(db, invoke)` (`src/service.ts:622`) wraps authorize, execute, receipt and audit. Handlers must therefore be synchronous.
- Project state is one JSON blob per project (`State`, `src/domain.ts:141-160`) that handlers mutate in place through `Context.s` (`src/domain.ts:171-180`). There is no row API to scope. The mutable `State` is the real bypass hazard.
- Five parallel lists of the same command names exist:
  - `forms`, `reads` and `validate` (`src/commands.ts:2-100`), plus the CLI group list in `parse` (`src/commands.ts:139-158`).
  - The `execute` switch (`src/service.ts:196-407`), which falls through to `work()` (`src/work.ts:34`).
  - The managed regex (`src/service.ts:447-452`).
  - The view and adapter allowlists (`src/service.ts:455-470`).
  - The MCP `shapes` and tool enum (`src/mcp.ts:5-17,85`).
  - The supervisor's grant strings (`bin/extensions.ts:61-67,283`) are a sixth, per package kind.
- Out-of-process packages already exist. `bin/extensions.ts` stages digest-pinned 0400/0500 dirs, checks the manifest and runtime, and runs a nonce handshake. `adapters/sdk/*` is the host-side SDK, and `packages/{pi,claude,opencode,agy,web,handoff-kit}` are the packages.
- In JavaScript, one process cannot be made hostile-proof. Any module can `import "node:fs"`, `node:sqlite` or `process`. The API shape stops accidents and makes a bypass reviewable. It does not stop malice (OJ1, accepted by the owner).

## Goals / Non-Goals

**Goals:**
- One registry, from which every front door, the fence and the allowlists derive. Checkpoint 1 changes no behaviour.
- A Pi-shaped `ExtensionApi` whose handler context has no mutable `State` and no DB handle, and whose write operations are typed, validated and applied directly to the kernel transaction draft (no separate effect log is built or retained).
- Builtins and one external fixture loaded in tests in both modes, with failure isolation proven by fixtures.
- Phase-1 features (managed unfence, identity, delivery, MCP, packs, harness, TUI dump-frame) land on the seam.

**Non-Goals:**
- Hostile-code isolation. The `host: "worker"` manifest value is reserved and refused, not built.
- Project-local extensions (OJ4), signing (owner), npm/git sources and fetch (zero network), uninstall, update and rollback channels.
- External gates, transforms, views or MCP tools. Live reload without a daemon restart. Auto-quarantine after repeated faults (YAGNI: a faulting handler only refuses its own calls).

## Decisions

### D1. Kernel boundary

Kernel (not extensible, cannot be disabled):

| Area | Today | Notes |
|---|---|---|
| Storage, transactions, single writer | `storage.ts`, `executor.ts`, `service.ts:622` | Extensions never open the DB |
| Generations, monotonic time | ticket 11 (checkpoint 2) | Restart = new generation |
| Identity and attestation | `domain.ts:181-190` `verified/live`, ticket 13 helper, `attest.mint` | **(proposed)** `attest.mint` stays kernel because it mints proof authority. The ideation put it in `builtin:trust`. |
| Authorization | `scope()` `service.ts:43`, stale-binding check `service.ts:478-487` | Runs before any extension code |
| Receipts, op ids, fingerprint, capacity, audit | `service.ts:487-618` | Wraps every write, extension writes included |
| Provisioning | `provision()` `service.ts:69` (`register rotate revoke grant.view grant.adapter view.revoke`) | Mints authority |
| Session lifecycle and reads | `whoami heartbeat deregister listen quota.* peers status monitor watch archive escalations trust.project` | |
| Recovery | `recover prune` | |
| Observation channel | `observe content demand publish projection signal` (`observation.ts`) | Out-of-process supervisor protocol |
| Delivery | `wait`, hint flush (`service.ts:409-431`), ticket 14 | |
| Mail service | `send ack findMail read permitted` (`domain.ts:218-433`) | Exposed to extensions only as `MailOps`. Allowlist, block and trust enforcement stay here. |
| Extension registry and loader | new | |

Alternatives: (a) messaging as a builtin that owns `send()`. Rejected because trust and work both depend on send, so trust would become a gate on messaging (ideation Q1). Disabling it would also disable enforcement. (b) A minimal kernel without the observation channel. Rejected because the supervisor protocol depends on it.

### D2. Command registry (`specs/command-registry`)

```ts
// src/registry.ts (types only)
import type { z } from "zod";
export type Kind = "owner" | "session" | "adapter" | "view";
export type Access = "read" | "write";
export type ScopeGrant = "full" | "read-form";   // read-form: allowed only when access(args) === "read"
export interface Modes {
  standalone: boolean;
  managed: boolean | ((args: Args) => boolean);  // predicate covers today's `to=queue:` refusal
}
export type Args = Readonly<Record<string, string>>;
export interface CommandDef<A extends z.ZodType<Args> = z.ZodType<Args>> {
  action: string;                       // "send", "lease.acquire", external: "<ext>.<verb>"
  owner: string;                        // "kernel" | "builtin:messaging" | "<ext name>"
  args: A;                              // zod strictObject; replaces forms string + validate()
  positional: readonly string[];        // CLI positional order (today's forms order)
  flags?: readonly string[];            // boolean "true"-only options (today: allow-offline auto-ack nested tui)
  internal?: readonly string[];         // never a CLI flag (today: tokenHash proofHash)
  access: Access | ((args: Args) => Access);   // inbox: auto-ack=true -> write
  modes: Modes;
  scopes: Partial<Record<Kind, ScopeGrant>>;
  mcp?: { tool?: string; description: string }; // tool defaults to action with dots -> underscores
  cli?: { group?: string; summary?: string };   // group defaults to the action prefix before "."
  handler(ctx: CommandContext, args: z.infer<A>): Data;   // sync; a thenable return = extension fault
}
export interface Registry {
  get(action: string): CommandDef | undefined;
  all(): readonly CommandDef[];         // frozen after load
  forms(): Record<string, string>;      // derived, for legacy callers
  reads(): ReadonlySet<string>;
  fenced(mode: "standalone" | "managed", args?: Args): ReadonlySet<string>;
  allowed(kind: Kind): ReadonlySet<string>;
  catalogue(kind: Kind): CatalogueEntry[]; // JSON-safe: action, JSON Schema, positional, flags, access, modes, mcp
}
```

What derives from it:

- **CLI** `parse` uses `positional`, `flags`, `internal` and `cli.group`. The group list in `parse` becomes `new Set(all().map(d => d.action.split(".")[0]))` for dotted actions. Front-door-only commands (`init repair daemon.start daemon.status mcp`, and `extensions.*` from D7) stay in a small local table in `bin/bus.ts`.
- **Validation**: `def.args.parse(cmd.args)` replaces `validate()`. The unknown-action message is still "unsupported operation or disabled profile".
- **Read/write**: `access` replaces `reads` and the auto-ack derivation at `service.ts:444`.
- **Mode fence**: `modes` replaces the regex. A refusal reads "managed workflow disabled" or "standalone only" and happens before scope and handler.
- **Scope allowlists**: `scopes` replaces `who.kind === "view"`/`"adapter"` lists. Adapter `inbox` is `read-form` (today's `!a["auto-ack"]`).
- **MCP**: `tools/list` comes from `mcp`-flagged defs that the caller's kind may call, with `inputSchema = z.toJSONSchema(transportShape)` — the preserved transport schema built from the transport contract (`src/mcp.ts`), not raw `z.toJSONSchema(def.args)` — and annotations from `access`. Building that shape checks every contract field except the transport-only `op` exists in `def.args`; for legacy actions `assertLegacyCompat` then guards the generated transport schema and the domain schema (`z.toJSONSchema(def.args)`) against `legacyFrozen` (exact required set, identical frozen-field properties and primitive types, new fields only as optional additions). Writes need an explicit `op` (ticket 20).
- **Supervisor**: `bin/extensions.ts` validates frames through the registry, and the package grant is intersected with `allowed("adapter")`/`allowed("view")`.

Checkpoint 1 defaults: every arg schema is `z.strictObject` of optional non-empty strings plus `z.literal("true")` flags, the same checks as `validate()` (`commands.ts:87-100`). Typed coercion comes later, per command.

Managed front doors without the extension code: in managed mode the CLI client and the MCP relay do not load extensions. They build the catalogue statically from kernel and builtin defs (first-party code in the release). For external actions they ask the daemon through a kernel read command `describe`, which returns `catalogue(caller.kind)` **(proposed)**. Alternatives: (a) the client loads every extension. Rejected because it runs third-party code in every short-lived client and needs extension trust on the client side. (b) The wire carries raw positionals and the daemon maps them. Rejected because it changes the `command` wire schema (`common.ts:62`) and moves CLI error text into the daemon.

Collisions: a duplicate `action` is a load error for the later extension, whose registrations are all dropped. External actions must be prefixed `<ext name>.` and cannot shadow kernel or builtin actions. Builtins may own unprefixed names, which keeps today's CLI.

Disabled owner: if a builtin is disabled, its actions are absent from the registry. CLI, MCP, the allowlists and `describe` drop them, and a call reads "unsupported operation or disabled profile", including a retry of a committed op. Stored receipts are kept and replay again after re-enable **(proposed)**. Alternative: replay receipts before the registry lookup. Rejected because it returns results for a capability the operator turned off.

### D3. ExtensionApi and the handler context (`specs/extension-framework`)

```ts
// src/ext/api.ts (types only; published as the extension authoring surface)
export const API_VERSION = 1 as const;
export type Capability =
  | "state.own" | "mail.send" | "mail.read" | "peers.read"          // external-grantable
  | "core.write" | "events.gate" | "view" | "privileged";            // builtin-only
export interface Manifest {                 // extension.json
  name: string;                             // "builtin:work" | "acme.audit" (name regex, no "builtin:" for externals)
  version: string;
  apiVersion: typeof API_VERSION;
  kind: "builtin" | "external";
  host: "inproc" | "worker";                // "worker" reserved: refused in phase 1
  entry: string;                            // relative module path, default-export Factory
  requires?: readonly string[];             // load-order edges
  capabilities: readonly Capability[];      // shown to the operator at enable; ctx omits undeclared ops
  files: Readonly<Record<string, string>>;  // relative path -> sha256 (externals; builtins pinned by release SHA256SUMS)
}
export type Factory = (api: ExtensionApi) => void | Promise<void>;  // async only at load; cooperative registration timeout only — deadline checked at yield/registration points, blocking factory not preempted, module import/eval not covered (see D6)
export interface ExtensionApi {
  readonly manifest: Manifest;
  readonly mode: "standalone" | "managed";
  readonly z: typeof import("zod").z;      // kernel's zod instance; externals add no zod dependency
  registerCommand<A extends z.ZodType<Args>>(def: Omit<CommandDef<A>, "owner">): void;
  on<E extends NotifyEvent>(event: E, h: (p: Readonly<NotifyPayload[E]>, log: Log) => void): void;
  gate<E extends GateEvent>(event: E, h: (p: Readonly<GatePayload[E]>) => GateVerdict): void; // builtin-only
  registerView(def: ViewDef): void;        // builtin-only in phase 1
  readonly log: Log;
}   // every register*/on/gate call after the factory settles throws; the registry is frozen

export interface Caller {
  readonly principal: string; readonly kind: Kind; readonly project: string;
  readonly session: string;               // "" for owner/view
  readonly verified: boolean;             // kernel identity result; never settable by an extension
}
export interface CommandContext<Own = unknown> {
  readonly caller: Caller;
  readonly mode: "standalone" | "managed";
  readonly clock: { readonly now: number; readonly mono: number };  // injected port, one value per request
  newId(): string;                        // injected id port (deterministic in tests)
  readonly view: Snapshot;                // deep-frozen, redacted
  readonly mail?: MailOps;                // "mail.send" / "mail.read"
  readonly own?: OwnState<Own>;           // "state.own": ext:<name> slice of this project
  readonly core?: CoreOps;                // "core.write": builtin-only typed ops
  readonly privileged?: PrivilegedDraft;  // OJ5 escape hatch: builtin-only, removed before phase-1 exit
  emit<E extends NotifyEvent>(event: E, payload: NotifyPayload[E]): void;  // buffered until commit
  fail(message: string, code?: number): never;
}
export interface MailOps {                // kernel mail service; sender is always the caller
  send(m: { to: string; body: string; subject?: string; kind?: string; priority?: string; artifact?: string }): { id: string };
  reply(id: string, m: { body: string; subject?: string; kind?: string }): { id: string };
  ack(id: string): void;
  find(q: { id?: string; thread?: string; offset?: number; limit?: number }): readonly MailView[];   // caller-visible only
}
export interface OwnState<T> {
  get(): T | undefined;
  set(next: T): void;                     // whole-value replace, JSON only, size-capped, applied to the transaction draft (no effect log)
}
export interface CoreOps {                // builtin-only; each call is validated and applied to the transaction draft
  section<K extends OwnedSection>(k: K): { get(): Readonly<State[K]>; set(next: State[K]): void }; // only sections the builtin owns
  peers: { setFlags(session: string, f: Partial<Pick<Peer, "paused" | "busy" | "listen">>): void;
           setLists(session: string, l: Partial<Pick<Peer, "block" | "allow" | "trust" | "deny">>): void };
  claims: { claim(id: string, until: number): void; release(id: string): void; cancel(id: string): void };
  hint(target: string, ref: string): void;
}
export type GateEvent = "command.before" | "mail.before_send";
export type NotifyEvent =
  | "command.committed" | "mail.committed" | "peer.registered" | "peer.stopped"
  | "leader.changed" | "daemon.start" | "daemon.stop";
export type GateVerdict = { allow: true } | { allow: false; reason: string };
export interface ViewDef {                // pure; front-door side; ticket 22 determinism
  name: string;                           // "board" | "artifacts" | "locks"
  reads: readonly string[];               // read actions forming one snapshot (pending 31)
  render(s: ViewSnapshot, ui: ViewState, w: number, h: number): readonly string[]; // exactly h lines of w cells
}
```

What the kernel withholds from every extension: the DB handle, the raw `State`, other extensions' slices, bindings, tokens and token hashes, receipt, pledge and hint tables (except `core.hint` for builtins), `hub.revoke`, provisioning, the operator token, the clock and id sources, and the ability to choose `from` on mail. Externals also never get `core`, `privileged`, gates or views (OJ2, OJ3). None of this is enforced against `import` (OJ1).

Snapshot redaction: externals see the caller's own peer row, a peer summary (`id alias role vendor listen live`) and only mail that the caller may read, which is the same rule as `read()`/`findMail()`. Peers carry no `pid`, `start`, `grant`, `inc`, `adapter` or `observation`. Builtins see the full read-only project snapshot because they implement board, status and work.

Write application (no effect recording): every write op (`mail.*`, `own.set`, `core.*`) is validated against the caller and the manifest capabilities and then applied directly to the kernel's private working copy inside the service transaction. No per-op effect list or log is built or retained — the transaction draft itself is the record until commit or rollback, and a rejected op marks the context failed so the loader wrapper rolls the whole transaction back. Any rejected op or handler throw rolls the whole transaction back, so nothing is partial. Receipts and the fingerprint are unchanged. The audit row keeps today's columns, and the owning extension is identified by the action (externals are prefixed). There is therefore no effect list for a later `host: "worker"` to return as data; that reserved host would need its own op capture if it is ever built.

Section ownership for `core.section` (builtin-only):

| Section | Owner |
|---|---|
| `leases` `lead` `epoch` `expires` `checkpoint` | `builtin:leader` |
| `tasks` `run` `verifier` `request` | `builtin:work` |
| `usage` | `builtin:usage` |
| `artifacts` `proofs` | `builtin:context` |

Peers and messages stay kernel-owned and change only through `mail`, `core.peers` and `core.claims`. `trust` (project) is changed by `trust.project`, which is kernel.

Alternatives: full design A (a mutable `Draft` of shared state) was rejected because it keeps the one structural hazard. Full design C (pure handlers returning a closed `Effect` union) was rejected for phase 1 because of migration cost and author ergonomics. D3 is A's call style with C's input and output discipline. Design B (externals out-of-process only) fails the owner's in-process intent.

### D4. Events and gates

- **Notify**, all kinds. Handlers run after commit, outside the transaction, synchronously, in extension load order and then registration order. Payloads are frozen. A throw is logged with the extension name and swallowed, and the commit stands. Notify handlers get no write ops in phase 1 (no re-entrant writes). In standalone, events reach only the extensions loaded in the writing CLI process. `daemon.start`/`daemon.stop` fire only in managed mode.
- **Gate**, builtin-only (OJ3). Gates run synchronously inside the transaction. `command.before` runs after the fence, scope and binding checks and before the handler. `mail.before_send` runs inside `MailOps.send`/`reply` and the kernel's own sends (fanout, swarm), after the kernel's allowlist, block and trust checks. Gates cannot loosen kernel checks. A throw, a thenable or a malformed verdict counts as `allow: false` (fail closed). A denial refuses the command with the gate's reason and rolls back, and no receipt is stored, as for any refused write today. A gate registered by an external is a load error.
- Transforms are deferred until a consumer exists (ideation section 4).
- **(proposed)** No production builtin needs a gate in phase 1. The machinery ships with a test-fixture builtin as its consumer. Alternative: defer gates until a consumer exists, as was done for transforms. See Open Questions.

### D5. Manifest, discovery, settings

- **Manifest** `extension.json` (D3 `Manifest`). This file and schema are distinct from the supervisor's `manifest.json` (`bin/extensions.ts:37-48`, `kind: pack|console|adapter`, `wire: 1`), which is unchanged.
- **Builtins** live in `src/builtin/<name>.ts` with a static manifest and are covered by the release `SHA256SUMS`. `kind: "builtin"` is accepted only from the release tree. A dir that claims `builtin` is refused.
- **Discovery** (OJ4): only the global operator dir. **(proposed)** `$AGENT_BUS_TS_HOME` (default `~/.agent-bus-ts`), 0700 and same UID, holding `extensions/<name>/<sha256>/` (staged 0500 dirs with 0400 files, as `bin/extensions.ts:95-110` does) and `settings.json` (0600). Never `<project>/.agent-bus`, and never the bus root. Alternatives: (a) under the bus root `/tmp/agent-bus-ts-<uid>` (ticket 12 pinned root). Rejected because macOS cleans `/tmp`, and installed code should outlive a root reset. (b) Per project. Ruled out by OJ4.
- **Settings**, mirroring Pi `settings.md`: `{ "extensions": ["-builtin:usage", "+builtin:views", "acme.audit@<sha256>"] }`. Builtins load by default, `-builtin:<name>` disables one, and `+builtin:<name>` enables one explicitly. An external loads only if it is listed with a digest that matches its staged dir, and the digest is rechecked at every load. An unknown name, a missing dir or a mismatch skips that entry and is reported. It is never fatal to the kernel. `--no-extensions` (front door) loads the kernel only and is used by tests and recovery.
- **Dependencies (proposed):** externals are flat, self-contained files (bundled `.js`/`.ts`/`.json`/`.md` within the staging caps). They import types from the API and get `zod` through `api.z`. Vendored `node_modules` trees are phase 2+ with the distribution channel. Install scripts never run.

### D6. Load order and failure isolation

1. Kernel defs register first.
2. Enabled builtins register in a fixed release order, topologically sorted on `requires`.
3. Externals register in settings order, topologically sorted on `requires`. An extension whose `requires` is missing or failed is skipped.
4. Each factory runs under a staged registrar with a cooperative registration timeout only (named constant; `Promise.race` in `src/ext/load.ts`): the deadline timer can fire only when the factory yields to the event loop, and once it has fired `settled` refuses registration at the registration points. A yielding async factory that outlives the deadline is dropped and reported, its staged registrations are discarded, late registration throws, and the orphaned promise's eventual rejection is observed by the race (no unhandled rejection); otherwise (throw) the whole extension is likewise dropped and reported, and its dependents are skipped. A factory that blocks the event loop without yielding is NOT preempted: the timer cannot fire, startup stalls, and it may still register after exceeding the deadline in wall-clock terms. The staged entry module import/evaluation preceding the factory call is not covered at all — the staged file-size cap bounds bytes, not evaluation time.
5. `apiVersion !== API_VERSION`, `host: "worker"`, an undeclared capability use (for example `gate` without `events.gate`), or a builtin-only capability on an external all mean the extension is skipped and reported.
6. The registry is frozen.

At run time:
- A handler throw or thenable refuses the call with an extension-fault error naming the extension, rolls back, and stores no receipt. Other commands are unaffected.
- A notify throw is logged.
- A gate throw denies the call.
- A synchronous infinite loop cannot be contained in-process. It stalls the Managed Daemon writer (accepted under OJ1; `host: "worker"` is the future fix). Wire client timeouts (`wire.ts`) keep clients from hanging forever.

Load status (loaded, skipped and the reason, apiVersion, digest, capabilities) is visible through the kernel read `extensions.status`, which owner scope only can call and which is never on MCP.

### D7. Trust and operator-only control

- The local front-door group `bus extensions list|inspect|stage|enable|disable` edits only `$AGENT_BUS_TS_HOME`. It requires an operator (owner-kind) profile and refuses session, adapter and view profiles. It is not a registry command, so no RPC, MCP or supervisor path reaches it.
- Same-UID limit, stated plainly: a same-UID shell is the operator by OS definition. The operator-profile requirement raises the bar for agent sessions and keeps the bus itself from ever relaying an enable.
- `inspect` prints the digest, the capabilities and the warning "Trusted local code only. Runs inside the bus writer with your user's permissions. No isolation." (extends `bin/extensions.ts:93`).
- There is no signing (owner). Trust = operator review + digest pin + owner-only dirs.

### D8. Reload

- **Managed:** extensions load once when the executor worker starts. Settings changes take effect at the next daemon start, which is a new generation per ticket 11 (leases revoked, claims recovery-required). `extensions enable/disable` prints that consequence. Live reload is phase 2+. Alternative: restart only the executor worker without a generation bump. Rejected for phase 1 because it breaks the ticket 11 invariant that the writer identity equals the generation.
- **Standalone:** each CLI process loads the current settings, so reload is natural. The cost is cold start per invocation. **(proposed)** Phase 1 accepts eager loading. The startup budget is a named-constant exit check that ticket 25 fixes (see Open Questions). Alternative: manifest-declared actions enabling lazy import (the earlier port design `typescript-port-and-plugins` section 6.3). Deferred, because the registry must be complete for parse, help and the allowlists.

### D9. Request flow per front door

```
CLI standalone   argv -> load settings+extensions -> registry.parse -> Command
                 -> service(store, request)                                  [in-process writer]
CLI managed      argv -> static catalogue (+ describe for externals) -> Command
                 -> wire.rpc (65536 frame) -> daemon -> executor worker -> service()
MCP (both)       stdio JSON-RPC -> tools/list = catalogue(session) with mcp flag
                 -> tools/call -> Command (op required on writes) -> call() (rpc | service)
Supervisor child framed IPC -> registry validate -> grant ∩ allowed(adapter|view) -> wire.rpc

service():  request.parse -> registry.get (unknown => "unsupported operation or disabled profile")
  -> def.args.parse -> modes fence -> scope() + def.scopes[kind] (+ read-form check)
  -> binding/stale check (kernel; pending 36) -> [write] receipt replay / conflict / capacity
  -> gate command.before (builtins) -> handler(ctx) -> ops validated+applied to working copy
  -> result.parse + size cap -> [write] project body cap, project write, receipt, audit -> COMMIT
  -> notify events (buffered emits, then kernel events) -> hint flush -> reply
```

Today's ordering differs in one place: the fence runs before `scope()` (`service.ts:447-453`). The registry keeps that order, so error precedence is unchanged at checkpoint 1.

### D10. Built-in extension map (phase 1)

| Extension | Commands | Capabilities | Checkpoint touch |
|---|---|---|---|
| kernel | `register rotate revoke grant.view grant.adapter view.revoke whoami heartbeat deregister listen quota.pause quota.resume peers status monitor watch archive escalations trust.project attest.mint recover prune observe content demand publish projection signal describe extensions.status` (+ `wait` at 4) | n/a | 1, 3, 4 |
| `builtin:messaging` | `send reply post inbox board thread ack` | mail.*, peers.read, core.write (hint) | 1, 4 |
| `builtin:trust` | `block.* allowlist.* trust.add trust.deny trust.revoke trust.list` | core.write (peers.setLists) | 1, 5 |
| `builtin:work` | `claim release-claim fanout cancel swarm.* tasks.*` | mail.*, core.write (claims, tasks section) | 1, 2 (unfence), 4 (pending 37) |
| `builtin:leader` | `leader.* lease.*` | core.write (leader and lease sections) | 1, 2 |
| `builtin:context` | `context.create context.show context.list stage-artifact` | core.write (artifacts, proofs) | 1, 5 (ticket 21; pending 34, 35) |
| `builtin:usage` | `usage.report usage.summary` | core.write (usage) | 1, 5 |
| `builtin:model` | `model.set model.applied model.failed model.cleared` | privileged until narrowed | carried as today (standalone-only). Ticket 19 behaviour is phase 2+. |
| `builtin:views` | views `board artifacts locks` (dump-frame) | view | 7 (ticket 22; pending 31) |

Quick wins land inside whichever extension owns the command.

### D11. Harness extensions: both seams (`specs/harness-extensions`)

- **Out-of-process (kept):** the host-side adapters `packages/{pi,claude,opencode,agy}` keep running under the supervisor (`bin/extensions.ts`, managed mode, adapter grant, nonce, digest approval) with `adapters/sdk`. Their operation set becomes `allowed("adapter")` ∩ the package grant. The web console (`packages/web`) and packs stay on this path and are held back from the phase-1 package set (console).
- **In-process (locked, ticket 40):** the bus-side part of each host is an extension `builtin:harness-<host>`. It holds only the host profile (verified versions, rollout state `hold|canary`, drift-guard counters per ticket 16) and any host-specific read commands. It cannot contribute adapter-scope commands beyond the kernel and builtin adapter set: decoders stay in the host/adapter child (out of process), and the loader refuses external scope widening at load (`src/ext/load.ts` registration ceiling — externals may declare owner/session scopes only, equal to or narrower than the default; adapter/view grants are refused, and the builtin registration path is unaffected).
- **Scoped to the 6.1 slice only (ticket 40 ponytail amendments; not the phase-1 implementation or release scope):** within task 6.1, the pi supervisor witness only, plus the scope-refusal fix above. No per-host `builtin:harness-*` parts are built ahead of need in this slice. Per-host native shims (claude/opencode/agy child timers) are deferred until a canary proves a heartbeat-outside-turns need; the locked heartbeat owner remains the operator-installed native shim timer (30s), not a supervisor one-shot child, and that timer is not built in the 6.1 slice. Later phase-1 tasks (6.2–6.6) remain pending and are not decided by this scoping.
- **Per-host allowlist is build-time data:** registry `scopes` rows intersected with the approved package grant at the supervisor (D2). No runtime allowlist machinery is built in phase 1.
- **Install/uninstall:** no new commands. Lifecycle uses the existing operator flows — the `extensions stage|enable|disable` front-door group (D7) plus operator edits to `settings.json` and the staged dirs under the operator home.
- **Rollout:** pi is the first witness, then claude and opencode. agy stays at `hold` until it publishes decoded output; hold is acceptable only while it publishes nothing decoded, and the promotion refusal (task 6.6) gates canary. agy ships at `hold` with synthetic fixtures until the deferred agy probe and capture (17, 28) run. Status and release evidence report rollout state per host (ticket 16). Tasks 6.2–6.6 are not done by 6.1 and stay pending.

### D12. Migration order (tests green at every step)

Each step leaves `npm test` green and keeps the legacy exports (`forms`, `reads`, `validate`, `parse`) as derived values until their last importer moves.

1. **Checkpoint 1, registry shell:** `src/registry.ts` holds kernel and builtin defs built from today's `forms`/`reads`. Derive `forms`/`reads`/`validate`/group list from it, and add equality tests against frozen copies of today's literals. Move the `execute` switch bodies verbatim into `src/builtin/*.ts` handlers that take today's `Context` (the escape hatch, `privileged`). Replace the regex and the allowlists with `modes`/`scopes`, and prove with a derived-fence test that the set equals today's: `claim release-claim fanout cancel swarm.* tasks.* lease.* leader.* model.*` plus `to=queue:`. Build MCP from registry flags with only today's four tools.
2. **Checkpoint 2:** flip `modes.managed` for work and leader defs (data only), with kernel generation, lease revocation and monotonic expiry.
3. **Checkpoint 3:** kernel identity work. `Caller.verified` comes from the kernel result.
4. **Checkpoint 4:** kernel `wait`/delivery. MCP flags for the ticket 20 set (plus 37). (As built and ratified by owner sign-off A, 2026-12-15: the 38-tool surface; see ticket 37.)
5. **Checkpoint 5:** loader, settings, `describe`, events and gates, `ext:` slices. Narrow builtins off `privileged` from the smallest up (`usage`, `context`, `trust`, `leader`, `messaging`, `work`, `model`). Add the external fixture and the failing fixtures. Delete `privileged` once the count is 0.
6. **Checkpoint 6:** harness extensions.
7. **Checkpoint 7:** `builtin:views` dump-frame.

`State` gains `ext: Record<string, Json>` (default `{}`) only at checkpoint 5. Before that, no stored state changes.

### D13. Spec and doc amendments

`Agent-Bus-TypeScript-SPEC.md`:
- Section 9 (153-169): add an "In-process extensions" level. "Delivery front doors" are derived from the registry.
- Adapter extensions (464-531): see the `specs/adapter-extensions` delta.
- Section 1 component boundaries: note the registry.

Also update CLI.md (the `extensions` group and the mode table, now derived) and DESIGN.md. The decision record goes in `docs/adr/` (ticket 01 Q15): in-process extensions override section 9, there is no signing, API shape is a guardrail and not a sandbox, and `worker` is reserved.

### D14. Reuse of and differences from `openspec/changes/typescript-port-and-plugins` (repo root, Python-bus root)

Kept:
- Pi's default-export factory.
- Load order then registration order.
- Notify errors logged and continued; gates fail closed.
- A global user dir.
- Explicit specifiers in settings.
- No runtime update checks (zero network).
- No shell exec.

Different:
- (1) No project-local dir, even behind trust (OJ4). The port design allowed it.
- (2) Extension commands are first-class registry entries with mode, scope and MCP derivation. The port design used a separate `agent-bus ext <name>` namespace and `tool` verb.
- (3) State lives in a transactional `ext:<name>` slice inside the project body. The port design used a JSON file `<busRoot>/extensions/<id>/state.json` outside the transaction.
- (4) Handlers are synchronous inside the writer's transaction, with no `execFile`. The port design had async handlers and `bus.execFile`.
- (5) Eager loading. The port design used manifest-indexed lazy import, deferred here (D8).
- (6) The `message_before_deliver`, `command_result` transform and `lease_acquired`/`task_claimed`/`daemon_sweep` events are not in phase 1.
- (7) There is no `npm:`/`git:` fetch even at install. Staging is local only.

## Risks / Trade-offs

- [In-process code can import DB or secrets (OJ1)] → API shape plus review plus digest pin. The capability list is shown at enable, `worker` is reserved, and the limitation is stated in `inspect` and the decision record.
- [A hung handler stalls the single writer] → handlers are sync with no IO by contract. Client timeouts apply. `worker` host later. Not mitigated in phase 1.
- [The registry refactor changes error precedence or text] → frozen-literal equality tests (forms, reads, fence, allowlists, MCP tool list), and checkpoint 1 is otherwise a no-change step.
- [Escape hatch lingers] → a test counts `privileged` declarations and must be 0 at the checkpoint 5 exit. The type is deleted before the phase-1 exit.
- [Standalone cold start grows with extensions] → named-constant startup budget as an exit check, plus `--no-extensions`.
- [The `describe` round trip in managed mode for externals only] → builtins use the static catalogue, so there is no extra round trip for core commands.
- [Notify handlers in standalone see only same-process writes] → documented. Extensions needing cross-process observation use managed mode.
- [agy unverified] → `hold` rollout state, and release evidence is per host.
- [Linux-only runtime pin blocks macOS release] → macOS acceptance uses the existing unpinned override until ticket 25 amends the pin rule.

## Migration Plan

D12 is the order. Rollback per checkpoint is a code revert. Stored state changes only at checkpoint 5 (`ext` field, default empty). A pre-checkpoint-5 build reading a post-checkpoint-5 body would fail strict parsing, so checkpoint 5 bumps the storage schema marker and refuses to open with an older build. This matches the `user_version` check in `storage.ts:165`.

## Open Questions

- Standalone startup budget and per-checkpoint thresholds: numbers are fixed by ticket 25 (map "Not yet specified").
- Whether gates ship in phase 1 with only a test consumer, or are deferred like transforms (D4).
- External MCP tools (an operator per-tool opt-in) and external views are phase 2 candidates. Ticket 37 may revisit MCP scope.
- Extension distribution, update, uninstall and rollback channel (map "Not yet specified").
