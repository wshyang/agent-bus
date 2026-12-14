import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lab, ready, parse } from "./util.ts";
test("mixed stdio MCP and non-MCP, shared receipt, explicit ACK", async (t) => {
  const { child, call, issue, args } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  const sent = call("a", "send", "@b", "hello", "--op", "item");
  function mcp(name: string, params: unknown) {
    const input =
      [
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
        { id: 2, method: "tools/call", params: { name, arguments: params } },
      ]
        .map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" }))
        .join("\n") + "\n";
    const r = spawnSync(process.execPath, args("b", "mcp"), {
      encoding: "utf8",
      input,
      timeout: 6000,
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 2);
    return JSON.stringify(parse(lines[1] ?? ""));
  }
  assert.match(mcp("inbox", {}), /hello/);
  assert.match(mcp("ack", { id: sent["id"], op: "ack1" }), /acked/);
  assert.deepEqual(call("b", "inbox"), { messages: [] });
  assert.match(
    mcp("send", { to: "pi:x", body: "world", op: "same" }),
    /priority/,
  );
  call("b", "send", "pi:x", "world", "--op", "same");
  assert.equal(JSON.stringify(call("a", "inbox")).split("world").length, 2);
  assert.match(mcp("claim", {}), /-32602/);
});
