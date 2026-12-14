import test from "node:test";
import { lab, val } from "./util.ts";
import { open } from "../src/storage.ts";
import { profile, json } from "../src/common.ts";
import { service } from "../src/service.ts";
import assert from "node:assert/strict";
test("normal and scoped limits, restart, reserved ACK and replay", () => {
  const { dir, root, issue, call, init } = lab();
  issue("a", "pi:x");
  issue("b", "agy:y");
  const send = call("a", "send", "@b", "one");
  const p = profile.parse(json(dir + "/b"));
  const request = (
    action: string,
    op: string,
    args: Record<string, string>,
  ) => ({ root: p.root, token: p.token, cmd: { action, op, args } });
  const run = (r: unknown, scope: number, total: number) => {
    const s = open(root, val(init, "root"), false);
    try {
      return service(s, r, { scope, total });
    } finally {
      s.close();
    }
  };
  assert.equal(run(request("listen", "on", { state: "on" }), 1, 4).code, 0);
  assert.equal(run(request("listen", "off", { state: "off" }), 1, 10).code, 1);
  assert.equal(run(request("listen", "off", { state: "off" }), 10, 4).code, 1);
  const ack = request("ack", "reserve", { id: val(send) });
  assert.equal(run(ack, 1, 4).code, 0);
  assert.deepEqual(run(ack, 1, 4).data, { acked: val(send) });
});
