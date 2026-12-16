import test from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub.ts";

function state(h: Hub, k: string) {
  const s = h.sources.get(k);
  assert.ok(s);
  assert.ok(Number.isFinite(s.ticketAt), "ticketAt must be initialized finite");
  return s;
}

test("ticket TTL boundary: valid at 9999ms, stale at 10000ms", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  const s = state(h, "p");
  h.request("p", "v", t0);
  const first = h.reserve("p", t0);
  assert.ok(first);
  assert.equal(s.ticketAt, t0);
  assert.ok(Number.isFinite(s.ticketAt));
  for (let t = t0 + 3000; t < t0 + 9999; t += 3000)
    h.request("p", "v", t);
  assert.doesNotThrow(() => h.put("p", first, t0 + 9999, []));

  const second = h.reserve("p", t0 + 10000);
  assert.ok(second);
  assert.equal(s.ticketAt, t0 + 10000);
  for (let t = t0 + 12000; t < t0 + 20000; t += 3000)
    h.request("p", "v", t);
  assert.throws(() => h.put("p", second, t0 + 20000, []), /stale content ticket/);
});

test("1/s per-grant rate limit is preserved", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  const s = state(h, "p");
  const first = h.reserve("p", t0);
  assert.ok(first);
  assert.equal(h.reserve("p", t0 + 999), null);
  const second = h.reserve("p", t0 + 1000);
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(s.ticketAt, t0 + 1000);
});

test("rolling 4/s cap and FIFO waiters are preserved", () => {
  const h = new Hub();
  const t0 = 10000;
  for (const k of ["a", "b", "c", "d", "e", "f"]) {
    h.grant(k, "prof");
    h.request(k, "v", t0);
  }
  for (const k of ["a", "b", "c", "d"]) assert.ok(h.reserve(k, t0));
  assert.equal(h.starts.length, 4);
  assert.equal(h.reserve("e", t0), null);
  assert.equal(h.reserve("f", t0), null);

  h.grant("g", "prof");
  h.request("g", "v", t0 + 500);
  assert.equal(h.reserve("g", t0 + 500), null);
  assert.equal(h.reserve("f", t0 + 1000), null); // e is ahead in FIFO
  assert.ok(h.reserve("e", t0 + 1000));
  assert.ok(h.reserve("f", t0 + 1000));
  assert.ok(h.reserve("g", t0 + 1000));
  assert.equal(h.starts.length, 3);
});

test("re-demand overwrites old ticket and resets ticketAt", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  const s = state(h, "p");
  const old = h.reserve("p", t0);
  assert.ok(old);
  assert.equal(s.ticketAt, t0);
  const fresh = h.reserve("p", t0 + 1000);
  assert.ok(fresh);
  assert.notEqual(fresh, old);
  assert.equal(s.ticketAt, t0 + 1000);
  assert.throws(
    () => h.put("p", old, t0 + 1000, []),
    /stale content ticket/,
  );
  assert.deepEqual(h.request("p", "v", t0 + 1000)?.events, [{ kind: "gap" }]);
  for (let t = t0 + 4000; t < t0 + 11000; t += 3000)
    h.request("p", "v", t);
  assert.doesNotThrow(() => h.put("p", fresh, t0 + 1000 + 9999, []));
  assert.equal(s.ticket, "");
});

test("viewer lease expiry still refuses within the 10s ticket TTL", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  const s = state(h, "p");
  const ticket = h.reserve("p", t0);
  assert.ok(ticket);
  assert.throws(
    () => h.put("p", ticket, t0 + 3600, []),
    /stale content ticket/,
  );
  assert.equal(s.ticket, ticket);
});

test("put consumes the ticket so a replay within the TTL is stale", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  const s = state(h, "p");
  const ticket = h.reserve("p", t0);
  assert.ok(ticket);
  h.put("p", ticket, t0, [{ kind: "excerpt", text: "x" }]);
  assert.equal(s.ticket, "");
  assert.throws(
    () => h.put("p", ticket, t0 + 1000, []),
    /stale content ticket/,
  );
});

function assertLive(h: Hub, k: string, now: number) {
  const s = h.sources.get(k);
  assert.ok(s, "source must remain live");
  assert.ok(s.viewer, "viewer lease must be present");
  assert.ok(s.until > now, "viewer lease must be live");
  return s;
}

test("decoupling A: old last (>1s) with fresh ticketAt accepts while live", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  state(h, "p");
  const ticket = h.reserve("p", t0);
  assert.ok(ticket);
  const s = assertLive(h, "p", t0);
  s.last = t0 - 5000; // old rate-limit timestamp; ticketAt is fresh at t0
  assert.ok(t0 - s.last > 1000);
  assert.equal(s.ticketAt, t0);
  assert.doesNotThrow(() => h.put("p", ticket, t0, []));
});

test("decoupling B: fresh last (<1s) with stale ticketAt rejects while live", () => {
  const h = new Hub();
  const t0 = 10000;
  h.grant("p", "prof");
  h.request("p", "v", t0);
  const s = state(h, "p");
  const ticket = h.reserve("p", t0);
  assert.ok(ticket);
  // Refresh the viewer lease before each expiry; keep the source live at put.
  for (const t of [t0 + 3000, t0 + 6000, t0 + 9000]) {
    const r = h.request("p", "v", t);
    assert.ok(r, `source must remain live at ${t}`);
    assert.equal(r.profile, "prof");
  }
  const now = t0 + 10000;
  const live = assertLive(h, "p", now);
  live.last = now - 1; // fresh rate-limit timestamp (<1000ms window)
  assert.ok(now - live.last < 1000);
  assert.ok(now - live.ticketAt >= 10_000);
  assert.equal(live.ticketAt, s.ticketAt);
  assert.throws(
    () => h.put("p", ticket, now, []),
    /stale content ticket/,
  );
});

test("non-finite ticketAt never validates a ticket", () => {
  for (const bad of [
    Number.NaN,
    Infinity,
    -Infinity,
    undefined,
  ]) {
    const h = new Hub();
    const t0 = 10000;
    h.grant("p", "prof");
    h.request("p", "v", t0);
    const s = state(h, "p");
    const ticket = h.reserve("p", t0);
    assert.ok(ticket);
    Reflect.set(s, "ticketAt", bad);
    assertLive(h, "p", t0);
    assert.throws(
      () => h.put("p", ticket, t0, []),
      /stale content ticket/,
    );
  }
});
