import { z } from "zod";
import {
  check,
  name,
  num,
  command,
  type Command,
  type Reply,
} from "./common.ts";
import { lines } from "./wire.ts";
import { registry, type CommandDef, type Kind } from "./registry.ts";
import { describedCatalogue } from "./describe.ts";
import { recoveryActions } from "./identity.ts";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
// Transport contracts (task 1.6/H1): the registry derives which actions
// are MCP tools and their tool -> action mapping; the specs below derive
// each tool's input shape from its registry def. The legacy four
// (inbox, status, send, ack) stay byte-identical, writes require an
// explicit op, and no other registry def is exposed without a contract
// here. Field order is part of the advertised schema.
type Transport = {
  action: string;
  fields: readonly string[];
  required: readonly string[];
  trim?: readonly string[];
};
const transport: readonly Transport[] = [
  { action: "inbox", fields: [], required: [] },
  { action: "status", fields: [], required: [] },
  {
    action: "send",
    fields: ["to", "body", "op", "kind", "subject", "priority"],
    required: ["to", "body", "op"],
    trim: ["body"],
  },
  { action: "ack", fields: ["id", "op"], required: ["id", "op"] },
  {
    action: "reply",
    fields: ["id", "body", "op", "kind", "subject", "priority", "artifact"],
    required: ["id", "body", "op"],
    trim: ["body"],
  },
  {
    action: "post",
    fields: ["body", "op", "kind", "subject", "priority", "artifact"],
    required: ["body", "op"],
    trim: ["body"],
  },
  { action: "board", fields: ["offset", "limit"], required: [] },
  { action: "thread", fields: ["id", "offset", "limit"], required: ["id"] },
  { action: "peers", fields: [], required: [] },
  { action: "whoami", fields: [], required: [] },
  {
    action: "listen",
    fields: ["state", "op"],
    required: ["state", "op"],
  },
  { action: "quota.pause", fields: ["op"], required: ["op"] },
  { action: "quota.resume", fields: ["op"], required: ["op"] },
  { action: "wait", fields: ["timeout", "parent"], required: [] },
  { action: "block.list", fields: [], required: [] },
  { action: "allowlist.list", fields: [], required: [] },
  { action: "trust.list", fields: [], required: [] },
  // Ticket 37 (task 4.4): workflow + pack/artifact ops, session
  // scope via the default registry scopes. Writes require `op`;
  // `body` is trimmed where the CLI front door trims it (fanout,
  // stage-artifact, leader.checkpoint; bin/bus.ts body list).
  // fanout's body stays a JSON string, parsed by the handler.
  { action: "claim", fields: ["op"], required: ["op"] },
  {
    action: "release-claim",
    fields: ["id", "op"],
    required: ["id", "op"],
  },
  {
    action: "fanout",
    fields: ["body", "op"],
    required: ["body", "op"],
    trim: ["body"],
  },
  { action: "cancel", fields: ["id", "op"], required: ["id", "op"] },
  { action: "swarm.status", fields: [], required: [] },
  {
    action: "swarm.init",
    fields: ["id", "epoch", "request", "verifier", "op"],
    required: ["id", "epoch", "op"],
  },
  {
    action: "swarm.close",
    fields: ["epoch", "op"],
    required: ["epoch", "op"],
  },
  { action: "tasks.list", fields: [], required: [] },
  {
    action: "tasks.add",
    fields: ["id", "title", "depends-on", "epoch", "op"],
    required: ["id", "epoch", "op"],
  },
  {
    action: "tasks.update",
    fields: ["id", "epoch", "depends-on", "state", "revision", "op"],
    required: ["id", "epoch", "op"],
  },
  {
    action: "tasks.verify",
    fields: ["id", "verdict", "revision", "project", "op"],
    required: ["id", "verdict", "revision", "op"],
  },
  { action: "leader.status", fields: [], required: [] },
  {
    action: "leader.claim",
    fields: ["epoch", "op"],
    required: ["op"],
  },
  {
    action: "leader.transfer",
    fields: ["to", "epoch", "op"],
    required: ["to", "epoch", "op"],
  },
  {
    action: "leader.release",
    fields: ["epoch", "op"],
    required: ["epoch", "op"],
  },
  {
    action: "leader.checkpoint",
    fields: ["body", "epoch", "op"],
    required: ["body", "epoch", "op"],
    trim: ["body"],
  },
  { action: "lease.list", fields: [], required: [] },
  {
    action: "lease.acquire",
    fields: ["resource", "op"],
    required: ["resource", "op"],
  },
  {
    action: "lease.renew",
    fields: ["resource", "op"],
    required: ["resource", "op"],
  },
  {
    action: "lease.release",
    fields: ["resource", "op"],
    required: ["resource", "op"],
  },
  {
    action: "lease.check",
    fields: ["resource"],
    required: ["resource"],
  },
  {
    action: "stage-artifact",
    fields: ["body", "op"],
    required: ["body", "op"],
    trim: ["body"],
  },
  { action: "context.show", fields: ["id"], required: ["id"] },
  {
    action: "context.list",
    fields: ["limit", "project"],
    required: [],
  },
  { action: "context.fork", fields: ["target"], required: ["target"] },
];
// Legacy MCP schema compatibility (FIX-D/H1) — the defined rule:
// Wire acceptance need not equal domain acceptance: the wire may be
// stricter (required vs domain-optional) and narrower (legacy inbox
// exposes no domain-only fields). Compatibility is the generated
// wire schema vs these frozen legacy shapes, plus the registry
// primitive types:
//  - every frozen field stays present with its identical JSON-schema
//    property (same primitive type and pattern);
//  - the required set is exactly the frozen required set (dropping
//    a field, making it optional, or adding a required field is
//    incompatible);
//  - new fields are allowed only as optional additions;
//  - every frozen non-`op` field stays defined in def.args with the
//    same primitive type (`op` is transport-only, never in def.args).
// Removing/renaming a frozen field or changing its type at either
// place rejects via check() -> MCP -32602 (existing error path); no
// fallback. Deliberate evolution updates this table, the transport
// spec, and the tests together.
const legacyFrozen: Record<
  string,
  {
    required: readonly string[];
    properties: Record<string, Record<string, string>>;
  }
> = {
  inbox: { required: [], properties: {} },
  status: { required: [], properties: {} },
  send: {
    required: ["to", "body", "op"],
    properties: {
      to: { type: "string" },
      body: { type: "string" },
      op: {
        type: "string",
        pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$",
      },
      kind: { type: "string" },
      subject: { type: "string" },
      priority: { type: "string" },
    },
  },
  ack: {
    required: ["id", "op"],
    properties: {
      id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$" },
      op: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$" },
    },
  },
};
const wireSchema = z.object({
  properties: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .optional(),
  required: z.array(z.string()).optional(),
});
export function assertLegacyCompat(
  action: string,
  generated: unknown,
  domain: unknown,
) {
  const frozen = legacyFrozen[action];
  if (!frozen) return;
  const gen = wireSchema.parse(generated),
    dom = wireSchema.parse(domain),
    props = gen.properties ?? {},
    bad = "legacy MCP schema incompatible";
  check(
    isDeepStrictEqual([...(gen.required ?? [])].sort(), [
      ...frozen.required,
    ].sort()),
    bad,
  );
  for (const [f, prop] of Object.entries(frozen.properties)) {
    check(isDeepStrictEqual(props[f], prop), bad);
    // Domain requiredness/minLength may differ (wire != domain);
    // the primitive type of a frozen field may not.
    if (f !== "op")
      check(dom.properties?.[f]?.["type"] === prop["type"], bad);
  }
}
function transportShape(def: CommandDef, spec: Transport) {
  // Schema-acceptance compat guard (task F2/H1 remainder): every
  // contract field except the transport-only `op` must be accepted
  // by the def's args schema itself (its JSON-schema properties),
  // not merely listed as a CLI positional.
  check(def.args instanceof z.ZodObject, "transport field drift");
  const accepted = def.args.shape;
  const fields: Record<string, z.ZodType<string | undefined>> = {};
  for (const f of spec.fields) {
    check(f === "op" || Object.hasOwn(accepted, f), "transport field drift");
    const required = spec.required.includes(f);
    let s: z.ZodType<string> =
      f === "state" && spec.action === "listen"
        ? z.enum(["on", "off"])
        : spec.trim?.includes(f)
          ? z.string().trim()
          : f === "id" || f === "op"
            ? name
            : z.string();
    fields[f] = required ? s : s.optional();
  }
  const shape = z.strictObject(fields);
  if (Object.hasOwn(legacyFrozen, spec.action))
    assertLegacyCompat(
      spec.action,
      z.toJSONSchema(shape),
      z.toJSONSchema(def.args),
    );
  return shape;
}
function toolFor(spec: Transport) {
  const def = registry.get(spec.action);
  if (!def?.mcp) return undefined;
  return {
    tool: def.mcp.tool ?? spec.action.replaceAll(".", "_"),
    action: spec.action,
    shape: transportShape(def, spec),
  };
}
function toolList() {
  return transport.flatMap((spec) => {
    const t = toolFor(spec);
    return t ? [t] : [];
  });
}
// Lock §37 Q4: tasks.verify is session-only over MCP. Its registry
// def keeps the default owner+session scopes (owner CLI keeps the
// human-verdict branch in builtin/work.ts), so this transport gate
// sits on top of the scope/describe intersection: non-session MCP
// callers neither list nor can call it. CLI/service are untouched.
function mcpAdmits(action: string, kind: Kind) {
  return action !== "tasks.verify" || kind === "session";
}
function recoveryTool(toolName: string, kind: Kind) {
  // Select the requested in-scope recovery contract first, by name
  // only; transportShape (and its legacy-compat assert) then runs
  // for that tool alone, so drift in any other tool cannot reject
  // a recovery call before it reaches the writer. Discovery paths
  // (toolList via loadTools) still build and validate every tool.
  const spec = transport.find((s) => {
    if (!recoveryActions.includes(s.action)) return false;
    const def = registry.get(s.action);
    return (
      !!def?.mcp &&
      (def.mcp.tool ?? s.action.replaceAll(".", "_")) === toolName &&
      def.scopes[kind] !== undefined
    );
  });
  return spec ? toolFor(spec) : undefined;
}
const message = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  id: z.union([z.string().max(128), z.int()]).optional(),
  params: z.unknown().optional(),
});
export async function mcp(call: (cmd: Command) => Promise<Reply>, kind: Kind) {
  // Enabled tools resolve from the writer catalogue queried via the
  // kernel `describe` read (task F2/H3), intersected with the
  // transport contracts and the caller's scopes. The query is
  // fail-closed: a failed/unparseable describe refuses the request
  // instead of falling back to this process's static registry list.
  // Standalone writers answer describe from their own loaded
  // registry, so the same path covers both modes.
  async function loadTools() {
    const d = await call(
      command.parse({ action: "describe", op: "read", args: {} }),
    );
    check(!d.code, "describe failed");
    const listed = new Map(
      describedCatalogue.parse(d.data).actions.map((a) => [a.action, a]),
    );
    return toolList().flatMap((t) => {
      const entry = listed.get(t.action),
        def = registry.get(t.action);
      if (
        !entry ||
        entry.tool !== t.tool ||
        !def ||
        !mcpAdmits(t.action, kind) ||
        def.scopes[kind] === undefined
      )
        return [];
      return [
        {
          ...t,
          access:
            typeof def.access === "function" ? def.access({}) : def.access,
        },
      ];
    });
  }
  let initialized = false,
    ready = false;
  async function emit(value: unknown) {
    if (!process.stdout.write(JSON.stringify(value) + "\n"))
      await once(process.stdout, "drain");
  }
  for await (const line of lines(process.stdin)) {
    let ref: string | number | null = null;
    try {
      const q = message.parse(JSON.parse(line));
      ref = q.id ?? null;
      if (
        q.method === "notifications/initialized" &&
        initialized &&
        ref === null
      ) {
        ready = true;
        continue;
      }
      if (ref === null) continue;
      const respond = (result: unknown) =>
        emit({ jsonrpc: "2.0", id: ref, result });
      switch (q.method) {
        case "initialize": {
          check(!initialized);
          const info = z
            .object({
              protocolVersion: z.enum([
                "2025-03-26",
                "2025-06-18",
                "2024-11-05",
              ]),
              capabilities: z.object({}),
              clientInfo: z.object({ name: z.string(), version: z.string() }),
            })
            .parse(q.params);
          initialized = true;
          await respond({
            protocolVersion: info.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "airlock", version: "0.1.0" },
          });
          break;
        }
        case "ping":
          await respond({});
          break;
        case "tools/list":
          check(ready);
          await respond({
            tools: (await loadTools()).map((t) => ({
              name: t.tool,
              inputSchema: z.toJSONSchema(t.shape),
              annotations: { readOnlyHint: t.access === "read" },
            })),
          });
          break;
        case "tools/call": {
          check(ready);
          const params = z
              .strictObject({
                name: z.string(),
                arguments: z.unknown(),
              })
              .parse(q.params);
          // §37 Q4 dispatch gate, mirroring the loadTools listing
          // gate above: refuse before any resolution path (recovery
          // or catalogue) so an owner-kind MCP caller cannot
          // dispatch tasks_verify. CLI is unaffected.
          check(
            params.name !== "tasks_verify" || kind === "session",
            "unknown tool",
          );
          const tool =
            // Fix-A recovery: recovery tools route on fixed transport contracts without describe (zero-start liveness would refuse before send backfills); writer still enforces enabled/scope at service, tools/list stays describe-authoritative.
            (kind === "session" || kind === "adapter"
              ? recoveryTool(params.name, kind)
              : undefined) ??
            (await loadTools()).find((t) => t.tool === params.name);
          // No hidden fallback (task F2), except recovery calls above:
          // they are an intentional catalogue exception resolved via
          // fixed transport contracts. Any other name the queried
          // writer catalogue does not list is not callable here.
          check(tool, "unknown tool");
          const args = z
              .record(z.string(), z.string())
              .parse(tool.shape.parse(params.arguments ?? {})),
            op = args["op"] ?? "read";
          delete args["op"];
          // Kernel wait (4.1) handles timeout/parent/coalescing; keep
          // the transport-level -32602 for a malformed timeout (H1).
          if (params.name === "wait" && args["timeout"] !== undefined)
            num(args["timeout"], 300, 0);
          const r = await call(
            command.parse({
              action: tool.action,
              op,
              args,
            }),
          );
          await respond({
            content: [{ type: "text", text: JSON.stringify(r.data) }],
            isError: r.code !== 0,
          });
          break;
        }
        default:
          await emit({
            jsonrpc: "2.0",
            id: ref,
            error: { code: -32601, message: "method not supported" },
          });
      }
    } catch {
      await emit({
        jsonrpc: "2.0",
        id: ref,
        error: { code: -32602, message: "invalid request" },
      });
    }
  }
}
