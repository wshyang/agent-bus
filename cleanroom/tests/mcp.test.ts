import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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
// Ticket 37 (task 4.4) minus sol HOLD HIGH1+HIGH2 removals
// (fanout, lease writes pending 4.4a/4.4b): the ticket-20 set plus
// the workflow and pack/artifact ops, in transport order (38).
// Refusals are omitted from
// tools/list (no unavailable stubs): context.create, model.*,
// trust mutations, register/rotate/heartbeat, attest.mint,
// describe, extensions.status and external commands stay absent.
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
  "claim",
  "release-claim",
  "cancel",
  "swarm_status",
  "swarm_init",
  "swarm_close",
  "tasks_list",
  "tasks_add",
  "tasks_update",
  "tasks_verify",
  "leader_status",
  "leader_claim",
  "leader_transfer",
  "leader_release",
  "leader_checkpoint",
  "lease_list",
  "lease_check",
  "stage-artifact",
  "context_show",
  "context_list",
  "context_fork",
];
const EXCLUDED_TOOLS = [
  "context_create",
  "model_set",
  "model_applied",
  "model_failed",
  "model_cleared",
  "trust_add",
  "trust_deny",
  "trust_revoke",
  "trust_project",
  "register",
  "rotate",
  "heartbeat",
  "attest_mint",
  "describe",
  "extensions_status",
  // sol HOLD: removed from MCP entirely (CLI unchanged).
  "fanout",
  "lease_acquire",
  "lease_renew",
  "lease_release",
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
  timeoutMs = 15000,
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
    timeout: timeoutMs,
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
  // Ticket 37 exclusions are omitted, not listed as unavailable.
  for (const name of EXCLUDED_TOOLS)
    assert.ok(
      !first.tools.some((x) => x.name === name),
      name + " must be absent from tools/list",
    );
  // sol HOLD removals: absent and uncallable in both modes
  // (exercise runs standalone + managed); lease reads stay listed
  // via TICKET20 above.
  const removed = batch(
    args,
    "b",
    ["fanout", "lease_acquire", "lease_renew", "lease_release"].map(
      (name) => ({
        name,
        arguments:
          name === "fanout"
            ? { body: "[]", op: "hold-" + name }
            : { resource: "src/x", op: "hold-" + name },
      }),
    ),
  );
  for (const [i, name] of [
    "fanout",
    "lease_acquire",
    "lease_renew",
    "lease_release",
  ].entries())
    assert.equal(removed.calls[i]?.code, -32602, name + " refused");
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

// Ticket 37 transport (task 4.4): new writes require `op`, unknown
// and excluded tools are refused with -32602, admitted reads/writes
// reach the handlers, and tasks.verify fails in the handler (not at
// the transport) when independence does not hold.
test("ticket-37 MCP transport: op required, exclusions refused, workflow ops admitted", async () => {
  const { args, call, issue } = lab("standalone");
  issue("a", "pi:x");
  issue("b", "claude:y");
  // Lease writes are CLI-only now (sol HOLD); acquire via CLI so
  // the admitted MCP lease reads below have a lease to report.
  call("b", "lease", "acquire", "src/x");
  const out = batch(args, "b", [
    { name: "lease_acquire", arguments: { resource: "src/x" } },
    { name: "fanout", arguments: { body: "[]" } },
    { name: "tasks_add", arguments: { id: "t1", epoch: "1" } },
    { name: "claim", arguments: { op: "claim-noop1" } },
    { name: "lease_acquire", arguments: { resource: "src/x", op: "lease1" } },
    { name: "lease_list", arguments: {} },
    { name: "lease_check", arguments: { resource: "src/x" } },
    { name: "lease_release", arguments: { resource: "src/x", op: "lease2" } },
    { name: "leader_status", arguments: {} },
    { name: "swarm_status", arguments: {} },
    { name: "tasks_list", arguments: {} },
    {
      name: "tasks_verify",
      arguments: { id: "t1", verdict: "approve", revision: "r1", op: "v1" },
    },
    {
      name: "fanout",
      arguments: {
        body: JSON.stringify([{ to: "pi:x", body: "fan1" }]),
        op: "fan1",
      },
    },
    { name: "stage-artifact", arguments: { body: "  staged-text  ", op: "stage1" } },
    { name: "no_such_tool", arguments: {} },
    { name: "context_create", arguments: { body: "x", op: "cc1" } },
    { name: "heartbeat", arguments: { state: "on", op: "hb1" } },
    { name: "describe", arguments: {} },
    { name: "lease_renew", arguments: { resource: "src/x", op: "lease3" } },
  ], 60000);
  // Writes without op are refused at the transport (-32602); the
  // sol-HOLD-removed tools are refused regardless of op.
  assert.equal(out.calls[0]?.code, -32602, "lease_acquire excluded");
  assert.equal(out.calls[1]?.code, -32602, "fanout excluded");
  assert.equal(out.calls[2]?.code, -32602, "tasks_add without op");
  // Admitted but nothing claimable: handler error reply, not -32602.
  assert.equal(out.calls[3]?.code, null);
  assert.equal(out.calls[3]?.isError, true);
  assert.equal(out.calls[4]?.code, -32602, "lease_acquire excluded");
  assert.match(out.calls[5]?.text ?? "", /src\/x/);
  assert.match(out.calls[6]?.text ?? "", /src\/x/);
  assert.equal(out.calls[7]?.code, -32602, "lease_release excluded");
  assert.match(out.calls[8]?.text ?? "", /"epoch"/);
  assert.match(out.calls[9]?.text ?? "", /"run"/);
  assert.match(out.calls[10]?.text ?? "", /"tasks"/);
  // tasks.verify: transport admits it, handler independence refuses.
  assert.equal(out.calls[11]?.code, null);
  assert.equal(out.calls[11]?.isError, true);
  assert.equal(out.calls[12]?.code, -32602, "fanout excluded");
  assert.match(out.calls[13]?.text ?? "", /"id"/);
  assert.doesNotMatch(out.calls[13]?.text ?? "", /  staged-text/);
  // Unknown and excluded tools: -32602, never listed.
  assert.equal(out.calls[14]?.code, -32602, "unknown tool");
  assert.equal(out.calls[15]?.code, -32602, "context_create excluded");
  assert.equal(out.calls[16]?.code, -32602, "heartbeat excluded");
  assert.equal(out.calls[17]?.code, -32602, "describe excluded");
  assert.equal(out.calls[18]?.code, -32602, "lease_renew excluded");
  const names = out.tools.map((x) => x.name);
  for (const name of EXCLUDED_TOOLS) assert.ok(!names.includes(name), name);
  // The staged artifact is visible through the admitted context reads.
  const staged = z
    .object({ id: z.string() })
    .parse(JSON.parse(out.calls[13]?.text ?? "{}"));
  const ctx = batch(args, "b", [
    { name: "context_show", arguments: { id: staged.id } },
    { name: "context_list", arguments: {} },
    { name: "context_fork", arguments: { target: staged.id } },
    { name: "context_show", arguments: {} },
  ], 60000);
  assert.match(ctx.calls[0]?.text ?? "", /staged-text/);
  assert.match(ctx.calls[1]?.text ?? "", new RegExp(staged.id));
  assert.match(ctx.calls[2]?.text ?? "", /"pack"|"via"/);
  assert.equal(ctx.calls[3]?.code, -32602, "context_show requires id");
  assert.doesNotMatch(JSON.stringify(call("a", "inbox")), /fan1/);
});

// Lock §37 Q4: tasks_verify is session-only over MCP. The owner
// catalogue inherits the default owner scope grant, so the MCP
// transport gate must omit it from an owner-kind tools/list and
// refuse an owner-kind tools/call with -32602, while a session
// caller still lists (and may call) it.
test("ticket-37 Q4: owner-kind MCP omits and refuses tasks_verify; session MCP admits it", () => {
  const { args, issue } = lab("standalone");
  issue("b", "claude:y");
  const owner = batch(
    args,
    "op",
    [
      {
        name: "tasks_verify",
        arguments: { id: "t1", verdict: "approve", revision: "r1", op: "owner-v1" },
      },
    ],
    60000,
  );
  assert.deepEqual(
    owner.tools.map((x) => x.name),
    TICKET20.filter((n) => n !== "tasks_verify"),
  );
  assert.equal(owner.calls[0]?.code, -32602, "owner MCP tasks_verify refused");
  const session = batch(args, "b", [], 60000);
  assert.deepEqual(session.tools.map((x) => x.name), TICKET20);
});

// 4.4 tier2-2: a profile DECLARED session but carrying the
// operator token authenticates as owner (service scope() already
// treats the operator token as owner), so MCP admission must use
// that authenticated kind: tasks_verify is absent from tools/list
// and refused on call, while the owner CLI human branch of
// tasks.verify still succeeds. A declared-owner profile with a
// non-operator token is still refused at credentials().
test("4.4 tier2-2: session-declared operator-token profile is owner over MCP", () => {
  const { args, call, run, dir } = lab("standalone");
  call(
    "op",
    "register",
    "agy:lead",
    "--pid",
    String(process.pid),
    "--project",
    "lab",
    "--role",
    "dev",
    "--vendor",
    "north",
    "--alias",
    "lead",
    "--out",
    join(dir, "lead"),
  );
  const ref = val(call("lead", "context", "create", "original"));
  const epoch = String(call("lead", "leader", "claim")["epoch"]);
  call(
    "lead",
    "swarm",
    "init",
    "demo",
    "--epoch",
    epoch,
    "--request",
    ref,
    "--verifier",
    "queue:any/review",
  );
  call("lead", "tasks", "add", "one", "--epoch", epoch);
  call(
    "lead",
    "tasks",
    "update",
    "one",
    "--epoch",
    epoch,
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  const task = () =>
    z
      .object({
        tasks: z.array(
          z.object({ id: z.string(), state: z.string(), reviewer: z.string() }),
        ),
      })
      .parse(call("lead", "tasks", "list"))
      .tasks.find((t) => t.id === "one");
  assert.equal(task()?.state, "in_review");
  const opProfile: unknown = JSON.parse(readFileSync(join(dir, "op"), "utf8"));
  assert.ok(typeof opProfile === "object" && opProfile !== null);
  writeFileSync(
    join(dir, "opsession"),
    JSON.stringify({ ...opProfile, kind: "session" }),
    { mode: 0o600 },
  );
  const forged = batch(
    args,
    "opsession",
    [
      {
        name: "tasks_verify",
        arguments: { id: "one", verdict: "approve", revision: "r1", op: "forged-v1" },
      },
    ],
    60000,
  );
  assert.ok(
    !forged.tools.some((x) => x.name === "tasks_verify"),
    "tasks_verify absent for authenticated owner",
  );
  assert.equal(forged.calls[0]?.code, -32602, "forged MCP tasks_verify refused");
  assert.equal(task()?.state, "in_review");
  // Owner CLI verify still takes the human branch.
  call("op", "tasks", "verify", "one", "approve", "r1", "--project", "lab");
  assert.equal(task()?.state, "done");
  assert.equal(task()?.reviewer, "human");
  // Declared owner + non-operator token: refused at credentials().
  writeFileSync(
    join(dir, "opforged"),
    JSON.stringify({ ...opProfile, token: "f".repeat(64) }),
    { mode: 0o600 },
  );
  assert.equal(run("opforged", ["status"], 2)["error"], "unauthorized");
});

// §37 Q4 end-to-end over MCP: with a task genuinely IN REVIEW at
// the matching revision, a same-vendor (non-independent) session
// verify is refused by the handler independence check (isError,
// not a transport -32602, task unchanged), and the independent
// claiming session's verify succeeds. Owner CLI verify of a
// second in-review task still takes the human branch.
test("ticket-37 Q4: in-review verify over MCP enforces independence", () => {
  const { args, call, run, dir } = lab("standalone");
  const register = (alias: string, id: string, vendor: string, role: string) =>
    call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      "lab",
      "--role",
      role,
      "--vendor",
      vendor,
      "--alias",
      alias,
      "--out",
      join(dir, alias),
    );
  register("same", "claude:same", "north", "review");
  register("independent", "claude:independent", "south", "review");
  register("lead", "agy:lead", "north", "dev");
  const ref = val(call("lead", "context", "create", "original"));
  const epoch = String(call("lead", "leader", "claim")["epoch"]);
  call(
    "lead",
    "swarm",
    "init",
    "demo",
    "--epoch",
    epoch,
    "--request",
    ref,
    "--verifier",
    "queue:any/review",
  );
  call("lead", "tasks", "add", "one", "--epoch", epoch);
  call(
    "lead",
    "tasks",
    "update",
    "one",
    "--epoch",
    epoch,
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  const task = (id: string) =>
    z
      .object({
        tasks: z.array(
          z.object({
            id: z.string(),
            state: z.string(),
            reviewer: z.string(),
            revision: z.string(),
          }),
        ),
      })
      .parse(call("lead", "tasks", "list"))
      .tasks.find((t) => t.id === id);
  assert.equal(task("one")?.state, "in_review");
  assert.equal(task("one")?.revision, "r1");
  // Same-vendor reviewer cannot claim the review mail (independence
  // in the claim filter), let alone verify it.
  run("same", ["claim"], 1);
  const review = call("independent", "claim");
  call("independent", "ack", val(review));
  // Owner-kind MCP: not listed, call refused at transport, no-op.
  const owner = batch(
    args,
    "op",
    [
      {
        name: "tasks_verify",
        arguments: { id: "one", verdict: "approve", revision: "r1", op: "owner-v1" },
      },
    ],
    60000,
  );
  assert.ok(!owner.tools.some((x) => x.name === "tasks_verify"));
  assert.equal(owner.calls[0]?.code, -32602);
  assert.equal(task("one")?.state, "in_review");
  // Same-vendor session over MCP: admitted by transport, refused
  // by the handler independence check, task unchanged.
  const same = batch(
    args,
    "same",
    [
      {
        name: "tasks_verify",
        arguments: { id: "one", verdict: "approve", revision: "r1", op: "same-v1" },
      },
    ],
    60000,
  );
  assert.ok(same.tools.some((x) => x.name === "tasks_verify"));
  assert.equal(same.calls[0]?.code, null);
  assert.equal(same.calls[0]?.isError, true);
  assert.match(same.calls[0]?.text ?? "", /"error":/);
  assert.equal(task("one")?.state, "in_review");
  assert.equal(task("one")?.reviewer, "");
  // Independent claiming session over MCP: verify succeeds.
  const independent = batch(
    args,
    "independent",
    [
      {
        name: "tasks_verify",
        arguments: { id: "one", verdict: "approve", revision: "r1", op: "ind-v1" },
      },
    ],
    60000,
  );
  assert.ok(independent.tools.some((x) => x.name === "tasks_verify"));
  assert.equal(independent.calls[0]?.code, null);
  assert.equal(independent.calls[0]?.isError, false);
  assert.match(independent.calls[0]?.text ?? "", /"state":"done"/);
  assert.match(
    independent.calls[0]?.text ?? "",
    /"reviewer":"claude:independent"/,
  );
  assert.equal(task("one")?.state, "done");
  assert.equal(task("one")?.reviewer, "claude:independent");
  // Owner CLI path is unchanged: human verdict on a second task.
  call("lead", "tasks", "add", "two", "--epoch", epoch);
  call(
    "lead",
    "tasks",
    "update",
    "two",
    "--epoch",
    epoch,
    "--state",
    "in_review",
    "--revision",
    "r2",
  );
  call(
    "op",
    "tasks",
    "verify",
    "two",
    "approve",
    "r2",
    "--project",
    "lab",
  );
  assert.equal(task("two")?.state, "done");
  assert.equal(task("two")?.reviewer, "human");
});

// sol HOLD HIGH1: fanout is removed from MCP entirely (CLI
// fanout is unchanged and covered elsewhere). It must be absent
// from tools/list, refused with -32602 on call, and deliver nothing.
test("ticket-37 MCP fanout: absent, refused, no delivery", () => {
  const { args, call, issue } = lab("standalone");
  issue("a", "pi:x");
  issue("b", "claude:y");
  const out = batch(
    args,
    "b",
    [
      {
        name: "fanout",
        arguments: {
          body: JSON.stringify([{ to: "pi:x", body: "fan-replay-1" }]),
          op: "fan-replay1",
        },
      },
    ],
    60000,
  );
  assert.ok(!out.tools.some((x) => x.name === "fanout"));
  assert.equal(out.calls[0]?.code, -32602, "fanout refused");
  assert.doesNotMatch(JSON.stringify(call("a", "inbox")), /fan-replay-1/);
});

// Disabled builtins drop out of the describe-derived catalogue, so
// their tools are absent from tools/list and refused on call even
// though the transport contracts exist (fail-closed loadTools).
test("ticket-37 MCP: --no-extensions excludes disabled builtin tools", () => {
  const { args, issue } = lab("standalone");
  issue("b", "claude:y");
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
      params: { name: "claim", arguments: { op: "c1" } },
    },
    {
      id: 101,
      method: "tools/call",
      params: { name: "lease_acquire", arguments: { resource: "r", op: "l1" } },
    },
  ];
  const r = spawnSync(process.execPath, args("b", "mcp", "--no-extensions"), {
    encoding: "utf8",
    input:
      reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
      "\n",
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
  const names = toolList.parse(byId.get(2)?.result).tools.map((x) => x.name);
  for (const gone of ["claim", "lease_acquire", "send", "inbox", "fanout"])
    assert.ok(!names.includes(gone), gone + " excluded when builtin disabled");
  assert.ok(names.includes("status"), "kernel tools remain");
  assert.ok(names.includes("wait"), "kernel tools remain");
  assert.equal(byId.get(100)?.error?.code, -32602);
  assert.equal(byId.get(101)?.error?.code, -32602);
});

test("ticket-20 MCP over stdio, standalone", async (t) => {
  await exercise(t, "standalone");
});
test("ticket-20 MCP over stdio, managed", async (t) => {
  await exercise(t, "managed");
});

// Tier2 nested-mail fence over MCP: managed tasks_update to
// in_review resolves its review recipient (the swarm verifier)
// inside the handler, bypassing the outer args.to fence. The
// kernel send must refuse it with the fence fault, admitted by
// the transport (isError, not -32602), task state unchanged.
test("tier2: managed MCP tasks_update queue verifier refused atomically", async (t) => {
  const { args, call, child, dir } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  const register = (alias: string, id: string, vendor: string, role: string) =>
    call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      "lab",
      "--role",
      role,
      "--vendor",
      vendor,
      "--alias",
      alias,
      "--out",
      join(dir, alias),
    );
  register("lead", "agy:lead", "north", "dev");
  register("rev", "claude:rev", "south", "review");
  const epoch = String(call("lead", "leader", "claim")["epoch"]);
  call(
    "lead",
    "swarm",
    "init",
    "demo",
    "--epoch",
    epoch,
    "--verifier",
    "queue:any/review",
  );
  call("lead", "tasks", "add", "one", "--epoch", epoch);
  const out = batch(
    args,
    "lead",
    [
      {
        name: "tasks_update",
        arguments: {
          id: "one",
          epoch,
          state: "in_review",
          revision: "r1",
          op: "tier2-mcp-1",
        },
      },
    ],
    60000,
  );
  assert.equal(out.calls[0]?.code, null, "handler fault, not transport");
  assert.equal(out.calls[0]?.isError, true);
  assert.match(out.calls[0]?.text ?? "", /managed workflow disabled/);
  const task = z
    .object({
      tasks: z.array(
        z.object({ id: z.string(), state: z.string(), review: z.string() }),
      ),
    })
    .parse(call("lead", "tasks", "list"))
    .tasks.find((x) => x.id === "one");
  assert.equal(task?.state, "pending");
  assert.equal(task?.review, "");
});
