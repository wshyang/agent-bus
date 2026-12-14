// Command catalogue (design D2, checkpoint 1 steps 1.2-1.3).
// Defs were generated from the pre-registry forms/reads literals,
// the service.ts managed fence and scope allowlists, and the mcp.ts
// shape set. Equality with those frozen literals is asserted in
// tests/registry-snapshot.test.ts; src/service.ts and src/mcp.ts
// still carry their own copies until steps 1.5-1.6 replace them.
// Builtin handlers are attached per-def below (task 1.4); kernel
// handlers stay in src/service.ts:execute.
import { z } from "zod";
import type { Data } from "./common.ts";
import type { Context, PrivilegedHandler } from "./domain.ts";
import { handlers as messagingHandlers } from "./builtin/messaging.ts";
import { handlers as trustHandlers } from "./builtin/trust.ts";
import { handlers as workHandlers } from "./builtin/work.ts";
import { handlers as leaderHandlers } from "./builtin/leader.ts";
import { handlers as contextHandlers } from "./builtin/context.ts";
import { handlers as usageHandlers } from "./builtin/usage.ts";
import { handlers as modelHandlers } from "./builtin/model.ts";

export type Kind = "owner" | "session" | "adapter" | "view";
export type Access = "read" | "write";
export type ScopeGrant = "full" | "read-form"; // read-form: allowed only when access(args) === "read"
export interface Modes {
  standalone: boolean;
  managed: boolean | ((args: Args) => boolean); // predicate true = managed-allowed; covers today's to=queue: refusal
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
  handler?(ctx: Context, args: z.infer<A>): Data; // sync; builtin handlers attached per-def in step 1.4 via the privileged escape hatch
}
export interface Registry {
  get(action: string): CommandDef | undefined;
  all(): readonly CommandDef[]; // frozen after load
  forms(): Record<string, string>; // derived, for legacy callers
  reads(): ReadonlySet<string>;
  fenced(mode: "standalone" | "managed", args?: Args): ReadonlySet<string>;
  allowed(kind: Kind): ReadonlySet<string>;
}

export const defs: readonly CommandDef[] = [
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "whoami",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
    mcp: { description: "Show the caller's peer record" },
  },
  {
    action: "heartbeat",
    owner: "kernel",
    args: z.strictObject({
      "state": z.string().min(1).optional(),
    }),
    positional: ["state"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
  },
  {
    action: "deregister",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "quota.pause",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { tool: "quota_pause", description: "Pause push delivery to the caller" },
  },
  {
    action: "quota.resume",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { tool: "quota_resume", description: "Resume push delivery to the caller" },
  },
  {
    action: "listen",
    owner: "kernel",
    args: z.strictObject({
      "state": z.string().min(1).optional(),
    }),
    positional: ["state"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "Turn push hints on or off for the caller" },
  },
  {
    action: "peers",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "List project peers" },
  },
  {
    action: "status",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
    mcp: { description: "Show project status" },
  },
  {
    action: "monitor",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "watch",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "archive",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "escalations",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: (a) => !a["to"]?.startsWith("queue:") },
    scopes: { owner: "full", session: "full", adapter: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "Reply to a message by id" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "Post a message to the project board" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "read-form" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "List project board messages" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "List messages in a thread" },
  },
  {
    action: "ack",
    owner: "builtin:messaging",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
    mcp: { description: "Acknowledge a message by id" },
  },
  {
    action: "claim",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "release-claim",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "fanout",
    owner: "builtin:work",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "cancel",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "block.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "block.remove",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "block.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { tool: "block_list", description: "List senders blocked by the caller" },
  },
  {
    action: "allowlist.set",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "allowlist.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "allowlist.remove",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "allowlist.off",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "allowlist.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { tool: "allowlist_list", description: "List the caller's sender allowlist" },
  },
  {
    action: "trust.add",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "trust.deny",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "trust.revoke",
    owner: "builtin:trust",
    args: z.strictObject({
      "sender": z.string().min(1).optional(),
    }),
    positional: ["sender"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "trust.list",
    owner: "builtin:trust",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { tool: "trust_list", description: "List the caller's trust state" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
  },
  {
    action: "stage-artifact",
    owner: "builtin:context",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "context.create",
    owner: "builtin:context",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "context.show",
    owner: "builtin:context",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "context.list",
    owner: "builtin:context",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "leader.status",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "leader.claim",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "leader.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "lease.acquire",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "lease.renew",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "lease.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "lease.check",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "read",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "lease.list",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "swarm.status",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "swarm.close",
    owner: "builtin:work",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "tasks.list",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "usage.summary",
    owner: "builtin:usage",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "model.applied",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "model.failed",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "model.cleared",
    owner: "builtin:model",
    args: z.strictObject({
      "generation": z.string().min(1).optional(),
    }),
    positional: ["generation"],
    access: "write",
    modes: { standalone: true, managed: false },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "recover",
    owner: "kernel",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "prune",
    owner: "kernel",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", view: "full" },
  },
  {
    action: "signal",
    owner: "kernel",
    args: z.strictObject({
      "seq": z.string().min(1).optional(),
    }),
    positional: ["seq"],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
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
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
  {
    action: "publish",
    owner: "kernel",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
  },
  {
    action: "demand",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full", adapter: "full" },
  },
  {
    // Kernel wait (task 4.1): serviceWait long-poll/coalesce loop in
    // service.ts; front doors (CLI arg, MCP tool) delegate one call.
    action: "wait",
    owner: "kernel",
    args: z.strictObject({
      "timeout": z.string().min(1).optional(),
      "parent": z.string().min(1).optional(),
    }),
    positional: ["timeout", "parent"],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "Wait for caller-visible mail" },
  },
  {
    action: "view.revoke",
    owner: "kernel",
    args: z.strictObject({
      "project": z.string().min(1).optional(),
    }),
    positional: ["project"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
  },
];

// Task 1.4: attach each builtin's handler (OJ5 privileged Context) to its defs.
const builtinHandlers: Record<string, PrivilegedHandler> = {
  ...messagingHandlers,
  ...trustHandlers,
  ...workHandlers,
  ...leaderHandlers,
  ...contextHandlers,
  ...usageHandlers,
  ...modelHandlers,
};
for (const d of defs) {
  const h = builtinHandlers[d.action];
  if (h) d.handler = h;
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
    fenced: (mode, args = {}) =>
      new Set(
        frozen
          .filter((d) => {
            if (mode === "standalone") return !d.modes.standalone;
            const m = d.modes.managed;
            return m === false || (typeof m === "function" && !m(args));
          })
          .map((d) => d.action),
      ),
    allowed: (kind) =>
      new Set(
        frozen.filter((d) => d.scopes[kind] !== undefined).map((d) => d.action),
      ),
  };
}

export const registry: Registry = createRegistry(defs);
