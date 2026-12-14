import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { lab, ready, ended } from "./util.ts";
import { setTimeout as sleep } from "node:timers/promises";

// Kernel wait scenarios (task 4.1, ticket 14), both modes: urgent
// immediate, normal 1500 ms coalesce anchored at first arrival, low
// mail skipped, delivered-but-not-acked, heartbeat via seen, timeout
// exit 1 with empty messages, parent-gone exit 3, and delivery after
// the legacy 2 s rpc timer (managed long-poll holds the connection).
type WaitResult = { code: number | null; out: string; err: string; ms: number };
const peersOut = z.object({
  peers: z.array(z.looseObject({ id: z.string(), seen: z.number() })),
});
const waitOut = z.object({
  messages: z.array(z.looseObject({ id: z.string() })),
});

async function exercise(t: TestContext, mode: string) {
  const { child, call, issue } = lab(mode);
  const spawned: ChildProcess[] = [];
  t.after(() => {
    for (const c of spawned) c.kill();
  });
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");

  function runWait(extra: string[]): Promise<WaitResult> {
    const started = Date.now(),
      c = child("b", "wait", ...extra);
    spawned.push(c);
    let out = "",
      err = "";
    c.stdout?.on("data", (b: Buffer) => (out += String(b)));
    c.stderr?.on("data", (b: Buffer) => (err += String(b)));
    return ended(c).then((code) => ({
      code,
      out,
      err,
      ms: Date.now() - started,
    }));
  }
  function seenOf(): number {
    const p = peersOut
      .parse(call("a", "peers"))
      .peers.find((x) => x.id === "claude:y");
    assert.ok(p, "peer claude:y missing from peers");
    return p.seen;
  }

  // Urgent: immediate (no coalesce window), exit 0.
  const urgentWait = runWait(["--timeout", "10"]);
  await sleep(300);
  call("a", "send", "@b", "urgent1", "--kind", "blocker", "--op", "u1");
  const urgentAt = Date.now();
  const urgent = await urgentWait;
  assert.equal(urgent.code, 0, urgent.err);
  assert.match(urgent.out, /urgent1/);
  assert.ok(Date.now() - urgentAt < 2000, `urgent took ${Date.now() - urgentAt}ms`);

  // Heartbeat + timeout: empty timeout still advances seen, exit 1.
  const seen0 = seenOf();
  const timedOut = await runWait(["--timeout", "2"]);
  assert.equal(timedOut.code, 1, timedOut.out);
  assert.match(timedOut.err, /"messages":\[\]/);
  assert.ok(seenOf() > seen0, "wait did not count as heartbeat");

  // Low mail is skipped by wait but still pull-visible in inbox.
  call("a", "send", "@b", "low1", "--priority", "low", "--op", "l1");
  const lowWait = await runWait(["--timeout", "3"]);
  assert.equal(lowWait.code, 1, lowWait.out);
  assert.match(JSON.stringify(call("b", "inbox")), /low1/);

  // Normal mail: 1500 ms coalesce from first arrival, then delivery.
  const normalWait = runWait(["--timeout", "10"]);
  await sleep(300);
  call("a", "send", "@b", "normal1", "--op", "n1");
  const normalAt = Date.now();
  const normal = await normalWait;
  assert.equal(normal.code, 0, normal.err);
  assert.match(normal.out, /normal1/);
  assert.ok(
    Date.now() - normalAt >= 900,
    `normal coalesce too fast: ${Date.now() - normalAt}ms`,
  );
  const normalId = waitOut.parse(JSON.parse(normal.out)).messages[0]?.id;
  assert.ok(normalId);

  // Delivered is not acked: still in inbox; second wait ignores it.
  assert.match(JSON.stringify(call("b", "inbox")), /normal1/);
  const again = await runWait(["--timeout", "2"]);
  assert.equal(again.code, 1, again.out);
  call("b", "ack", normalId, "--op", "ackw1");
  assert.doesNotMatch(JSON.stringify(call("b", "inbox")), /normal1/);

  // Late mail at ~3 s: beyond the legacy 2 s rpc timer, so managed
  // long-poll must hold the connection (standalone: hint wake/backstop).
  const lateWait = runWait(["--timeout", "10"]);
  await sleep(3000);
  call("a", "send", "@b", "late1", "--op", "late1");
  const late = await lateWait;
  assert.equal(late.code, 0, late.err);
  assert.match(late.out, /late1/);

  // Parent gone: exit 3 with a distinguishable error.
  const dead = spawn(process.execPath, ["-e", ""]);
  await ended(dead);
  const gone = await runWait(["--timeout", "10", "--parent", String(dead.pid)]);
  assert.equal(gone.code, 3, gone.out);
  assert.match(gone.err, /parent gone/);
}

// Follow-up 4.1b: listen-off explicit wait reports listen_off with
// empty messages and marks nothing delivered; listen-on unchanged.
async function exerciseListenOff(t: TestContext, mode: string) {
  const { child, call, issue } = lab(mode);
  const spawned: ChildProcess[] = [];
  t.after(() => {
    for (const c of spawned) c.kill();
  });
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:x");
  issue("b", "claude:y");
  // b registers with listen off (default); mail exists regardless.
  call("a", "send", "@b", "gated1", "--op", "g1");
  function runWait(): Promise<WaitResult> {
    const started = Date.now(),
      c = child("b", "wait", "--timeout", "5");
    spawned.push(c);
    let out = "",
      err = "";
    c.stdout?.on("data", (b: Buffer) => (out += String(b)));
    c.stderr?.on("data", (b: Buffer) => (err += String(b)));
    return ended(c).then((code) => ({
      code,
      out,
      err,
      ms: Date.now() - started,
    }));
  }
  const gated = await runWait();
  assert.equal(gated.code, 0, gated.err);
  assert.match(gated.out, /"status":"listen_off"/);
  assert.match(gated.out, /"messages":\[\]/);
  assert.ok(gated.ms < 4000, `listen_off gate took ${gated.ms}ms`);
  // Nothing was marked delivered: turning listen on lets a wait
  // deliver the same mail normally.
  call("b", "listen", "on");
  const delivered = await runWait();
  assert.equal(delivered.code, 0, delivered.err);
  assert.match(delivered.out, /gated1/);
  assert.doesNotMatch(delivered.out, /listen_off/);
}

test("listen-off wait gate, standalone", async (t) => {
  await exerciseListenOff(t, "standalone");
});
test("listen-off wait gate, managed", async (t) => {
  await exerciseListenOff(t, "managed");
});

test("kernel wait scenarios, standalone", async (t) => {
  await exercise(t, "standalone");
});
test("kernel wait scenarios, managed", async (t) => {
  await exercise(t, "managed");
});
