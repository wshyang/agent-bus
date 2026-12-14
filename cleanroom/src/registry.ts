// Command catalogue (design D2, checkpoint 1). The MCP relay keeps its
// own input shapes until step 1.6.
import { z } from "zod";
import type { Data } from "./common.ts";
import type { Context } from "./domain.ts";

export type Kind = "owner" | "session" | "adapter" | "view";
export type Access = "read" | "write";
export type ScopeGrant = "full" | "read-form"; // read-form: allowed only when access(args) === "read"
export interface Modes {
  standalone: boolean;
  managed: boolean | ((args: Args) => boolean);
}
export type Args = Readonly<Record<string, string>>;
// Constraint admits undefined-valued optional keys (exactOptionalPropertyTypes):
// a strictObject of optionals infers { k?: string | undefined }, not Record<string, string>.
export interface CommandDef<
  A extends z.ZodType<Readonly<Record<string, string | undefined>>> = z.ZodType<
    Readonly<Record<string, string | undefined>>
  >,
> {
  action: string; // "send", "lease.acquire", external: "<ext>.<verb>"
  owner: string; // "kernel" | "builtin:messaging" | "<ext name>"
  args: A; // zod strictObject; replaces forms string + validate()
  positional: readonly string[]; // CLI positional order (today's forms order)
  flags?: readonly string[]; // boolean "true"-only options (today: allow-offline auto-ack nested tui)
  internal?: readonly string[]; // never a CLI flag (today: tokenHash proofHash)
  access: Access | ((args: Args) => Access); // inbox: auto-ack=true -> write
  modes: Modes;
  scopes: Partial<Record<Kind, ScopeGrant>>;
  mcp?: { tool?: string; description: string }; // tool defaults to action with dots -> underscores
  cli?: { group?: string; summary?: string }; // group defaults to the action prefix before "."
  handler?(ctx: Context, args: z.infer<A>): Data; // sync; attached per-def in step 1.4 (service switch is live until then)
}
export interface Registry {
  get(action: string): CommandDef | undefined;
  all(): readonly CommandDef[]; // frozen after load
  forms(): Record<string, string>; // derived, for legacy callers
  reads(): ReadonlySet<string>;
  permitsMode(
    action: string,
    mode: "standalone" | "managed",
    args: Args,
  ): boolean;
  permitsScope(action: string, kind: Kind, args: Args): boolean;
  fenced(mode: "standalone" | "managed", args?: Args): ReadonlySet<string>;
  allowed(kind: Kind): ReadonlySet<string>;
}

const defaultModes: Modes = { standalone: true, managed: true };
const standaloneOnly: Modes = { ...defaultModes, managed: false };
const defaultScopes = { owner: "full", session: "full" } as const;
const entries: (Omit<CommandDef, "modes" | "scopes"> &
  Partial<Pick<CommandDef, "modes" | "scopes">>)[] = [
  {
    action: "register",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "pid": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
      "role": z.string().min(1).optional(),
      "vendor": z.string().min(1).optional(),
      "alias": z.string().min(1).optional(),
      "nested": z.literal("true").optional(),
      "tokenHash": z.string().min(1).optional(),
    }),
    positional: ["session", "pid", "project", "role", "vendor", "alias", "nested", "tokenHash"],
    flags: ["nested"],
    internal: ["tokenHash"],
    access: "write",
  },
  {
    action: "rotate",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
      "tokenHash": z.string().min(1).optional(),
    }),
    positional: ["session", "project", "tokenHash"],
    internal: ["tokenHash"],
    access: "write",
  },
  {
    action: "revoke",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["session", "project"],
    access: "write",
  },
  {
    action: "grant.view",
    owner: "kernel",
    args: z.strictObject({
      "project": z.string().min(1).optional(),
      "tokenHash": z.string().min(1).optional(),
      "package": z.string().min(1).optional(),
    }),
    positional: ["project", "tokenHash", "package"],
    internal: ["tokenHash"],
    access: "write",
  },
  {
    action: "grant.adapter",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
      "tokenHash": z.string().min(1).optional(),
      "package": z.string().min(1).optional(),
    }),
    positional: ["session", "project", "tokenHash", "package"],
    internal: ["tokenHash"],
    access: "write",
  },
  {
    action: "whoami",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    scopes: { adapter: "full" },
  },
  {
    action: "heartbeat",
    owner: "kernel",
    args: z.strictObject({
      "state": z.string().min(1).optional(),
    }),
    positional: ["state"],
    access: "write",
    scopes: { adapter: "full" },
  },
  {
    action: "deregister",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
  },
  {
    action: "quota.pause",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
  },
  {
    action: "quota.resume",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
  },
  {
    action: "listen",
    owner: "kernel",
    args: z.strictObject({
      "state": z.string().min(1).optional(),
    }),
    positional: ["state"],
    access: "write",
  },
  {
    action: "peers",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "status",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    scopes: { adapter: "full" },
    mcp: { description: "Show project status" },
  },
  {
    action: "monitor",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "watch",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "archive",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "escalations",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "send",
    owner: "builtin:messaging",
    args: z.strictObject({
      "to": z.string().min(1).optional(),
      "body": z.string().min(1).optional(),
      "subject": z.string().min(1).optional(),
      "priority": z.string().min(1).optional(),
      "kind": z.string().min(1).optional(),
      "allow-offline": z.literal("true").optional(),
      "artifact": z.string().min(1).optional(),
      "proof": z.string().min(1).optional(),
    }),
    positional: ["to", "body", "subject", "priority", "kind", "allow-offline", "artifact", "proof"],
    flags: ["allow-offline"],
    access: "write",
    scopes: { adapter: "full" },
    mcp: { description: "Send a message to a peer, alias or queue" },
  },
  {
    action: "reply",
    owner: "builtin:messaging",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "body": z.string().min(1).optional(),
      "kind": z.string().min(1).optional(),
      "subject": z.string().min(1).optional(),
      "priority": z.string().min(1).optional(),
      "artifact": z.string().min(1).optional(),
    }),
    positional: ["id", "body", "kind", "subject", "priority", "artifact"],
    access: "write",
  },
  {
    action: "post",
    owner: "builtin:messaging",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
      "subject": z.string().min(1).optional(),
      "kind": z.string().min(1).optional(),
      "priority": z.string().min(1).optional(),
      "artifact": z.string().min(1).optional(),
    }),
    positional: ["body", "subject", "kind", "priority", "artifact"],
    access: "write",
  },
  {
    action: "inbox",
    owner: "builtin:messaging",
    args: z.strictObject({
      "auto-ack": z.literal("true").optional(),
      "offset": z.string().min(1).optional(),
      "limit": z.string().min(1).optional(),
    }),
    positional: ["auto-ack", "offset", "limit"],
    flags: ["auto-ack"],
    access: (a) => (a["auto-ack"] === "true" ? "write" : "read"),
    scopes: { adapter: "read-form" },
    mcp: { description: "List caller-visible mail, optionally acknowledging it" },
  },
  {
    action: "board",
    owner: "builtin:messaging",
    args: z.strictObject({
      "offset": z.string().min(1).optional(),
      "limit": z.string().min(1).optional(),
      "dump-frame": z.string().min(1).optional(),
      "tui": z.literal("true").optional(),
    }),
    positional: ["offset", "limit", "dump-frame", "tui"],
    flags: ["tui"],
    access: "read",
  },
  {
    action: "thread",
    owner: "builtin:messaging",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "offset": z.string().min(1).optional(),
      "limit": z.string().min(1).optional(),
    }),
    positional: ["id", "offset", "limit"],
    access: "read",
  },
  {
    action: "ack",
    owner: "builtin:messaging",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    scopes: { adapter: "full" },
    mcp: { description: "Acknowledge a message by id" },
  },
  {
    action: "claim",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "release-claim",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "fanout",
    owner: "builtin:work",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "cancel",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "block.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "block.remove",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "block.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "allowlist.set",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "allowlist.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "allowlist.remove",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "allowlist.off",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "write",
  },
  {
    action: "allowlist.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "trust.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "trust.deny",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "trust.revoke",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
  },
  {
    action: "trust.project",
    owner: "kernel",
    args: z.strictObject({
      "state": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["state", "project"],
    access: "write",
  },
  {
    action: "trust.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "attest.mint",
    owner: "kernel",
    args: z.strictObject({
      "target": z.string().min(1).optional(),
      "fingerprint": z.string().min(1).optional(),
      "proofHash": z.string().min(1).optional(),
    }),
    positional: ["target", "fingerprint", "proofHash"],
    internal: ["proofHash"],
    access: "write",
    scopes: { adapter: "full" },
  },
  {
    action: "stage-artifact",
    owner: "builtin:context",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
  },
  {
    action: "context.create",
    owner: "builtin:context",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
  },
  {
    action: "context.show",
    owner: "builtin:context",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "read",
  },
  {
    action: "context.list",
    owner: "builtin:context",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "leader.status",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: standaloneOnly,
  },
  {
    action: "leader.claim",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "leader.transfer",
    owner: "builtin:leader",
    args: z.strictObject({
      "to": z.string().min(1).optional(),
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["to", "epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "leader.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "leader.checkpoint",
    owner: "builtin:leader",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["body", "epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "lease.acquire",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "lease.renew",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "lease.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "lease.check",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "read",
    modes: standaloneOnly,
  },
  {
    action: "lease.list",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: standaloneOnly,
  },
  {
    action: "swarm.init",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "epoch": z.string().min(1).optional(),
      "request": z.string().min(1).optional(),
      "verifier": z.string().min(1).optional(),
    }),
    positional: ["id", "epoch", "request", "verifier"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "swarm.status",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: standaloneOnly,
  },
  {
    action: "swarm.close",
    owner: "builtin:work",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "tasks.add",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "title": z.string().min(1).optional(),
      "depends-on": z.string().min(1).optional(),
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["id", "title", "depends-on", "epoch"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "tasks.list",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: standaloneOnly,
  },
  {
    action: "tasks.update",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "epoch": z.string().min(1).optional(),
      "depends-on": z.string().min(1).optional(),
      "state": z.string().min(1).optional(),
      "revision": z.string().min(1).optional(),
    }),
    positional: ["id", "epoch", "depends-on", "state", "revision"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "tasks.verify",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
      "verdict": z.string().min(1).optional(),
      "revision": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["id", "verdict", "revision", "project"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "usage.report",
    owner: "builtin:usage",
    args: z.strictObject({
      "spawn": z.string().min(1).optional(),
      "fresh": z.string().min(1).optional(),
      "cacheRead": z.string().min(1).optional(),
      "cacheWrite": z.string().min(1).optional(),
      "output": z.string().min(1).optional(),
      "cost": z.string().min(1).optional(),
    }),
    positional: ["spawn", "fresh", "cacheRead", "cacheWrite", "output", "cost"],
    access: "write",
  },
  {
    action: "usage.summary",
    owner: "builtin:usage",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    action: "model.set",
    owner: "builtin:model",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "model": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["session", "model", "project"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "model.applied",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "model.failed",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "model.cleared",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: standaloneOnly,
  },
  {
    action: "recover",
    owner: "kernel",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "read",
  },
  {
    action: "prune",
    owner: "kernel",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
  },
  {
    action: "projection",
    owner: "kernel",
    args: z.strictObject({
      "peer": z.string().min(1).optional(),
      "evidence": z.string().min(1).optional(),
      "follow": z.string().min(1).optional(),
    }),
    positional: ["peer", "evidence", "follow"],
    access: "read",
    scopes: { view: "full" },
  },
  {
    action: "signal",
    owner: "kernel",
    args: z.strictObject({
      "seq": z.string().min(1).optional(),
    }),
    positional: ["seq"],
    access: "read",
    scopes: { adapter: "full" },
  },
  {
    action: "observe",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
      "state": z.string().min(1).optional(),
    }),
    positional: ["session", "project", "state"],
    access: "write",
  },
  {
    action: "content",
    owner: "kernel",
    args: z.strictObject({
      "session": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
      "state": z.string().min(1).optional(),
      "source": z.string().min(1).optional(),
    }),
    positional: ["session", "project", "state", "source"],
    access: "write",
  },
  {
    action: "publish",
    owner: "kernel",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "read",
    scopes: { adapter: "full" },
  },
  {
    action: "demand",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    scopes: { adapter: "full" },
  },
  {
    action: "view.revoke",
    owner: "kernel",
    args: z.strictObject({
      "project": z.string().min(1).optional(),
    }),
    positional: ["project"],
    access: "write",
  },
];

export const defs: readonly CommandDef[] = entries.map((d) => ({
  ...d,
  modes: d.modes ?? defaultModes,
  scopes: d.scopes ? { ...defaultScopes, ...d.scopes } : defaultScopes,
}));

function permitsMode(
  def: CommandDef,
  mode: "standalone" | "managed",
  args: Args,
): boolean {
  if (mode === "standalone") return def.modes.standalone;
  if (args["to"]?.startsWith("queue:")) return false;
  const managed = def.modes.managed;
  return typeof managed === "function" ? managed(args) : managed;
}

function resolveAccess(def: CommandDef, args: Args): Access {
  return typeof def.access === "function" ? def.access(args) : def.access;
}

export function createRegistry(allDefs: readonly CommandDef[]): Registry {
  const byAction = new Map(allDefs.map((d) => [d.action, d]));
  const frozen = Object.freeze([...allDefs]);
  return {
    get: (action) => byAction.get(action),
    all: () => frozen,
    forms: () => {
      const out: Record<string, string> = {};
      for (const d of frozen) out[d.action] = d.positional.join(" ");
      return out;
    },
    reads: () =>
      new Set(
        frozen
          .filter((d) => resolveAccess(d, {}) === "read")
          .map((d) => d.action),
      ),
    permitsMode: (action, mode, args) => {
      const def = byAction.get(action);
      return def !== undefined && permitsMode(def, mode, args);
    },
    permitsScope: (action, kind, args) => {
      const def = byAction.get(action);
      if (!def) return false;
      const grant = def.scopes[kind];
      return grant === "full" ||
        (grant === "read-form" && resolveAccess(def, args) === "read");
    },
    fenced: (mode, args = {}) =>
      new Set(
        frozen.filter((d) => !permitsMode(d, mode, args)).map((d) => d.action),
      ),
    allowed: (kind) =>
      new Set(
        frozen.filter((d) => d.scopes[kind] !== undefined).map((d) => d.action),
      ),
  };
}

export const registry: Registry = createRegistry(defs);
