// Published extension authoring surface (design D3, task 5.2). Types
// only plus API_VERSION, so an external fixture can import this module
// under native type stripping. The kernel's zod instance is handed to
// factories through ExtensionApi.z; externals add no dependencies.
import type { z } from "zod";
import type { Data } from "../common.ts";
import type { CommandDef, Kind } from "../registry.ts";

export const API_VERSION = 1 as const;

export type Capability =
  | "state.own"
  | "mail.send"
  | "mail.read"
  | "peers.read" // external-grantable
  | "core.write"
  | "events.gate"
  | "view";

export interface Manifest {
  // extension.json
  name: string; // "builtin:work" | "acme.audit" (no "builtin:" for externals)
  version: string;
  apiVersion: typeof API_VERSION;
  kind: "builtin" | "external";
  host: "inproc" | "worker"; // "worker" reserved: refused in phase 1
  entry: string; // relative module path, default-export Factory
  requires?: readonly string[]; // load-order edges
  capabilities: readonly Capability[]; // shown to the operator at enable
  files: Readonly<Record<string, string>>; // relative path -> sha256
}

export type Factory = (api: ExtensionApi) => void | Promise<void>;

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

// A command definition as an extension registers it: the registry def
// minus kernel-owned fields, with the handler receiving the published
// CommandContext instead of the raw kernel draft.
export type ExtensionCommandDef<
  A extends z.ZodType<Readonly<Record<string, string | undefined>>> =
    z.ZodType<Readonly<Record<string, string | undefined>>>,
> = Omit<CommandDef<A>, "owner" | "handler"> & {
  // Promise<Data> is admitted at the type level so a real async
  // handler can be written (and regression-tested); the loader
  // refuses thenable results as extension faults at runtime.
  handler(ctx: CommandContext, args: z.infer<A>): Data | Promise<Data>;
};

export interface ExtensionApi {
  readonly manifest: Manifest;
  readonly mode: "standalone" | "managed";
  readonly z: typeof import("zod").z; // kernel's zod instance
  registerCommand<A extends z.ZodType<Readonly<Record<string, string | undefined>>>>(
    def: ExtensionCommandDef<A>,
  ): void;
  on<E extends NotifyEvent>(
    event: E,
    h: (p: Readonly<NotifyPayload[E]>, log: Log) => void,
  ): void;
  gate<E extends GateEvent>(
    event: E,
    h: (p: Readonly<GatePayload[E]>) => GateVerdict,
  ): void; // builtin-only
  registerView(def: ViewDef): void; // builtin-only in phase 1
  readonly log: Log;
} // every register*/on/gate call after the factory settles throws

export interface Caller {
  readonly principal: string;
  readonly kind: Kind;
  readonly project: string;
  readonly session: string; // "" for owner/view
  readonly verified: boolean; // kernel identity result; never settable
}

export type Snapshot = Readonly<Record<string, unknown>>;

export interface CommandContext<Own = unknown> {
  readonly caller: Caller;
  // Single-access classification (HIGH B): computed once by the kernel
  // from the actual args and threaded frozen; read contexts reject mutators.
  readonly access: Readonly<{ canWrite: boolean }>;
  readonly mode: "standalone" | "managed";
  // Bus root path (task 5.9): "" for external handlers; builtin
  // handlers use it for root-owned stores (context-packs/).
  readonly root: string;
  readonly clock: { readonly now: number; readonly mono: number };
  newId(): string;
  readonly view: Snapshot; // deep-frozen, redacted
  readonly mail?: MailOps; // "mail.send" / "mail.read"
  readonly own?: OwnState<Own>; // "state.own"
  readonly core?: CoreOps; // "core.write": builtin-only
  emit<E extends NotifyEvent>(event: E, payload: NotifyPayload[E]): void;
  fail(message: string, code?: number): never;
}

// Full kernel-send result (widened in task 5.8 for the narrowed
// builtin messaging handler, which must preserve the legacy send
// output shape; additive fields only).
export type MailSendResult = {
  id: string;
  priority: string;
  thread: string;
  parent: string | null;
  recipients: number;
}

export interface MailOps {
  send(m: {
    to: string;
    body: string;
    subject?: string;
    kind?: string;
    priority?: string;
    artifact?: string;
    batch?: string; // fanout batch label (task 5.8)
    allowOffline?: boolean; // legacy allow-offline flag
    proof?: string; // legacy attested-send proof
  }): MailSendResult;
  reply(
    id: string,
    m: {
      body: string;
      subject?: string;
      kind?: string;
      priority?: string;
      artifact?: string;
    },
  ): MailSendResult;
  ack(id: string): void;
  find(q: {
    id?: string;
    thread?: string;
    offset?: number;
    limit?: number;
  }): readonly MailView[];
}

export interface MailView {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly body: string;
  readonly subject: string;
  readonly kind: string;
  readonly at: number;
}

export interface OwnState<T> {
  get(): T | undefined;
  set(next: T): void;
}

export type OwnedSection =
  | "leases"
  | "lead"
  | "epoch"
  | "expires"
  | "checkpoint"
  | "tasks"
  | "run"
  | "verifier"
  | "request"
  | "usage"
  | "artifacts"
  | "proofs";

export interface PeerFlagView {
  paused: boolean;
  busy: boolean;
  listen: boolean;
}

export interface PeerListView {
  block: readonly string[];
  allow: readonly string[] | null;
  trust: readonly string[];
  deny: readonly string[];
}

// until is a mono-domain deadline: compare to clock.mono, never wall now.
export interface ClaimView {
  id: string;
  until: number;
}

// Section values are validated against the section kind at
// runtime (array/string/number); narrow them with zod on use.
export interface CoreOps {
  section<K extends OwnedSection>(k: K): {
    get(): unknown;
    set(next: unknown): void;
  };
  peers: {
    setFlags(session: string, f: Partial<PeerFlagView>): void;
    setLists(session: string, l: Partial<PeerListView>): void;
    // Desired-model write (task 5.8, for builtin:model): sets the
    // peer's desired model and returns the bumped generation.
    setModel(session: string, model: string): number;
  };
  claims: {
    claim(id: string, until: number): void;
    release(id: string): void;
    cancel(id: string): void;
    // Unconditional cancel/consume (task 5.8, for builtin:work
    // verify: the reviewer cancels the review mail without being
    // its sender or claim holder, and drops the claimant's pledge).
    setCancelled(id: string): void;
    consume(session: string, id: string): void;
  };
  hint(target: string, ref: string): void;
}

export type GateEvent = "command.before" | "mail.before_send";
export type NotifyEvent =
  | "command.committed"
  | "mail.committed"
  | "peer.registered"
  | "peer.stopped"
  | "leader.changed"
  | "daemon.start"
  | "daemon.stop";

export type GateVerdict = { allow: true } | { allow: false; reason: string };

export interface NotifyPayload {
  "command.committed": Readonly<{ action: string }>;
  "mail.committed": Readonly<{ id: string; to: string }>;
  "peer.registered": Readonly<{ session: string }>;
  "peer.stopped": Readonly<{ session: string }>;
  "leader.changed": Readonly<{ session: string }>;
  "daemon.start": Readonly<{ generation: string }>;
  "daemon.stop": Readonly<{ generation: string }>;
}

export interface GatePayload {
  "command.before": Readonly<{ action: string }>;
  "mail.before_send": Readonly<{ to: string; kind: string }>;
}

export type ViewSnapshot = Readonly<Record<string, unknown>>;
export type ViewState = Readonly<Record<string, string>>;

export interface ViewDef {
  // pure; front-door side; ticket 22 determinism
  name: string; // "board" | "artifacts" | "locks"
  reads: readonly string[];
  render(
    s: ViewSnapshot,
    ui: ViewState,
    w: number,
    h: number,
  ): readonly string[]; // exactly h lines of w cells
}
