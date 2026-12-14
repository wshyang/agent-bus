import { z } from "zod";
import {
  check,
  name,
  num,
  owner,
  command,
  type Command,
  type Reply,
} from "./common.ts";
import { lines } from "./wire.ts";
import { registry, type Kind } from "./registry.ts";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
// Transport contracts: these shapes, not the registry arg schemas, define
// what MCP accepts. The first four are the frozen legacy shapes (op
// handling, trim, empty-input and auto-ack semantics included); the
// registry contributes only the tool -> action mapping and, through its
// scopes, which tools the caller's kind may see (task 4.3 / ticket 20).
const shapes = {
  inbox: z.strictObject({}),
  status: z.strictObject({}),
  send: z.strictObject({
    to: z.string(),
    body: z.string().trim(),
    op: name,
    kind: z.string().optional(),
    subject: z.string().optional(),
    priority: z.string().optional(),
  }),
  ack: z.strictObject({ id: name, op: name }),
  reply: z.strictObject({
    id: name,
    body: z.string().trim(),
    op: name,
    kind: z.string().optional(),
    subject: z.string().optional(),
    priority: z.string().optional(),
    artifact: z.string().optional(),
  }),
  post: z.strictObject({
    body: z.string().trim(),
    op: name,
    kind: z.string().optional(),
    subject: z.string().optional(),
    priority: z.string().optional(),
    artifact: z.string().optional(),
  }),
  board: z.strictObject({
    offset: z.string().optional(),
    limit: z.string().optional(),
  }),
  thread: z.strictObject({
    id: name,
    offset: z.string().optional(),
    limit: z.string().optional(),
  }),
  peers: z.strictObject({}),
  whoami: z.strictObject({}),
  listen: z.strictObject({ state: z.enum(["on", "off"]), op: name }),
  quota_pause: z.strictObject({ op: name }),
  quota_resume: z.strictObject({ op: name }),
  wait: z.strictObject({
    timeout: z.string().optional(),
    parent: z.string().optional(),
  }),
  block_list: z.strictObject({}),
  allowlist_list: z.strictObject({}),
  trust_list: z.strictObject({}),
};
const shapeMap = new Map(Object.entries(shapes));
const actions = new Map(
  registry
    .all()
    .filter((d) => d.mcp)
    .map((d) => [d.mcp?.tool ?? d.action, d.action]),
);
const message = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  id: z.union([z.string().max(128), z.int()]).optional(),
  params: z.unknown().optional(),
});
export async function mcp(call: (cmd: Command) => Promise<Reply>, kind: Kind) {
  // Enabled tools resolve from the writer-process registry (the catalogue
  // the serving writer loaded) intersected with the caller's scopes; no
  // positional discovery and no describe round trip on this front door.
  const enabled = (tool: string) => {
      const action = actions.get(tool),
        def = action ? registry.get(action) : undefined;
      return !!def && def.scopes[kind] !== undefined && shapeMap.has(tool);
    },
    tools = Object.keys(shapes).filter(enabled);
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
            tools: tools.map((n) => {
              const s = shapeMap.get(n);
              check(s);
              return { name: n, inputSchema: z.toJSONSchema(s) };
            }),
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
            shape = shapeMap.get(params.name);
          check(shape && enabled(params.name));
          const args = z
              .record(z.string(), z.string())
              .parse(shape.parse(params.arguments ?? {})),
            op = args["op"] ?? "read";
          delete args["op"];
          let r: Reply;
          if (params.name === "wait") {
            // Front-door wait (as in bin/bus.ts) until kernel wait (4.1):
            // poll inbox, honouring an optional parent pid.
            const until =
              Date.now() + num(args["timeout"] ?? "30", 300, 0) * 1000;
            r = { code: 0, data: { messages: [] } };
            for (;;) {
              if (args["parent"]) {
                try {
                  owner(args["parent"]);
                } catch {
                  r = { code: 3, data: { error: "parent gone" } };
                  break;
                }
              }
              r = await call(
                command.parse({ action: "inbox", op: "read", args: {} }),
              );
              if (
                r.code ||
                (Array.isArray(r.data["messages"]) &&
                  r.data["messages"].length > 0) ||
                Date.now() >= until
              )
                break;
              await sleep(250);
            }
            if (!r.code && !r.data["messages"]) r.data["messages"] = [];
          } else {
            r = await call(
              command.parse({
                action: actions.get(params.name) ?? params.name,
                op,
                args,
              }),
            );
          }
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
