import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lab, ready, ended, val } from "./util.ts";
import { decode, type State } from "../src/domain.ts";
import { open } from "../src/storage.ts";

// Fix-A recovery: a valid session whose stored start is all-zero (or an
// expired adapter) must recover via heartbeat/send without describe
// refusing first; non-recovery calls stay describe-gated. The writer
// home disables builtin:usage for the disabled-builtin check below.
const home = realpathSync(mkdtempSync(join(tmpdir(), "fixa-recovery-")));
chmodSync(home, 0o700);
writeFileSync(
  join(home, "settings.json"),
  JSON.stringify({ extensions: ["-builtin:usage"] }),
  { mode: 0o600 },
);
process.env["AGENT_BUS_TS_HOME"] = home;

const ZERO = "0".repeat(64),
  WINDOW = 300000;

function mutate(root: string, initRoot: string, fn: (s: State) => void) {
  const store = open(root, initRoot, true);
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
}
async function zeroStartLab(t: test.TestContext) {
  const L = lab("managed");
  const d = L.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  L.issue("a", "pi:x");
  L.issue("b", "claude:y");
  d.kill();
  await ended(d);
  mutate(L.root, val(L.init, "root"), (s) => {
    const p = s.peers.find((x) => x.alias === "a");
    assert.ok(p);
    p.start = ZERO;
  });
  const d2 = L.child("op", "daemon", "start");
  t.after(() => d2.kill());
  await ready(d2);
  return L;
}

test("managed CLI: legacy-zero start send backfills without describe", async (t) => {
  const { call, run } = await zeroStartLab(t);
  // Non-recovery still describe-gated and refused before backfill.
  assert.equal(run("a", ["whoami"], 2)["error"], "stale binding");
  const sent = call("a", "send", "@b", "recovered", "--op", "rec1");
  assert.equal(typeof sent["id"], "string");
  // Backfill persisted: the describe-gated whoami now verifies.
  assert.equal(call("a", "whoami")["verified"], true);
  assert.match(JSON.stringify(call("b", "inbox")), /recovered/);
});

test("managed MCP: legacy-zero start send succeeds (list stays describe-gated)", async (t) => {
  const { args, call } = await zeroStartLab(t);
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
        arguments: { to: "claude:y", body: "mcp-recovered", op: "mcp-rec1" },
      },
    },
  ];
  const r = spawnSync(process.execPath, args("a", "mcp"), {
    encoding: "utf8",
    input:
      reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
      "\n",
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  const line = z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.int(), z.string()]).optional(),
    result: z.unknown().optional(),
    error: z.strictObject({ code: z.int(), message: z.string() }).optional(),
  });
  const byId = new Map(
    r.stdout
      .trim()
      .split("\n")
      .map((s) => line.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  assert.equal(
    byId.get(2)?.error?.code,
    -32602,
    "tools/list remains describe-authoritative",
  );
  const result = z
    .object({
      content: z.array(z.object({ text: z.string() })),
      isError: z.boolean(),
    })
    .parse(byId.get(100)?.result);
  assert.equal(result.isError, false);
  assert.match(result.content[0]?.text ?? "", /priority/);
  assert.equal(call("a", "whoami")["verified"], true);
  assert.match(JSON.stringify(call("b", "inbox")), /mcp-recovered/);
  // Post-recovery: a fresh discovery-first session can now list, then
  // call. tools/list stays describe-authoritative (no static list).
  const reqs2 = [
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
      id: 3,
      method: "tools/call",
      params: {
        name: "send",
        arguments: { to: "claude:y", body: "post-recovery-listed", op: "mcp-rec2" },
      },
    },
  ];
  const r2 = spawnSync(process.execPath, args("a", "mcp"), {
    encoding: "utf8",
    input:
      reqs2.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
      "\n",
    timeout: 15000,
  });
  assert.equal(r2.status, 0, r2.stderr);
  const byId2 = new Map(
    r2.stdout
      .trim()
      .split("\n")
      .map((s) => line.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  assert.equal(byId2.get(2)?.error, undefined, "tools/list succeeds after recovery");
  const listed = z
    .object({ tools: z.array(z.object({ name: z.string() })) })
    .parse(byId2.get(2)?.result);
  assert.deepEqual(
    listed.tools.slice(0, 4).map((x) => x.name),
    ["inbox", "status", "send", "ack"],
  );
  const result2 = z
    .object({
      content: z.array(z.object({ text: z.string() })),
      isError: z.boolean(),
    })
    .parse(byId2.get(3)?.result);
  assert.equal(result2.isError, false);
  assert.match(JSON.stringify(call("b", "inbox")), /post-recovery-listed/);
});

test("managed CLI: expired adapter heartbeat succeeds", async (t) => {
  const { child, call, dir, issue, root, init } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call(
    "op",
    "grant",
    "adapter",
    "pi:x",
    "--project",
    "lab",
    "--package",
    "a".repeat(64),
    "--out",
    dir + "/adapter",
  );
  d.kill();
  await ended(d);
  mutate(root, val(init, "root"), (s) => {
    const p = s.peers.find((x) => x.alias === "a");
    assert.ok(p);
    p.seen -= WINDOW + 1000;
  });
  const d2 = child("op", "daemon", "start");
  t.after(() => d2.kill());
  await ready(d2);
  const seenOf = (alias: string) => {
    const peers = z
      .object({
        peers: z.array(z.object({ alias: z.string(), live: z.boolean() })),
      })
      .parse(call("b", "peers")).peers;
    const p = peers.find((x) => x.alias === alias);
    assert.ok(p);
    return p.live;
  };
  assert.equal(seenOf("a"), false);
  const hb = call("adapter", "heartbeat", "idle");
  assert.ok(z.number().parse(hb["seen"]) > Date.now() - WINDOW);
  assert.equal(seenOf("a"), true);
});

test("disabled builtin unchanged for non-recovery managed commands", async (t) => {
  const { child, call, run, issue } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  // usage.summary is not a recovery action: the describe-mapped relay
  // still refuses it as unknown, exactly as before.
  assert.match(
    JSON.stringify(run("a", ["usage", "summary"], 2)),
    /unknown command/,
  );
  // Kernel + enabled messaging recovery command still work.
  assert.ok(Array.isArray(call("a", "peers")["peers"]));
  const sent = call("a", "send", "@b", "still-works", "--op", "rec-usage1");
  assert.equal(typeof sent["id"], "string");
});
