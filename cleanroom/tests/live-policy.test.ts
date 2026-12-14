import test from "node:test";
import assert from "node:assert/strict";
import { json, key, profile } from "../src/common.ts";
import { rpc } from "../src/wire.ts";
import { lab, ready } from "./util.ts";

test("managed service checks mode before scope and restricts adapter inbox to reads", async (t) => {
  const { call, child, dir, issue, run } = lab("managed");
  const daemon = child("op", "daemon", "start");
  t.after(() => daemon.kill());
  await ready(daemon);
  issue("a", "pi:x");
  issue("b", "claude:y");
  const grant = ["--project", "lab", "--package", "a".repeat(64), "--out"];
  call("op", "grant", "adapter", "pi:x", ...grant, dir + "/adapter");
  call("op", "grant", "view", ...grant, dir + "/view");

  const unknown = { ...profile.parse(json(dir + "/view")), token: key() };
  const status = await rpc(unknown, { action: "status", op: "status", args: {} });
  assert.deepEqual(status, { code: 2, data: { error: "unauthorized" } });
  // claim became managed-permitted in 2.3; model.set stays fenced, so the
  // mode-before-scope ordering is asserted against it instead.
  const claim = await rpc(unknown, { action: "model.set", op: "claim", args: {} });
  assert.deepEqual(claim, { code: 2, data: { error: "managed workflow disabled" } });
  // Task F2/H3: the managed relay parses against the caller's
  // scope-filtered writer catalogue, which has no `send` for views,
  // so it refuses at the relay before the daemon's mode/scope
  // checks (those remain asserted via direct RPC above).
  assert.equal(
    run("view", ["send", "queue:any/dev", "body"], 2)["error"],
    "unknown command",
  );
  assert.equal(
    run("view", ["send", "@a", "body"], 2)["error"],
    "unknown command",
  );
  call("view", "projection");

  call("b", "send", "@a", "still unread");
  const inbox = call("adapter", "inbox");
  assert.match(JSON.stringify(inbox), /still unread/);
  assert.equal(
    run("adapter", ["inbox", "--auto-ack"], 2)["error"],
    "adapter scope",
  );
  assert.deepEqual(call("adapter", "inbox"), inbox);
});
