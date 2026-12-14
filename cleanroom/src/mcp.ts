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
  const fields: Record<string, z.ZodType<string | undefined>> = {};
  for (const f of spec.fields) {
    check(f === "op" || def.positional.includes(f), "transport field drift");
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
  // Enabled tools resolve from the writer-process registry (the catalogue
  // the serving writer loaded: writer settings via the extension
  // loader, task 5.3/H3) intersected with the caller's scopes; no
  // positional discovery and no describe round trip on this front door.
  // Computed here, not at import, so a standalone writer that loaded
  // extensions before calling mcp() sees the filtered catalogue.
  const enabledTools = toolList().filter(
      (t) => registry.get(t.action)?.scopes[kind] !== undefined,
    ),
    byTool = new Map(enabledTools.map((t) => [t.tool, t]));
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
            tools: enabledTools.map((t) => ({
              name: t.tool,
              inputSchema: z.toJSONSchema(t.shape),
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
            tool = byTool.get(params.name);
          if (!tool) {
            // External action (task 5.5): resolve through `describe`;
            // only mcp-flagged externals in the caller's scope-filtered
            // catalogue are callable, and writes require explicit op.
            // No transport contract exists for externals, so nothing
            // new is added to tools/list (task 1.6 model).
            const d = await call(
              command.parse({ action: "describe", op: "read", args: {} }),
            );
            check(!d.code);
            const entry = describedCatalogue
              .parse(d.data)
              .actions.find((x) => x.tool === params.name);
            check(entry);
            const raw = z
              .record(z.string(), z.string())
              .parse(params.arguments ?? {});
            const xop = raw["op"];
            check(entry.access !== "write" || xop);
            delete raw["op"];
            for (const key of Object.keys(raw))
              check(
                entry.positional.includes(key) ||
                  entry.flags.includes(key),
              );
            const r = await call(
              command.parse({
                action: entry.action,
                op: xop ?? "read",
                args: raw,
              }),
            );
            await respond({
              content: [{ type: "text", text: JSON.stringify(r.data) }],
              isError: r.code !== 0,
            });
            break;
          }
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
