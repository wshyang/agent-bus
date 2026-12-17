// Command catalogue (design D2, checkpoint 1). The MCP relay derives
// its tool list and input shapes from these defs plus its transport
// contracts (step 1.6).
// Builtin handlers are attached per-def below (task 1.4); kernel
// handlers stay in src/service.ts:execute.
import { z } from "zod";
import type { Data } from "./common.ts";
import type { Context } from "./domain.ts";
import type { NarrowHandler } from "./ext/context.ts";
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
  handler?(ctx: Context, args: z.infer<A>): Data; // sync; extension handlers attached by the loader (task 5.3)
  narrow?: NarrowHandler; // narrowed builtin handlers (task 5.8): built by service.ts onto ext/context
}
export interface Registry {
  get(action: string): CommandDef | undefined;
  all(): readonly CommandDef[]; // frozen after load
  forms(): Record<string, string>; // derived, for legacy callers
  reads(): ReadonlySet<string>;
  // Actual-args classification (HIGH3): function access resolved
  // with the real args; unknown action fails safe to "write".
  access(action: string, args: Args): Access;
  // Discovery classification (tier2#4): snapshot taken ONCE at
  // freezeDef with {} args, fail-closed to "write" on throw/
  // invalid. Discovery readers use this and never execute access
  // callbacks; execution classification stays per-args (access()).
  discoveryAccess(def: CommandDef): Access;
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
      "model": z.string().min(1).max(128).optional(),
    }),
    positional: ["session", "pid", "project", "role", "vendor", "alias", "nested", "tokenHash", "model"],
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
    // Ticket 36: session+adapter CLI heartbeat (verified revival);
    // no `mcp` flag, so MCP transport never gains heartbeat.
    scopes: { adapter: "full", session: "full" },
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
    mcp: { tool: "quota_pause", description: "Pause push delivery to the caller" },
  },
  {
    action: "quota.resume",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "write",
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
    mcp: { description: "Turn push hints on or off for the caller" },
  },
  {
    action: "peers",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    mcp: { description: "List project peers" },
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
    // Managed-only persistent delivery/wake stream (add-delivery-wake).
    // Adapter-scoped, non-MCP; never authorizes content/Follow/send/ACK.
    action: "delivery.monitor",
    owner: "kernel",
    args: z.strictObject({
      "mode": z.enum(["wake", "digest"]).optional(),
    }),
    positional: ["mode"],
    access: "read",
    modes: { standalone: false, managed: true },
    scopes: { adapter: "full" },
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
    // Kernel read (task 5.4): extension load status. Owner-only is
    // enforced by the handler (human(c), as trust.project); no MCP
    // flag, so it is never an MCP tool.
    action: "extensions.status",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
  },
  {
    // Kernel read (task 5.5): scope-filtered catalogue for managed
    // front doors (design D9). Every kind may ask; the reply only
    // lists actions that kind may call. No MCP flag.
    action: "describe",
    owner: "kernel",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    scopes: { adapter: "full", view: "full" },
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
      "fork": z.string().min(1).optional(),
    }),
    positional: ["to", "body", "subject", "priority", "kind", "allow-offline", "artifact", "proof", "fork"],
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
      "fork": z.string().min(1).optional(),
    }),
    positional: ["id", "body", "kind", "subject", "priority", "artifact", "fork"],
    access: "write",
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
      "fork": z.string().min(1).optional(),
    }),
    positional: ["body", "subject", "kind", "priority", "artifact", "fork"],
    access: "write",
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
      "view": z.string().min(1).optional(),
    }),
    positional: ["offset", "limit", "dump-frame", "tui", "view"],
    flags: ["tui"],
    access: "read",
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
    scopes: { adapter: "full" },
    mcp: { description: "Acknowledge a message by id" },
  },
  {
    action: "claim",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "write",
    mcp: { description: "Claim the next eligible queued task" },
  },
  {
    action: "release-claim",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    mcp: { description: "Release the caller's claim on a message" },
  },
  {
    action: "fanout",
    owner: "builtin:work",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
    }),
    positional: ["body"],
    access: "write",
  },
  {
    action: "cancel",
    owner: "builtin:work",
    args: z.strictObject({
      "id": z.string().min(1).optional(),
    }),
    positional: ["id"],
    access: "write",
    mcp: { description: "Cancel the caller's fanned-out task by id or batch" },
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
    mcp: { description: "Stage content-addressed artifact text" },
  },
  {
    action: "context.create",
    owner: "builtin:context",
    args: z.strictObject({
      "body": z.string().min(1).optional(),
      "files": z.string().min(1).optional(),
      "name": z.string().min(1).max(128).optional(),
      "summary": z.string().min(1).max(2048).optional(),
    }),
    positional: ["body", "files", "name", "summary"],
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
    mcp: { tool: "context_show", description: "Show a staged artifact or context pack by id" },
  },
  {
    action: "context.list",
    owner: "builtin:context",
    args: z.strictObject({
      "limit": z.string().min(1).optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["limit", "project"],
    access: "read",
    mcp: { tool: "context_list", description: "List artifact and context pack ids" },
  },
  {
    action: "context.fork",
    owner: "builtin:context",
    args: z.strictObject({
      "target": z.string().min(1).optional(),
    }),
    positional: ["target"],
    access: "read",
    mcp: { tool: "context_fork", description: "Resolve a context target (pack, alias, session or last)" },
  },
  {
    action: "leader.status",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    mcp: { tool: "leader_status", description: "Show current leader, epoch and checkpoint" },
  },
  {
    action: "leader.claim",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    mcp: { tool: "leader_claim", description: "Claim or renew project leadership" },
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
    mcp: { tool: "leader_transfer", description: "Transfer project leadership to a peer" },
  },
  {
    action: "leader.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    mcp: { tool: "leader_release", description: "Release project leadership" },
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
    mcp: { tool: "leader_checkpoint", description: "Write the leader checkpoint note" },
  },
  {
    action: "lease.acquire",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
  },
  {
    action: "lease.renew",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "write",
  },
  {
    action: "lease.release",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
      "force": z.literal("true").optional(),
      "project": z.string().min(1).optional(),
    }),
    positional: ["resource", "force", "project"],
    flags: ["force"],
    access: "write",
  },
  {
    action: "lease.check",
    owner: "builtin:leader",
    args: z.strictObject({
      "resource": z.string().min(1).optional(),
    }),
    positional: ["resource"],
    access: "read",
    mcp: { tool: "lease_check", description: "Check lease conflicts for resources" },
  },
  {
    action: "lease.list",
    owner: "builtin:leader",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    mcp: { tool: "lease_list", description: "List live leases" },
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
    mcp: { tool: "swarm_init", description: "Open a swarm run (leader only)" },
  },
  {
    action: "swarm.status",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    mcp: { tool: "swarm_status", description: "Show the active swarm run and its tasks" },
  },
  {
    action: "swarm.close",
    owner: "builtin:work",
    args: z.strictObject({
      "epoch": z.string().min(1).optional(),
    }),
    positional: ["epoch"],
    access: "write",
    mcp: { tool: "swarm_close", description: "Close the active swarm run (leader only)" },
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
    mcp: { tool: "tasks_add", description: "Add a task to the active swarm run (leader only)" },
  },
  {
    action: "tasks.list",
    owner: "builtin:work",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    mcp: { tool: "tasks_list", description: "List tasks in the active swarm run" },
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
    mcp: { tool: "tasks_update", description: "Update a task in the active swarm run (leader only)" },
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
    mcp: { tool: "tasks_verify", description: "Verify a task in review (independent reviewer only)" },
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
    // 4.4c / 6.2: stats or version present upgrades publish to write
    // (audit/txn); no-stats/no-version publish stays the read path.
    access: (args) => {
      try {
        const b: unknown = JSON.parse(args["body"] ?? "");
        return b && typeof b === "object" && ("stats" in b || "version" in b)
          ? "write"
          : "read";
      } catch {
        return "read";
      }
    },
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
    // Kernel wait (task 4.1): serviceWait long-poll/coalesce loop in
    // service.ts; front doors (CLI arg, MCP tool) delegate one call.
    action: "wait",
    owner: "kernel",
    args: z.strictObject({
      "timeout": z.string().min(1).optional(),
      "parent": z.string().min(1).optional(),
      // Neutralized (tier2 slice B): accepted only so a crafted
      // wait request behaves as a plain snapshot; never triggers
      // durable mark persistence (standalone serviceWait loop-exit
      // and managed wire post-handoff commit use the trusted internal
      // channel, not request args). Not a CLI flag; front doors never
      // map it.
      "confirm": z.string().min(1).optional(),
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
  },
];

export const defs: readonly CommandDef[] = entries.map((d) => ({
  ...d,
  modes: d.modes ?? defaultModes,
  scopes: d.scopes ? { ...defaultScopes, ...d.scopes } : defaultScopes,
}));

// Task 5.8: attach each builtin's narrowed handler to its defs
// (formerly the raw Context escape hatch, task 1.4).
const builtinHandlers: Record<string, NarrowHandler> = {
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
  if (h) d.narrow = h;
}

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

// Discovery classification (tier2#4): access callbacks are
// classified ONCE, here at freezeDef time, with {} args —
// fail-closed to "write" on throw or invalid return. Discovery
// readers (reads(), describe catalogue, MCP tools) consume this
// cache and NEVER execute access callbacks, so an extension
// classifier expecting required args cannot down discovery for
// unrelated commands. Execution classification is unchanged:
// resolveAccess with the real args at dispatch (registry.access).
const discoveryCache = new WeakMap<CommandDef, Access>();
function staticAccess(d: CommandDef): Access {
  const hit = discoveryCache.get(d);
  if (hit !== undefined) return hit;
  // Defs not built by freezeDef (not registry members): static
  // string only, write otherwise — never invoke the callback here.
  return typeof d.access === "string" ? d.access : "write";
}
function classifyForDiscovery(d: CommandDef): Access {
  if (typeof d.access === "string") return d.access;
  try {
    const v: unknown = d.access({});
    return v === "read" || v === "write" ? v : "write";
  } catch {
    return "write";
  }
}

// Snapshot hardening (sol MEDIUM): every def entering a registry is
// copied with frozen modes + a frozen null-prototype scopes object,
// so Object.prototype pollution / inherited props cannot manufacture
// scopes (scopes[kind] hits) and post-hoc mutation cannot widen grants.
// The def object itself is sealed by freezeRegistry() after load
// (loader installs, then freezes) so pre-load --import tooling that
// rewrites a def schema (drift probes) still works during startup.
function freezeDef(d: CommandDef): CommandDef {
  // Outer own-property gate (sol P3): scopes/modes must be OWN
  // properties of the def itself. A def inheriting them via its
  // prototype (e.g. Object.create(baseDef)) would otherwise bake
  // the inherited grants in as own; a def missing them outright
  // has no defined grants to freeze. Loader-published defs always
  // carry own maps, so this rejects nothing on the normal route.
  if (!Object.hasOwn(d, "scopes") || !Object.hasOwn(d, "modes"))
    throw new Error(
      `freezeDef: ${String(d.action)} lacks own scopes/modes properties`,
    );
  const scopes: Partial<Record<Kind, ScopeGrant>> = Object.create(null);
  for (const k of ["owner", "session", "adapter", "view"] as const) {
    // Own keys only: a grant inherited from a polluted prototype
    // (pollution present before freezeDef runs) must not be baked
    // in as an own grant.
    if (!Object.hasOwn(d.scopes, k)) continue;
    const v = d.scopes[k];
    if (v !== undefined) scopes[k] = v;
  }
  // Modes copy: own keys only onto a null-prototype object, so a
  // polluted prototype can neither supply nor mask mode flags.
  // (Spread already copies own values; this also seals the result's
  // prototype, mirroring scopes.)
  const modes: Modes = Object.create(null);
  if (Object.hasOwn(d.modes, "standalone"))
    modes.standalone = d.modes.standalone;
  if (Object.hasOwn(d.modes, "managed")) modes.managed = d.modes.managed;
  const out: CommandDef = {
    ...d,
    modes: Object.freeze(modes),
    scopes: Object.freeze(scopes),
  };
  discoveryCache.set(out, classifyForDiscovery(d));
  return out;
}

export function createRegistry(allDefs: readonly CommandDef[]): Registry {
  const hardened = allDefs.map(freezeDef);
  const byAction = new Map(hardened.map((d) => [d.action, d]));
  const frozen = Object.freeze([...hardened]);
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
          .filter((d) => staticAccess(d) === "read")
          .map((d) => d.action),
      ),
    discoveryAccess: (def) => staticAccess(def),
    access: (action, args) => {
      const def = byAction.get(action);
      return def ? resolveAccess(def, args) : "write";
    },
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

// Live singleton (task 5.3): the extension loader installs the
// settings-filtered catalogue (kernel + enabled builtins + loaded
// externals) exactly once, then freezes it. Before any install the
// singleton is the full static catalogue, so importers that never
// load extensions (snapshot tests, managed front doors) see today's
// behaviour. Derived exports that snapshot at import (commands.ts
// forms/reads/groups) refresh through onRegistryInstall hooks.
let liveDefs: readonly CommandDef[] = Object.freeze(defs.map(freezeDef));
let liveByAction = new Map(liveDefs.map((d) => [d.action, d]));
let liveFrozen = false;
const installHooks: Array<() => void> = [];
export function onRegistryInstall(cb: () => void): void {
  installHooks.push(cb);
}
export function installRegistry(next: readonly CommandDef[]): void {
  if (liveFrozen) throw new Error("registry frozen");
  liveDefs = Object.freeze(next.map(freezeDef));
  liveByAction = new Map(liveDefs.map((d) => [d.action, d]));
  for (const cb of installHooks) cb();
}
export function freezeRegistry(): void {
  for (const d of liveDefs) Object.freeze(d);
  liveFrozen = true;
}

export const registry: Registry = {
  get: (action) => liveByAction.get(action),
  all: () => liveDefs,
  forms: () => {
    const out: Record<string, string> = {};
    for (const d of liveDefs) out[d.action] = d.positional.join(" ");
    return out;
  },
  reads: () =>
    new Set(
      liveDefs
        .filter((d) => staticAccess(d) === "read")
        .map((d) => d.action),
    ),
  discoveryAccess: (def) => staticAccess(def),
  access: (action, args) => {
    const def = liveByAction.get(action);
    return def ? resolveAccess(def, args) : "write";
  },
  permitsMode: (action, mode, args) => {
    const def = liveByAction.get(action);
    return def !== undefined && permitsMode(def, mode, args);
  },
  permitsScope: (action, kind, args) => {
    const def = liveByAction.get(action);
    if (!def) return false;
    const grant = def.scopes[kind];
    return grant === "full" ||
      (grant === "read-form" && resolveAccess(def, args) === "read");
  },
  fenced: (mode, args = {}) =>
    new Set(
      liveDefs.filter((d) => !permitsMode(d, mode, args)).map((d) => d.action),
    ),
  allowed: (kind) =>
    new Set(
      liveDefs.filter((d) => d.scopes[kind] !== undefined).map((d) => d.action),
    ),
};
