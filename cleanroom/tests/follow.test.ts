import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Hub } from "../src/hub.ts";
import { lab, parse, ready, val } from "./util.ts";
import { hash } from "../src/common.ts";
test("bounded per-view content, independent revocation, stale capabilities", () => {
  const h = new Hub(),
    now = 10000;
  assert.equal(h.request("p", "v", now), null);
  h.grant("p", "pi-v3");
  assert.equal(h.reserve("p", now), null);
  assert.deepEqual(h.request("p", "v", now)?.events, []);
  const token = h.reserve("p", now);
  assert.ok(token);
  assert.equal(h.reserve("p", now), null);
  assert.throws(() =>
    h.put("p", token, now, [{ kind: "raw", text: "secret" }]),
  );
  // tier2#2 parse-before-consume: the invalid put throws before
  // consuming the ticket, so a corrected retry with the same
  // ticket succeeds. (Reserving fresh instead would inject a
  // gap: the still-outstanding ticket marks a skipped window.)
  h.put("p", token, now, [{ kind: "excerpt", text: "x" }]);
  const next = token;
  assert.deepEqual(h.request("p", "v", now + 1200)?.events, [
    { kind: "excerpt", text: "x" },
  ]);
  h.revoke("p");
  assert.equal(h.request("p", "v", now + 1300), null);
  assert.throws(() => h.put("p", next, now + 1300, []));
});
test("20 source burst, global input budget, stall and queue loss visible", () => {
  const h = new Hub();
  for (let i = 0; i < 20; i++) {
    const k = String(i);
    h.grant(k, "pi-v3");
    h.request(k, "v", 10000);
  }
  assert.throws(() => h.grant("overflow", "pi-v3"));
  let count = 0;
  for (let i = 0; i < 20; i++) {
    const k = String(i),
      t = h.reserve(k, 10000);
    if (t) {
      count++;
      h.put(
        k,
        t,
        10000,
        Array.from({ length: 40 }, () => ({
          kind: "excerpt",
          text: "x".repeat(2000),
        })),
      );
    }
  }
  assert.equal(count, 4);
  assert.match(JSON.stringify(h.request("0", "v", 10100)), /gap/);
  assert.equal(h.reserve("0", 16000), null);
});
test("managed projection synthetic-only, closed without active Follow, independent metadata", async (t) => {
  const { dir, child, issue, call, run, args } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  const p = issue("a", "pi:x"),
    inc = val(p, "inc");
  for (const k of ["adapter", "view"])
    call(
      "op",
      "grant",
      k,
      ...(k === "adapter" ? ["pi:x"] : []),
      "--project",
      "lab",
      "--package",
      hash(k),
      "--out",
      dir + "/" + k,
    );
  const grant = [
    "content",
    "pi:x",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
  ];
  run("op", [...grant, "pi-v3"], 2);
  call("op", ...grant, "synthetic.pi-v3");
  assert.equal(call("adapter", "demand")["ticket"], null);
  call("op", "observe", "pi:x", "--project", "lab", "--state", "on");
  call("adapter", "signal", "1");
  const before = call("view", "projection");
  call("view", "projection", "--follow", inc);
  const rawTicket = () => {
    const raw = call("adapter", "demand")["ticket"];
    assert.ok(raw === null || typeof raw === "string");
    return raw;
  };
  let ticket = rawTicket();
  for (let attempt = 0; ; attempt++) {
    if (typeof ticket === "string") {
      const pub = spawnSync(
        process.execPath,
        args(
          "adapter",
          "publish",
          JSON.stringify({
            ticket,
            events: [{ kind: "excerpt", text: "synthetic answer" }],
          }),
        ),
        { encoding: "utf8", timeout: 8000 },
      );
      if (pub.status === 0) {
        assert.equal(pub.stderr, "");
        parse(pub.stdout);
        break;
      }
      assert.equal(pub.stdout, "");
      assert.equal(pub.status, 2, pub.stderr);
      assert.equal(parse(pub.stderr)["error"], "stale content ticket");
      assert.ok(attempt < 3, "stale content ticket persisted after 3 retries");
    } else {
      assert.equal(ticket, null);
      assert.ok(attempt < 3, "no content ticket persisted after 3 retries");
      // null read-justified: wait out hub.reserve rate-limit window
      await new Promise((r) => setTimeout(r, 1100));
    }
    call("view", "projection", "--follow", inc);
    ticket = rawTicket();
  }
  const after = call("view", "projection", "--follow", inc);
  assert.deepEqual(before["peers"], after["peers"]);
  assert.match(JSON.stringify(after["content"]), /synthetic answer/);
  call("op", "content", "pi:x", "--project", "lab", "--state", "off");
  assert.doesNotMatch(
    JSON.stringify(call("view", "projection", "--follow", inc)),
    /synthetic answer/,
  );
  assert.deepEqual(call("a", "inbox"), { messages: [] });
});
