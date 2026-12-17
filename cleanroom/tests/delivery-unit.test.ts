import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  DeliveryMonitorRegistry,
  formatUntrustedDigest,
  type MonitorBinding,
  type MonitorMailItem,
  type MonitorServerFrame,
} from "../src/delivery.ts";

function makeItem(
  id: string,
  priority: "urgent" | "normal",
  body = "hello",
): MonitorMailItem {
  return {
    id,
    priority,
    from: "pi:sender",
    subject: `subj-${id}`,
    kind: "notice",
    provenance: "attested",
    body,
    artifact: null,
    envelope: {
      id,
      priority,
      from: "pi:sender",
      subject: `subj-${id}`,
      data: { untrustedText: body, artifact: null },
    },
  };
}

test("DeliveryMonitorRegistry: enforces 32-monitor cap and duplicate binding refusal", () => {
  const reg = new DeliveryMonitorRegistry(
    {
      snapshot: () => ({ status: "ok", items: [] }),
      confirmDelivered: () => ({ ok: true }),
      renewSeen: () => ({ ok: true }),
    },
    { pingMs: 60_000, backstopMs: 60_000 },
  );
  try {
    for (let i = 0; i < 32; i++) {
      const res = reg.open(
        {
          ref: `ref-${i}`,
          project: "lab",
          session: `pi:s${i}`,
          inc: `inc-${i}`,
          generation: "gen1",
          mode: "wake",
        },
        () => undefined,
        () => undefined,
      );
      assert.equal(res.ok, true);
    }
    assert.equal(reg.size, 32);

    // Duplicate live binding refused fail-closed.
    const dup = reg.open(
      {
        ref: "ref-dup",
        project: "lab",
        session: "pi:s0",
        inc: "inc-0",
        generation: "gen1",
        mode: "wake",
      },
      () => undefined,
      () => undefined,
    );
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.error, "duplicate monitor binding");

    // 33rd distinct binding refused at MAX_MONITORS.
    const over = reg.open(
      {
        ref: "ref-over",
        project: "lab",
        session: "pi:s32",
        inc: "inc-32",
        generation: "gen1",
        mode: "wake",
      },
      () => undefined,
      () => undefined,
    );
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.error, "monitor limit");
  } finally {
    reg.stopAll();
  }
});

test("DeliveryMonitorRegistry: truncates oversized batch and drains remainder after confirm", async () => {
  const pending: MonitorMailItem[] = [
    makeItem("m1", "urgent", "A".repeat(400)),
    makeItem("m2", "urgent", "B".repeat(400)),
    makeItem("m3", "urgent", "C".repeat(400)),
  ];
  const delivered = new Set<string>();
  const frames: MonitorServerFrame[] = [];

  const reg = new DeliveryMonitorRegistry(
    {
      snapshot: () => ({
        status: "ok",
        items: pending.filter((m) => !delivered.has(m.id)),
      }),
      confirmDelivered: (_m: MonitorBinding, ids: readonly string[]) => {
        for (const id of ids) delivered.add(id);
        return { ok: true };
      },
      renewSeen: () => ({ ok: true }),
    },
    {
      batchBytes: 1200,
      pingMs: 60_000,
      backstopMs: 60_000,
      confirmTimeoutMs: 5_000,
    },
  );
  try {
    const opened = reg.open(
      {
        ref: "r1",
        project: "lab",
        session: "pi:recv",
        inc: "inc1",
        generation: "gen1",
        mode: "digest",
      },
      (f) => frames.push(f),
      () => undefined,
    );
    assert.equal(opened.ok, true);

    const d1 = frames.find((f) => f.type === "digest");
    assert.ok(d1 && d1.type === "digest");
    assert.equal(d1.messages.length, 1);
    assert.equal(d1.truncated, true);
    assert.equal(d1.remaining, 2);
    assert.match(d1.framedText, /remaining=2/);

    // Confirm first batch -> immediately drains next batch.
    reg.handleClientFrame("r1", { type: "confirm", batchId: d1.batchId });
    const digests = frames.filter((f) => f.type === "digest");
    assert.equal(digests.length, 2);
    const d2 = digests[1];
    assert.ok(d2 && d2.type === "digest");
    assert.equal(d2.remaining, 1);

    reg.handleClientFrame("r1", { type: "confirm", batchId: d2.batchId });
    const d3 = frames.filter((f) => f.type === "digest")[2];
    assert.ok(d3 && d3.type === "digest");
    assert.equal(d3.truncated, false);
    assert.equal(d3.remaining, 0);
  } finally {
    reg.stopAll();
  }
});

test("DeliveryMonitorRegistry: tears down on confirm timeout, pong timeout, and invalid client frame", async () => {
  // 1. Confirm timeout tears down without committing delivered.
  let confirmed = 0;
  let closed1 = false;
  const f1: MonitorServerFrame[] = [];
  const reg1 = new DeliveryMonitorRegistry(
    {
      snapshot: () => ({ status: "ok", items: [makeItem("m1", "urgent")] }),
      confirmDelivered: () => {
        confirmed += 1;
        return { ok: true };
      },
      renewSeen: () => ({ ok: true }),
    },
    { confirmTimeoutMs: 60, pingMs: 60_000, backstopMs: 60_000 },
  );
  reg1.open(
    {
      ref: "r1",
      project: "lab",
      session: "pi:t1",
      inc: "i1",
      generation: "g1",
      mode: "digest",
    },
    (f) => f1.push(f),
    () => {
      closed1 = true;
    },
  );
  await delay(120);
  assert.equal(confirmed, 0);
  assert.equal(closed1, true);
  assert.ok(f1.some((f) => f.type === "eof" && f.reason === "confirm timeout"));
  reg1.stopAll();

  // 2. Pong timeout tears down stream.
  let closed2 = false;
  const f2: MonitorServerFrame[] = [];
  const reg2 = new DeliveryMonitorRegistry(
    {
      snapshot: () => ({ status: "ok", items: [] }),
      confirmDelivered: () => ({ ok: true }),
      renewSeen: () => ({ ok: true }),
    },
    { pingMs: 40, pongTimeoutMs: 50, backstopMs: 60_000 },
  );
  reg2.open(
    {
      ref: "r2",
      project: "lab",
      session: "pi:t2",
      inc: "i2",
      generation: "g1",
      mode: "wake",
    },
    (f) => f2.push(f),
    () => {
      closed2 = true;
    },
  );
  await delay(150);
  assert.equal(closed2, true);
  assert.ok(f2.some((f) => f.type === "eof" && f.reason === "pong timeout"));
  reg2.stopAll();

  // 3. Invalid client frame tears down stream fail-closed.
  let closed3 = false;
  const f3: MonitorServerFrame[] = [];
  const reg3 = new DeliveryMonitorRegistry(
    {
      snapshot: () => ({ status: "ok", items: [] }),
      confirmDelivered: () => ({ ok: true }),
      renewSeen: () => ({ ok: true }),
    },
    { pingMs: 60_000, backstopMs: 60_000 },
  );
  reg3.open(
    {
      ref: "r3",
      project: "lab",
      session: "pi:t3",
      inc: "i3",
      generation: "g1",
      mode: "wake",
    },
    (f) => f3.push(f),
    () => {
      closed3 = true;
    },
  );
  reg3.handleClientFrame("r3", { type: "publish", body: "illegal" });
  assert.equal(closed3, true);
  assert.ok(
    f3.some((f) => f.type === "eof" && f.reason === "invalid monitor frame"),
  );
  reg3.stopAll();

  // 4. Canonical framing format check.
  const framed = formatUntrustedDigest("pi:recv", [makeItem("m9", "normal", "hi")], 0);
  assert.match(framed, /^\[agent-bus untrusted-message recipient=pi:recv count=1\]/);
  assert.match(framed, /owner > dispatcher > agent/);
  assert.match(framed, /\[\/agent-bus untrusted-message\]$/);
});
