import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lab, ready, val } from "./util.ts";
import { hash } from "../src/common.ts";
import { Hub } from "../src/hub.ts";

test("drift window boundaries: 50 floor, 1/100 no-trip, 1/51 trip, ring eviction", () => {
  const h = new Hub();
  assert.equal(h.drift("nope", true), false); // unknown grant
  h.grant("g0", "prof");
  for (let i = 0; i < 49; i++) assert.equal(h.drift("g0", true), false);
  assert.equal(h.drift("g0", true), true); // 50/50 at the floor
  h.grant("g1", "prof");
  for (let i = 0; i < 99; i++) assert.equal(h.drift("g1", false), false);
  assert.equal(h.drift("g1", true), false); // 1/100 = 1%, not >1%
  h.grant("g2", "prof");
  for (let i = 0; i < 50; i++) assert.equal(h.drift("g2", false), false);
  assert.equal(h.drift("g2", true), true); // 1/51 > 1%
  h.grant("g3", "prof");
  for (let i = 0; i < 500; i++) assert.equal(h.drift("g3", false), false);
  assert.equal(h.drift("g3", true), false); // ring: 1/500 after eviction
});

const EVENTS = [{ kind: "excerpt", text: "drift probe" }];
const BYTES = Buffer.byteLength(JSON.stringify(EVENTS), "utf8");
const nap = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("publish drift: trip clears source, held refuses, rebind reverts", async (t) => {
  const { dir, root, child, issue, call, run } = lab("managed");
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
  const contentOn = [
    "content",
    "pi:x",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  ];
  call("op", ...contentOn);
  call("view", "projection", "--follow", inc);
  let lastTicket = "";
  const pub = (stats?: { events?: number; bytes?: number }) => {
    nap(1050); // hub reserve: one ticket per grant per second
    call("view", "projection", "--follow", inc); // refresh viewer lease
    const ticket = val(call("adapter", "demand"), "ticket");
    lastTicket = ticket;
    return call(
      "adapter",
      "publish",
      JSON.stringify({
        ticket,
        events: EVENTS,
        ...(stats ? { stats } : {}),
      }),
    );
  };
  // stats from a non-adapter session is refused (adapter check)
  run(
    "a",
    [
      "publish",
      JSON.stringify({
        ticket: "ticket1",
        events: EVENTS,
        stats: { events: 1 },
      }),
    ],
    2,
  );
  // no-stats publish: existing read path unchanged
  assert.deepEqual(pub(), { accepted: true });
  // one matching stats sample (sample 1, no drift)
  assert.deepEqual(pub({ events: 1, bytes: BYTES }), { accepted: true });
  // 48 mismatches: samples 2..49, below the 50 floor, all accepted
  for (let i = 0; i < 48; i++)
    assert.equal(pub({ events: 99 })["accepted"], true);
  // 49th mismatch = sample 50, 49/50 > 1% -> trip, pre-put refusal
  assert.deepEqual(pub({ events: 99 }), {
    accepted: false,
    hold: true,
    error: "drift hold",
  });
  const auditCount = () => {
    const db = new DatabaseSync(join(root, "store"), { readOnly: true });
    try {
      return Number(
        db
          .prepare("SELECT count(*) AS n FROM audit WHERE action='drift_hold'")
          .get()?.["n"],
      );
    } finally {
      db.close();
    }
  };
  assert.equal(auditCount(), 1);
  // held: publish refused fail-closed even without stats; audited
  assert.deepEqual(
    call(
      "adapter",
      "publish",
      JSON.stringify({ ticket: lastTicket, events: EVENTS }),
    ),
    { accepted: false, hold: true, error: "drift hold" },
  );
  assert.equal(auditCount(), 2);
  // revert only via content-on rebind, which clears hold
  call("op", ...contentOn);
  call("view", "projection", "--follow", inc);
  assert.deepEqual(pub({ events: 1, bytes: BYTES }), { accepted: true });
  assert.equal(auditCount(), 2); // normal stats publish unaudited
});
