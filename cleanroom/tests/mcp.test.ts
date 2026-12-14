import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ended, lab, ready, val } from "./util.ts";
import { assertLegacyCompat } from "../src/mcp.ts";
import { registry } from "../src/registry.ts";
import { decode, type State } from "../src/domain.ts";
import { open } from "../src/storage.ts";

type Call = { name: string; arguments: unknown };
type Out = {
  tools: {
    name: string;
    inputSchema: unknown;
    annotations: { readOnlyHint: boolean };
  }[];
  calls: { text: string; isError: boolean; code: number | null }[];
};
const line = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.int(), z.string()]).optional(),
  result: z.unknown().optional(),
  error: z.strictObject({ code: z.int(), message: z.string() }).optional(),
});
const toolList = z.object({
  tools: z.array(
    z.strictObject({
      name: z.string(),
      inputSchema: z.unknown(),
      annotations: z.strictObject({ readOnlyHint: z.boolean() }),
    }),
  ),
});
const callResult = z.object({
  content: z.array(z.object({ text: z.string() })),
  isError: z.boolean(),
});
// Frozen legacy schemas (task 4.3 / H1): the stdio tools/list entries for
// inbox, status, send and ack must stay byte-identical to the pre-4.3 four.
const LEGACY = {
  inbox: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  status: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  send: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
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
    required: ["to", "body", "op"],
    additionalProperties: false,
  },
  ack: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$" },
      op: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$" },
    },
    required: ["id", "op"],
    additionalProperties: false,
  },
} as const;
const TICKET20 = [
  "inbox",
  "status",
  "send",
  "ack",
  "reply",
  "post",
  "board",
  "thread",
  "peers",
  "whoami",
  "listen",
  "quota_pause",
  "quota_resume",
  "wait",
  "block_list",
  "allowlist_list",
  "trust_list",
];

// FIX-D/H1 rule (see src/mcp.ts): frozen fields keep identical
// property schemas, required set is exact, additions optional-only,
// registry (def.args) primitive types for frozen fields unchanged.
// The LEGACY snapshot above remains the exact current wire freeze.
test("legacy MCP compat guard rejects drift, allows optional addition", () => {
  const domainOf = (action: string) => {
    const def = registry.get(action);
    assert.ok(def, action);
    return z.toJSONSchema(def.args);
  };
  for (const n of ["inbox", "status", "send", "ack"] as const)
    assert.doesNotThrow(() =>
      assertLegacyCompat(n, LEGACY[n], domainOf(n)),
    );
  const send = LEGACY.send,
    without = (k: string) =>
      Object.fromEntries(
        Object.entries(send.properties).filter(([f]) => f !== k),
      );
  // Drop a required field / a frozen optional field from the wire.
  assert.throws(() =>
    assertLegacyCompat(
      "send",
      { ...send, properties: without("to") },
      domainOf("send"),
    ),
  );
  assert.throws(() =>
    assertLegacyCompat(
      "send",
      { ...send, properties: without("kind") },
      domainOf("send"),
    ),
  );
  // Required field made optional; new required field added.
  assert.throws(() =>
    assertLegacyCompat(
      "send",
      { ...send, required: ["body", "op"] },
      domainOf("send"),
    ),
  );
  assert.throws(() =>
    assertLegacyCompat(
      "send",
      {
        ...send,
        properties: { ...send.properties, extra: { type: "string" } },
        required: [...send.required, "extra"],
      },
      domainOf("send"),
    ),
  );
  // Primitive type changed in the generated wire schema.
  assert.throws(() =>
    assertLegacyCompat(
      "send",
      {
        ...send,
        properties: { ...send.properties, to: { type: "number" } },
      },
      domainOf("send"),
    ),
  );
  // Primitive type changed / field dropped in registry def.args.
  const domainProps = {
    body: { type: "string" },
    kind: { type: "string" },
    subject: { type: "string" },
    priority: { type: "string" },
  };
  assert.throws(() =>
    assertLegacyCompat("send", send, {
      properties: { ...domainProps, to: { type: "number" } },
    }),
  );
  assert.throws(() =>
    assertLegacyCompat("send", send, { properties: domainProps }),
  );
  // Adding an optional field is compatible.
  assert.doesNotThrow(() =>
    assertLegacyCompat(
      "send",
      {
        ...send,
        properties: { ...send.properties, extra: { type: "string" } },
      },
      domainOf("send"),
    ),
  );
});

function batch(
  args: (p: string, ...a: string[]) => string[],
  profile: string,
  calls: Call[],
): Out {
  const reqs = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fake", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    ...calls.map((c, i) => ({
      id: 100 + i,
      method: "tools/call",
      params: { name: c.name, arguments: c.arguments },
    })),
  ];
  const r = spawnSync(process.execPath, args(profile, "mcp"), {
    encoding: "utf8",
    input: reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") + "\n",
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  const byId = new Map(
    r.stdout
      .trim()
      .split("\n")
      .map((s) => line.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  const listed = byId.get(2);
  assert.ok(listed);
  return {
    tools: toolList.parse(listed.result).tools,
    calls: calls.map((_, i) => {
      const resp = byId.get(100 + i);
      assert.ok(resp);
      if (resp.error)
        return { text: "", isError: true, code: resp.error.code };
      const res = callResult.parse(resp.result);
      return {
        text: res.content[0]?.text ?? "",
        isError: res.isError,
        code: null,
      };
    }),
  };
}

async function exercise(t: TestContext, mode: string) {
  const { child, call, issue, args } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:x");
  issue("b", "claude:y");
  const sent = call("a", "send", "@b", "hello", "--op", "item");

  const first = batch(args, "b", [
    { name: "inbox", arguments: {} },
    { name: "inbox", arguments: { "auto-ack": "true" } },
    { name: "send", arguments: {} },
    { name: "ack", arguments: { id: sent["id"] } },
    { name: "whoami", arguments: {} },
    { name: "peers", arguments: {} },
    { name: "claim", arguments: {} },
  ]);
  assert.deepEqual(
    first.tools.map((x) => x.name),
    TICKET20,
  );
  for (const name of ["inbox", "status", "send", "ack"] as const) {
    const schema = first.tools.find((x) => x.name === name)?.inputSchema;
    assert.deepEqual(schema, LEGACY[name], name);
    assert.equal(JSON.stringify(schema), JSON.stringify(LEGACY[name]), name);
  }
  assert.match(first.calls[0]?.text ?? "", /hello/);
  assert.equal(first.calls[1]?.code, -32602);
  assert.equal(first.calls[2]?.code, -32602);
  assert.equal(first.calls[3]?.code, -32602);
  assert.equal(first.calls[6]?.code, -32602);
  assert.match(first.calls[4]?.text ?? "", /claude:y/);
  assert.match(first.calls[5]?.text ?? "", /pi:x/);
  // Refused ack (no op) committed nothing.
  assert.equal(
    JSON.stringify(call("b", "inbox")).split("hello").length,
    2,
  );

  const acked = batch(args, "b", [
    { name: "ack", arguments: { id: sent["id"], op: "ack1" } },
  ]);
  assert.match(acked.calls[0]?.text ?? "", /acked/);
  assert.deepEqual(call("b", "inbox"), { messages: [] });

  const sent2 = batch(args, "b", [
    {
      name: "send",
      arguments: { to: "pi:x", body: "  world  ", op: "same" },
    },
    { name: "send", arguments: { to: "", body: "x", op: "empty1" } },
  ]);
  assert.match(sent2.calls[0]?.text ?? "", /priority/);
  // Legacy: empty to passes the transport shape, then front-door
  // validate() refuses it, which the MCP loop reports as -32602.
  assert.equal(sent2.calls[1]?.code, -32602);
  const aInbox = JSON.stringify(call("a", "inbox"));
  assert.match(aInbox, /"world"/);
  assert.doesNotMatch(aInbox, /  world/);
  // CLI replay of the same op returns the original id, no duplicate.
  const replay = call("b", "send", "pi:x", "world", "--op", "same");
  assert.match(JSON.stringify(replay), /priority/);
  assert.equal(JSON.stringify(call("a", "inbox")).split("world").length, 2);

  const q = call("a", "send", "@b", "question", "--op", "q1");
  const thread = batch(args, "b", [
    {
      name: "reply",
      arguments: { id: q["id"], body: "re1", op: "reply1" },
    },
    { name: "post", arguments: { body: "boardpost", op: "post1" } },
    { name: "thread", arguments: { id: q["id"] } },
    { name: "board", arguments: {} },
    { name: "reply", arguments: { id: q["id"], body: "x" } },
  ]);
  assert.match(thread.calls[0]?.text ?? "", /re1|parent/);
  assert.match(thread.calls[1]?.text ?? "", /priority/);
  assert.match(thread.calls[2]?.text ?? "", /question/);
  assert.match(thread.calls[2]?.text ?? "", /re1/);
  assert.match(thread.calls[3]?.text ?? "", /boardpost/);
  assert.equal(thread.calls[4]?.code, -32602);

  const lens = batch(args, "b", [
    { name: "listen", arguments: { state: "on", op: "listen1" } },
    { name: "listen", arguments: { state: "off" } },
    { name: "whoami", arguments: {} },
    { name: "quota_pause", arguments: { op: "qp1" } },
    { name: "quota_resume", arguments: { op: "qr1" } },
    { name: "block_list", arguments: {} },
    { name: "allowlist_list", arguments: {} },
    { name: "trust_list", arguments: {} },
    { name: "listen", arguments: { state: "off", op: "listen2" } },
  ]);
  assert.match(lens.calls[0]?.text ?? "", /"listen":true/);
  assert.equal(lens.calls[1]?.code, -32602);
  assert.match(lens.calls[2]?.text ?? "", /"listen":true/);
  assert.match(lens.calls[3]?.text ?? "", /"paused":true/);
  assert.match(lens.calls[4]?.text ?? "", /"paused":false/);
  assert.match(lens.calls[5]?.text ?? "", /"block":\[\]/);
  assert.match(lens.calls[6]?.text ?? "", /"allow"/);
  assert.match(lens.calls[7]?.text ?? "", /"trust"/);
  assert.match(lens.calls[8]?.text ?? "", /"listen":false/);

  call("b", "ack", val(q), "--op", "ackq1");
  // Kernel wait is listen-gated (4.1b): b must listen to receive.
  call("b", "listen", "on");
  const waits = batch(args, "b", [
    { name: "wait", arguments: { timeout: "0" } },
    { name: "wait", arguments: { timeout: "abc" } },
  ]);
  assert.match(waits.calls[0]?.text ?? "", /"messages":\[\]/);
  assert.equal(waits.calls[1]?.code, -32602);

  call("a", "send", "@b", "later", "--op", "later1");
  const delivered = batch(args, "b", [
    { name: "wait", arguments: { timeout: "5" } },
  ]);
  assert.match(delivered.calls[0]?.text ?? "", /later/);
}

// Fix-D2: when ack's schema drifts in the MCP front door while
// send stays intact, a legacy-zero session's direct recovery send
// must still reach the writer (only the requested contract is
// validated); tools/list and non-recovery calls stay fail-closed.
// Drift is injected into the MCP subprocess only via --import, so
// the writer daemon keeps the intact catalogue, as in real drift.
test("ack drift does not block legacy-zero recovery send; discovery fails closed", async (t) => {
  const { args, call, child, dir, issue, root, init } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  d.kill();
  await ended(d);
  const mutate = (fn: (s: State) => void) => {
    const store = open(root, val(init, "root"), true);
    try {
      const row = store.db
        .prepare("SELECT body FROM project WHERE name='lab'")
        .get();
      assert.ok(row);
      const s = decode(z.string().parse(row["body"]));
      fn(s);
      store.db
        .prepare("UPDATE project SET body=? WHERE name='lab'")
        .run(JSON.stringify(s));
    } finally {
      store.close();
    }
  };
  mutate((s) => {
    const p = s.peers.find((x) => x.alias === "a");
    assert.ok(p);
    p.start = "0".repeat(64);
  });
  const d2 = child("op", "daemon", "start");
  t.after(() => d2.kill());
  await ready(d2);
  const drift = join(dir, "drift-ack.mjs");
  writeFileSync(
    drift,
    [
      `import { z } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "node_modules/zod/index.js")).href)};`,
      `import { registry } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/registry.ts")).href)};`,
      `const ack = registry.get("ack");`,
      `if (!ack) throw new Error("ack def missing");`,
      `ack.args = z.strictObject({ id: z.number().optional() });`,
    ].join("\n"),
  );
  const reqs = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fake", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    {
      id: 100,
      method: "tools/call",
      params: {
        name: "send",
        arguments: {
          to: "claude:y",
          body: "drift-recovered",
          op: "drift-rec1",
        },
      },
    },
    {
      id: 101,
      method: "tools/call",
      params: { name: "inbox", arguments: {} },
    },
  ];
  const r = spawnSync(
    process.execPath,
    ["--import", drift, ...args("a", "mcp")],
    {
      encoding: "utf8",
      input:
        reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
        "\n",
      timeout: 15000,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const byId = new Map(
    r.stdout
      .trim()
      .split("\n")
      .map((s) => line.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  assert.equal(byId.get(2)?.error?.code, -32602, "tools/list fails closed");
  const result = callResult.parse(byId.get(100)?.result);
  assert.equal(result.isError, false);
  assert.match(result.content[0]?.text ?? "", /priority/);
  assert.equal(
    byId.get(101)?.error?.code,
    -32602,
    "non-recovery stays fail-closed",
  );
  assert.equal(call("a", "whoami")["verified"], true);
  assert.match(JSON.stringify(call("b", "inbox")), /drift-recovered/);
});

test("ticket-20 MCP over stdio, standalone", async (t) => {
  await exercise(t, "standalone");
});
test("ticket-20 MCP over stdio, managed", async (t) => {
  await exercise(t, "managed");
});
