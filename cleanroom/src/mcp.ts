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
];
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
      f === "state"
        ? z.enum(["on", "off"])
        : spec.trim?.includes(f)
          ? z.string().trim()
          : f === "id" || f === "op"
            ? name
            : z.string();
    fields[f] = required ? s : s.optional();
  }
  return z.strictObject(fields);
}
function toolList() {
  return transport.flatMap((spec) => {
    const def = registry.get(spec.action);
    if (!def?.mcp) return [];
    return [
      {
        tool: def.mcp.tool ?? spec.action.replaceAll(".", "_"),
        action: spec.action,
        shape: transportShape(def, spec),
      },
    ];
  });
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
              .parse(q.params),
            // Fix-A recovery: recovery tools route on fixed transport contracts without describe (zero-start liveness would refuse before send backfills); writer still enforces enabled/scope at service, tools/list stays describe-authoritative.
            tool =
              ((kind === "session" || kind === "adapter")
                ? toolList().find(
                    (t) =>
                      t.tool === params.name &&
                      recoveryActions.includes(t.action) &&
                      registry.get(t.action)?.scopes[kind] !== undefined,
                  )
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
