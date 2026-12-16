import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { ended, lab, parse, ready, val } from "./util.ts";
import { command, hash, owner, profile, json } from "../src/common.ts";
import type { Clock } from "../src/clock.ts";
import { Hub, hub } from "../src/hub.ts";
import { observe } from "../src/observation.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";
import { empty, identity, peer } from "../src/domain.ts";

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

test("hub drift copy/restore round-trips the ring", () => {
  const h = new Hub();
  h.grant("g", "prof");
  h.drift("g", true);
  const copy = h.driftCopy("g");
  h.drift("g", false);
  h.restoreDrift("g", copy);
  assert.deepEqual(h.driftCopy("g"), [true]);
  h.restoreDrift("g", null);
  assert.deepEqual(h.driftCopy("g"), [true]);
});

test("drift ring survives viewer lapse, clears on rebind and hold trip", () => {
  const h = new Hub();
  h.grant("g-lapse", "prof");
  h.request("g-lapse", "viewer", 1000);
  for (let i = 0; i < 49; i++) assert.equal(h.drift("g-lapse", true), false);
  h.expire(5000); // viewer lapse revokes the lease-scoped source
  assert.equal(h.sources.get("g-lapse"), undefined);
  assert.equal(h.drifts.has("g-lapse"), true); // drift survives lapse
  h.grant("g-lapse", "prof"); // regrant same grant/profile keeps ring
  assert.equal(h.driftCopy("g-lapse")?.length, 49);
  assert.equal(h.drift("g-lapse", true), true); // 50th sample trips

  h.grant("g-rebind", "p1");
  for (let i = 0; i < 10; i++) h.drift("g-rebind", true);
  h.grant("g-rebind", "p2"); // profile change in grant clears
  assert.deepEqual(h.driftCopy("g-rebind"), []);

  h.grant("g-hold", "p1");
  for (let i = 0; i < 49; i++) assert.equal(h.drift("g-hold", true), false);
  assert.equal(h.drift("g-hold", true), true); // hold-trip clears
  assert.deepEqual(h.driftCopy("g-hold"), []);
  assert.equal(h.drift("g-hold", false), false); // fresh ring, no trip
});

test("content off and rebind prune drift entries; explicit revoke deletes", () => {
  const pid = String(process.pid),
    start = owner(pid);
  const p = peer.parse({
    id: "pi:content-prune",
    alias: "cp",
    source: "synthetic.pi-v3",
    grant: "g-content-prune",
    observation: "obs1",
    adapter: "gen1",
    inc: "inc1",
    pid,
    start,
    role: "dev",
    vendor: "pi",
    seen: Date.now(),
    stopped: 0,
    paused: false,
    busy: false,
    listen: false,
    nested: false,
    block: [],
    allow: null,
    trust: [],
    deny: [],
    model: "",
    desired: "",
    generation: 0,
    hold: false,
  });
  const s = empty();
  s.peers.push(p);
  const clock: Clock = { now: Date.now(), mono: 1_000_000 };
  const ctx = (op: string, args: Record<string, string>) => ({
    s,
    who: identity.parse({
      project: "lab",
      principal: "p1",
      kind: "owner",
      session: "",
      inc: "",
      package: "",
      generation: "",
    }),
    caller: {
      principal: "p1",
      kind: "owner" as const,
      project: "lab",
      session: "",
      verified: true,
    },
    me: undefined,
    at: clock.now,
    clock,
    cmd: command.parse({ action: "content", op, args }),
    hint: () => {},
    pledge: () => {},
    consume: () => {},
  });
  const on = (op: string) =>
    observe(
      ctx(op, {
        session: p.id,
        project: "lab",
        state: "on",
        source: "synthetic.pi-v3",
      }),
      "root",
      [],
    );
  const off = (op: string) =>
    observe(
      ctx(op, { session: p.id, project: "lab", state: "off" }),
      "root",
      [],
    );
  hub.revoke("g-content-prune");
  on("c1");
  const first = p.grant;
  assert.ok(first);
  hub.grant(first, p.source);
  hub.drift(first, true);
  assert.equal(hub.drifts.has(first), true);
  off("c2");
  assert.equal(hub.drifts.has(first), false);
  assert.equal(hub.sources.has(first), false);
  on("c3");
  const second = p.grant;
  assert.notEqual(second, first);
  hub.grant(second, p.source);
  hub.drift(second, true);
  on("c4");
  const third = p.grant;
  assert.notEqual(third, second);
  assert.equal(hub.drifts.has(second), false);
  assert.equal(hub.sources.has(second), false);
  hub.grant(third, p.source);
  hub.drift(third, true);
  hub.revoke(third);
  assert.equal(hub.drifts.has(third), false);
  assert.equal(hub.sources.has(third), false);
});

const EVENTS = [{ kind: "excerpt", text: "drift probe" }];
const BYTES = Buffer.byteLength(JSON.stringify(EVENTS), "utf8");
const nap = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("publish drift: trip clears source, held refuses, rebind reverts (in-process clock)", async (t) => {
  const { dir, root, issue, call, init, child } = lab("managed");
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
  call(
    "op",
    "content",
    "pi:x",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  );
  d.kill();
  await ended(d);
  const clock = { now: Date.now(), mono: 1_000_000 };
  const svc = (
    p: string,
    action: string,
    op: string,
    args: Record<string, string> = {},
  ) => {
    const prof = profile.parse(json(dir + "/" + p)),
      s = open(root, val(init, "root"), true);
    try {
      return service(
        s,
        { root: prof.root, token: prof.token, cmd: { action, op, args } },
        { scope: 5000, total: 50000 },
        () => clock,
        process.pid,
      );
    } finally {
      s.close();
    }
  };
  const contentOn = {
    session: "pi:x",
    project: "lab",
    state: "on",
    source: "synthetic.pi-v3",
  };
  let lastTicket = "",
    seq = 0;
  const pub = (stats?: { events?: number; bytes?: number }) => {
    seq++;
    clock.mono += 1050; // hub reserve: one ticket per grant per second
    clock.now += 1050;
    assert.equal(
      svc("view", "projection", "vp" + seq, { follow: inc }).code,
      0,
    );
    const demand = svc("adapter", "demand", "dm" + seq);
    assert.equal(demand.code, 0);
    lastTicket = val(demand.data, "ticket");
    const r = svc("adapter", "publish", "pb" + seq, {
      body: JSON.stringify({
        ticket: lastTicket,
        events: EVENTS,
        ...(stats ? { stats } : {}),
      }),
    });
    assert.equal(r.code, 0);
    return r.data;
  };
  // no-stats publish: existing read path unchanged
  assert.deepEqual(pub(), { accepted: true });
  // one matching stats sample (sample 1, no drift)
  assert.deepEqual(pub({ events: 1, bytes: BYTES }), { accepted: true });
  // 48 mismatches: samples 2..49, below the 50 floor, all accepted
  for (let i = 0; i < 48; i++) {
    assert.equal(pub({ events: 99 })["accepted"], true);
    if (i === 23) {
      clock.mono += 4000; // viewer lease lapses mid-loop; ring survives
      clock.now += 4000;
    }
  }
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
  const held = svc("adapter", "publish", "held1", {
    body: JSON.stringify({ ticket: lastTicket, events: EVENTS }),
  });
  assert.equal(held.code, 0);
  assert.deepEqual(held.data, {
    accepted: false,
    hold: true,
    error: "drift hold",
  });
  assert.equal(auditCount(), 2);
  // revert only via content-on rebind, which clears hold
  assert.equal(svc("op", "content", "content2", contentOn).code, 0);
  assert.deepEqual(pub({ events: 1, bytes: BYTES }), { accepted: true });
  assert.equal(auditCount(), 2); // normal stats publish unaudited
});

test("HIGH2 failed receipt write leaves hub state unapplied until commit", async (t) => {
  const { dir, root, issue, call, init, child } = lab("managed");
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
  call(
    "op",
    "content",
    "pi:x",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  );
  d.kill();
  await ended(d);
  const clock = { now: Date.now(), mono: 1_000_000 };
  const svc = (
    p: string,
    action: string,
    op: string,
    args: Record<string, string> = {},
  ) => {
    const prof = profile.parse(json(dir + "/" + p)),
      s = open(root, val(init, "root"), true);
    try {
      return service(
        s,
        { root: prof.root, token: prof.token, cmd: { action, op, args } },
        { scope: 5000, total: 50000 },
        () => clock,
        process.pid,
      );
    } finally {
      s.close();
    }
  };
  const view = (op: string) => {
    const r = svc("view", "projection", op, { follow: inc });
    assert.equal(r.code, 0);
    return JSON.stringify(r.data);
  };
  const publish = (op: string, events: unknown, stats?: Record<string, number>) => {
    seq++;
    clock.mono += 1050;
    clock.now += 1050;
    assert.equal(svc("view", "projection", "vp" + seq, { follow: inc }).code, 0);
    const demand = svc("adapter", "demand", "dm" + seq);
    assert.equal(demand.code, 0);
    const ticket = val(demand.data, "ticket");
    lastTicket = ticket;
    return svc("adapter", "publish", op, {
      body: JSON.stringify({ ticket, events, ...(stats ? { stats } : {}) }),
    });
  };
  let seq = 0,
    lastTicket = "";
  const storePath = join(root, "store");
  const withDb = <T>(fn: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(storePath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const receiptCount = (op: string) =>
    withDb((db) =>
      Number(
        db.prepare("SELECT count(*) AS n FROM receipt WHERE op=?").get(op)?.["n"],
      ),
    );
  const trigger = (op: string) =>
    withDb((db) =>
      db.exec(
        `CREATE TRIGGER fail_receipt BEFORE INSERT ON receipt ` +
          `WHEN NEW.op='${op}' BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END`,
      ),
    );
  const dropTrigger = () =>
    withDb((db) => db.exec("DROP TRIGGER fail_receipt"));

  const LEAK = [{ kind: "excerpt", text: "refused excerpt" }];
  const LEAK_BYTES = Buffer.byteLength(JSON.stringify(LEAK), "utf8");
  trigger("pb-fail");
  const failed = publish("pb-fail", LEAK, {
    events: 1,
    bytes: LEAK_BYTES,
  });
  assert.notEqual(failed.code, 0);
  assert.equal(receiptCount("pb-fail"), 0);
  assert.doesNotMatch(view("after-fail"), /refused excerpt/);
  dropTrigger();
  const retried = publish("pb-fail", LEAK, {
    events: 1,
    bytes: LEAK_BYTES,
  });
  assert.equal(retried.code, 0);
  assert.deepEqual(retried.data, { accepted: true });
  assert.equal(receiptCount("pb-fail"), 1);
  assert.match(view("after-retry"), /refused excerpt/);

  // Fill the ring to 49 valid samples (1 non-mismatch + 48 mismatches).
  for (let i = 0; i < 48; i++) {
    const r = publish("pb-fill-" + i, EVENTS, { events: 99 });
    assert.equal(r.code, 0);
    assert.ok(typeof r.data === "object" && r.data !== null);
    assert.equal(r.data["accepted"], true);
  }
  const HOLD = [{ kind: "excerpt", text: "hold probe" }];
  trigger("pb-hold-fail");
  const failedTrip = publish("pb-hold-fail", HOLD, { events: 99 });
  assert.notEqual(failedTrip.code, 0);
  assert.equal(receiptCount("pb-hold-fail"), 0);
  // Neither the refused hold nor the source revoke/ring clear applied.
  const still = view("after-hold-fail");
  assert.match(still, /"profile":"synthetic.pi-v3"/);
  assert.doesNotMatch(still, /hold probe/);
  dropTrigger();
  // Retry the same unconsumed ticket: ring survived, so it trips now.
  const tripped = svc("adapter", "publish", "pb-hold-fail", {
    body: JSON.stringify({
      ticket: lastTicket,
      events: HOLD,
      stats: { events: 99 },
    }),
  });
  assert.equal(tripped.code, 0);
  assert.deepEqual(tripped.data, {
    accepted: false,
    hold: true,
    error: "drift hold",
  });
  assert.equal(receiptCount("pb-hold-fail"), 1);

});

test("managed CLI publish integration proof (bounded spawn retry)", async (t) => {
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
  call(
    "op",
    "content",
    "pi:x",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  );
  call("view", "projection", "--follow", inc);
  const publishRaw = (
    ticket: string,
    stats?: { events?: number; bytes?: number },
  ) => {
    const r = spawnSync(
      process.execPath,
      args(
        "adapter",
        "publish",
        JSON.stringify({
          ticket,
          events: EVENTS,
          ...(stats ? { stats } : {}),
        }),
      ),
      { encoding: "utf8", timeout: 8000 },
    );
    if (r.status === 0) {
      assert.equal(r.stderr, "");
      return { ok: true as const, body: parse(r.stdout) };
    }
    assert.equal(r.stdout, "");
    assert.equal(r.status, 2, r.stderr);
    return { ok: false as const, body: parse(r.stderr) };
  };
  const pub = (stats?: { events?: number; bytes?: number }) => {
    for (let attempt = 0; ; attempt++) {
      nap(1050); // hub reserve: one ticket per grant per second
      call("view", "projection", "--follow", inc); // refresh viewer lease
      const ticket = val(call("adapter", "demand"), "ticket");
      const r = publishRaw(ticket, stats);
      if (r.ok) return r.body;
      // Test-only spawn latency: re-demand a fresh ticket and retry on
      // stale only, up to the bounded retry budget (<=3 retries).
      assert.equal(r.body["error"], "stale content ticket");
      assert.ok(attempt < 3, "stale content ticket persisted after 3 retries");
    }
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
  // CLI publishes retained for setup/integration proof (50-sample drive
  // is clock-injected in-process above, independent of CLI spawn latency).
  assert.deepEqual(pub(), { accepted: true });
  assert.deepEqual(pub({ events: 1, bytes: BYTES }), { accepted: true });
});

// tier2#2: drift accounting runs only for valid samples — current
// unused ticket + schema-valid events — and a failed write leaves
// the ring exactly at the valid samples counted so far.
function driftFixture(key: string) {
  hub.grant(key, "prof");
  const p = peer.parse({
    id: "pi:x",
    alias: "x",
    source: "synthetic.pi-v3",
    grant: key,
    observation: "obs1",
    adapter: "gen1",
    inc: "inc1",
    pid: "1",
    start: "0".repeat(64),
    role: "dev",
    vendor: "pi",
    seen: Date.now(),
    stopped: 0,
    paused: false,
    busy: false,
    listen: false,
    nested: false,
    block: [],
    allow: null,
    trust: [],
    deny: [],
    model: "",
    desired: "",
    generation: 0,
    hold: false,
  });
  const s = empty();
  s.peers.push(p);
  const clock: Clock = { now: Date.now(), mono: 1_000_000 };
  const who = identity.parse({
    project: "lab",
    principal: "p1",
    kind: "adapter",
    session: p.id,
    inc: p.inc,
    package: "",
    generation: "gen1",
  });
  const publish = (body: unknown) =>
    observe(
      {
        s,
        who,
        caller: {
          principal: "p1",
          kind: "adapter",
          project: "lab",
          session: p.id,
          verified: true,
        },
        me: p,
        at: clock.now,
        clock,
        cmd: command.parse({
          action: "publish",
          op: "pub",
          args: { body: JSON.stringify(body) },
        }),
        hint: () => {},
        pledge: () => {},
        consume: () => {},
      },
      "root",
      [],
    );
  const src = () => {
    const v = hub.sources.get(key);
    assert.ok(v);
    return v;
  };
  const ticket = (t: string, ageMs = 0) => {
    src().ticket = t;
    src().ticketAt = clock.mono - ageMs;
    src().last = clock.mono - ageMs;
  };
  const ring = () => hub.driftCopy(key) ?? [];
  return { p, publish, src, ticket, ring };
}
const badBody = (t: string) => ({
  ticket: t,
  events: EVENTS,
  stats: { events: 99 },
});

test("expired-ticket publish is refused uncounted (tier2#2)", () => {
  const f = driftFixture("g-expired");
  f.ticket("t1", 10001);
  assert.throws(() => f.publish(badBody("t1")), /stale content ticket/);
  assert.equal(f.ring().length, 0);
  assert.equal(f.p.hold, false);
});

test("duplicate-ticket publish is refused uncounted (tier2#2)", () => {
  const f = driftFixture("g-dup");
  f.ticket("t2");
  assert.deepEqual(f.publish(badBody("t2")), { accepted: true });
  assert.deepEqual(f.ring(), [true]);
  assert.throws(() => f.publish(badBody("t2")), /stale content ticket/);
  assert.deepEqual(f.ring(), [true]);
});

test("invalid-events publish is refused uncounted, ticket preserved (tier2#2)", () => {
  const f = driftFixture("g-invalid");
  f.ticket("t3");
  assert.throws(
    () =>
      f.publish({
        ticket: "t3",
        events: [{ kind: "nope" }],
        stats: { events: 99 },
      }),
    /kind/,
  );
  assert.equal(f.ring().length, 0);
  assert.equal(f.src().ticket, "t3");
  assert.equal(f.p.hold, false);
});

test("ring counts only valid samples toward hold (tier2#2)", () => {
  const f = driftFixture("g-valid49");
  for (let i = 0; i < 49; i++) {
    f.ticket("v" + i);
    assert.deepEqual(f.publish(badBody("v" + i)), { accepted: true });
  }
  assert.equal(f.ring().length, 49);
  assert.equal(f.p.hold, false);
  // An expired 50th bad sample must not trip the hold.
  f.ticket("vx", 10001);
  assert.throws(() => f.publish(badBody("vx")), /stale content ticket/);
  assert.equal(f.p.hold, false);
  assert.equal(f.ring().length, 49);
  // The 50th VALID bad sample trips it.
  f.ticket("v50");
  assert.deepEqual(f.publish(badBody("v50")), {
    accepted: false,
    hold: true,
    error: "drift hold",
  });
  assert.equal(f.p.hold, true);
  assert.equal(hub.sources.get("g-valid49"), undefined);
});
