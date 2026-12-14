import test from "node:test";
import assert from "node:assert/strict";
import { lab, ready, val } from "./util.ts";
import { hash } from "../src/common.ts";
import { Hub } from "../src/hub.ts";
test("projection hides subagents and unshared evidence", async (t) => {
  const { dir, child, call, issue, run } = lab("managed"),
    d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  const b = issue("b", "claude:y");
  call(
    "op",
    "register",
    "agy:hidden",
    "--alias",
    "hidden",
    "--project",
    "lab",
    "--pid",
    String(process.pid),
    "--nested",
    "--out",
    dir + "/hidden",
  );
  call(
    "op",
    "grant",
    "view",
    "--project",
    "lab",
    "--package",
    hash("view"),
    "--out",
    dir + "/v",
  );
  const ref = val(call("a", "stage-artifact", "private fixture"));
  call("hidden", "stage-artifact", "invisible");
  assert.doesNotMatch(JSON.stringify(call("v", "projection")), /agy:hidden/);
  run("v", ["projection", "--evidence", ref], 2);
  call("a", "send", "@b", "item", "--artifact", ref);
  const shown = call(
    "v",
    "projection",
    "--peer",
    val(b, "inc"),
    "--evidence",
    ref,
  );
  assert.match(JSON.stringify(shown["evidence"]), /private fixture/);
  assert.match(JSON.stringify(call("b", "inbox")), /item/);
});
test("twenty contending ticket requesters each progress under fixed-order polling", () => {
  const h = new Hub(),
    seen = new Set<string>();
  for (let i = 0; i < 20; i++) h.grant(String(i), "synthetic.pi-v3");
  for (let sec = 0; sec < 5; sec++) {
    const t = 10000 + sec * 1000;
    for (let i = 0; i < 20; i++) {
      const k = String(i);
      h.request(k, k, t);
      const ticket = h.reserve(k, t);
      if (ticket) {
        seen.add(k);
        h.put(k, ticket, t, []);
      }
    }
  }
  assert.equal(seen.size, 20);
});
test("committed hint survives crash and spool is bounded metadata", () => {
  const { root, issue, call, args } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");
  const payload = "synthetic private body";
  const send = ["send", "@b", payload, "--op", "p1"];
  assert.equal(
    spawnSync(process.execPath, args("a", ...send), {
      env: { ...process.env, AIR_TEST_FAULT: "committed" },
    }).signal,
    "SIGKILL",
  );
  const m = call("a", ...send);
  assert.match(JSON.stringify(call("b", "inbox")), /synthetic private body/);
  call("a", "send", "@b", "more");
  const data = readFileSync(root + "/hints/" + hash("claude:y"), "utf8");
  assert.ok(data.includes(val(m)));
  assert.ok(!data.includes(payload) && data.length < 65536);
});
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
