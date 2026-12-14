import { z } from "zod";
import { check, name, command, type Command, type Reply } from "./common.ts";
import { lines } from "./wire.ts";
import { once } from "node:events";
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
};
const message = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  id: z.union([z.string().max(128), z.int()]).optional(),
  params: z.unknown().optional(),
});
export async function mcp(call: (cmd: Command) => Promise<Reply>) {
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
            tools: Object.entries(shapes).map(([n, s]) => ({
              name: n,
              inputSchema: z.toJSONSchema(s),
            })),
          });
          break;
        case "tools/call": {
          check(ready);
          const params = z
            .strictObject({
              name: z.enum(["inbox", "status", "send", "ack"]),
              arguments: z.unknown(),
            })
            .parse(q.params);
          const args = z
              .record(z.string(), z.string())
              .parse(shapes[params.name].parse(params.arguments ?? {})),
            op = args["op"] ?? "read";
          delete args["op"];
          const r = await call(
            command.parse({ action: params.name, op, args }),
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
