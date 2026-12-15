import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { createConnection } from "node:net";
import { lab, ready, ended, val } from "./util.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { profile, json } from "../src/common.ts";
import { lines } from "../src/wire.ts";
import { open } from "../src/storage.ts";
import { service, serviceWait } from "../src/service.ts";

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

// Tier2 slice B: delivery marks must not become durable before the
// response is handed off. A client that disconnects mid-coalesce
// (mail already arrived server-side) retries wait and must receive
// the same mail — marks from the abandoned poll must not suppress it.
async function exerciseDisconnect(t: TestContext, mode: string) {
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
  const first = child("b", "wait", "--timeout", "10");
  spawned.push(first);
  await sleep(300);
  // Send with same-op retry: under heavy host load the managed rpc
  // can report outcome-unknown after commit (receipt replay makes
  // the retry safe); inbox check covers the committed-anyway case.
  let sentOk = false;
  for (let i = 0; i < 4 && !sentOk; i++) {
    try {
      call("a", "send", "@b", "disc1", "--op", "disc1");
      sentOk = true;
    } catch {
      try {
        if (JSON.stringify(call("b", "inbox")).includes("disc1"))
          sentOk = true;
      } catch {
        /* retry */
      }
    }
  }
  assert.ok(sentOk, "send disc1 never landed");
  // Inside the 1500 ms coalesce window: mail has arrived and been
  // polled server-side, but no response has been handed off yet.
  // Kill ASAP after send receipt (receipt itself is delayed under
  // host load, eating into the window).
  await sleep(150);
  first.kill();
  await ended(first);
  // Let any server-side loop settle (managed worker polls parent
  // liveness; standalone loop died with the client process).
  await sleep(3000);
  const retry = child("b", "wait", "--timeout", "5");
  spawned.push(retry);
  let out = "",
    err = "";
  retry.stdout?.on("data", (b: Buffer) => (out += String(b)));
  retry.stderr?.on("data", (b: Buffer) => (err += String(b)));
  const code = await ended(retry);
  assert.equal(code, 0, err);
  assert.match(out, /disc1/, "retry wait lost mail from abandoned wait");
}

// Tier2 slice B: an oversized backlog drains in bounded batches.
// Each wait response must fit the 65536-byte wire frame (the client
// rpc refuses larger frames), batches must not duplicate, and the
// union over successive waits must cover every sent id.
async function exerciseOversized(t: TestContext, mode: string) {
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
  const sent = new Set<string>();
  for (let i = 0; i < 40; i++) {
    // Same-op retry on outcome-unknown (rpc 5 s timer under host
    // load): receipt replay returns the committed id unchanged.
    let id = "";
    for (let k = 0; k < 4 && !id; k++) {
      try {
        id = z
          .object({ id: z.string() })
          .parse(
            call("a", "send", "@b", `${i}:` + "x".repeat(2000), "--op", `ov${i}`),
          ).id;
      } catch {
        /* retry same op */
      }
    }
    assert.ok(id, `send ov${i} never landed`);
    sent.add(id);
  }
  const received = new Set<string>();
  let waits = 0;
  while (received.size < sent.size && waits < 8) {
    const c = child("b", "wait", "--timeout", "5");
    spawned.push(c);
    let out = "",
      err = "";
    c.stdout?.on("data", (b: Buffer) => (out += String(b)));
    c.stderr?.on("data", (b: Buffer) => (err += String(b)));
    const code = await ended(c);
    assert.equal(code, 0, err);
    assert.ok(
      Buffer.byteLength(out) < 65536,
      `wait response exceeded wire frame: ${Buffer.byteLength(out)}`,
    );
    for (const m of waitOut.parse(JSON.parse(out)).messages) {
      assert.ok(!received.has(m.id), `duplicate delivery of ${m.id}`);
      received.add(m.id);
    }
    waits++;
  }
  assert.ok(waits >= 2, `backlog drained in ${waits} wait(s), want >= 2`);
  assert.deepEqual(received, sent, "drained ids differ from sent ids");
}

// Tier2 slice B: connection-only abandonment (socket close while the
// client process stays alive) must cancel the managed wait loop
// before confirm; retry wait re-offers the same mail.
test("socket-close abandonment retry re-offers mail, managed", async (t) => {
  const { dir, child, call, issue } = lab("managed");
  const spawned: ChildProcess[] = [];
  t.after(() => {
    for (const c of spawned) c.kill();
  });
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");
  const p = profile.parse(json(dir + "/b"));
  const sock = createConnection(p.path + "/bus.sock");
  sock.on("error", () => {});
  t.after(() => sock.destroy());
  const incoming = lines(sock);
  sock.write(
    JSON.stringify({ wire: 1, root: p.root, nonce: "sockabandon" }) + "\n",
  );
  await incoming.next(); // server proof
  sock.write(
    JSON.stringify({
      token: p.token,
      root: p.root,
      cmd: { action: "wait", op: "sockwait", args: { timeout: "10" } },
    }) + "\n",
  );
  await sleep(300);
  call("a", "send", "@b", "sockdisc", "--op", "sockdisc");
  // Inside the 1500 ms coalesce window: mail collected server-side,
  // no response handed off yet.
  await sleep(150);
  sock.destroy(); // transport close only; test runner process survives
  await sleep(500);
  const retry = child("b", "wait", "--timeout", "5");
  spawned.push(retry);
  let out = "",
    err = "";
  retry.stdout?.on("data", (b: Buffer) => (out += String(b)));
  retry.stderr?.on("data", (b: Buffer) => (err += String(b)));
  const code = await ended(retry);
  assert.equal(code, 0, err);
  assert.match(out, /sockdisc/, "retry wait lost mail from closed socket");
});

// Tier2 slice B: confirm is an internal channel, not request data. A
// crafted confirm arg through the normal invoke path behaves as a
// plain snapshot and persists no delivered marks.
test("crafted wait confirm arg persists no marks, standalone", () => {
  const { dir, root, call, issue, init } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");
  const mailId = val(call("a", "send", "@b", "crafted", "--op", "crafted"));
  const p = profile.parse(json(dir + "/b"));
  const store = open(root, val(init, "root"), false);
  let r: ReturnType<typeof service>;
  try {
    r = service(store, {
      root: p.root,
      token: p.token,
      cmd: {
        action: "wait",
        op: "craftedwait",
        args: { confirm: mailId, timeout: "5" },
      },
    });
  } finally {
    store.close();
  }
  assert.equal(r.code, 0, JSON.stringify(r));
  const ids = waitOut.parse(r.data).messages.map((m) => m.id);
  assert.ok(ids.includes(mailId), "crafted wait did not act as snapshot");
  // Normal wait still delivers the same mail: no durable mark landed.
  const retry = waitOut.parse(call("b", "wait", "--timeout", "5"));
  assert.ok(
    retry.messages.some((m) => m.id === mailId),
    "crafted confirm arg suppressed redelivery",
  );
});

// Tier2 slice B: deterministic final-snapshot/handoff boundary. The
// managed serviceWait (signal supplied by executor) must return the
// proposed batch WITHOUT persisting delivery marks; only the trusted
// internal commit after wire hands the response off may mark exactly
// that batch. If the response is dropped before handoff, the plain
// snapshot still re-offers the mail.
test("managed wait proposes unmarked batch until handoff commit", async () => {
  const { dir, root, call, issue, init } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");
  const mailId = val(
    call("a", "send", "@b", "boundary", "--kind", "blocker", "--op", "boundary"),
  );
  const p = profile.parse(json(dir + "/b"));
  const raw = {
    root: p.root,
    token: p.token,
    cmd: {
      action: "wait",
      op: "boundarywait",
      args: { timeout: "5" },
    },
  };
  const store = open(root, val(init, "root"), false);
  const confirms: string[][] = [];
  try {
    const snap = (r: unknown, confirm?: readonly string[]) => {
      if (confirm) confirms.push([...confirm]);
      return service(
        store,
        r,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm ? { confirmWait: confirm } : undefined,
      );
    };
    const ac = new AbortController();
    const r = await serviceWait(raw, snap, undefined, undefined, ac.signal);
    assert.equal(r.code, 0, JSON.stringify(r));
    const ids = waitOut.parse(r.data).messages.map((m) => m.id);
    assert.ok(ids.includes(mailId), "proposed batch missing mail");
    assert.equal(confirms.length, 0, "managed wait committed before handoff");
    // Dropped before handoff: no durable mark, mail re-offered.
    const plain = service(store, raw);
    assert.ok(
      waitOut.parse(plain.data).messages.some((m) => m.id === mailId),
      "proposed batch was marked before handoff",
    );
    // Simulated wire handoff commits just this proposed batch.
    const commit = service(store, raw, undefined, undefined, undefined, undefined, {
      confirmWait: ids,
    });
    assert.equal(commit.code, 0, JSON.stringify(commit));
    const after = service(store, raw);
    assert.ok(
      !waitOut.parse(after.data).messages.some((m) => m.id === mailId),
      "handoff commit did not persist delivered mark",
    );
  } finally {
    store.close();
  }
});

// Tier2 slice B wire seam: commit is gated on completion of the full
// socket write, not end() returning (queued). Injectable async/partial
// write failure after end() returns must cancel WITHOUT committing;
// retry re-offers the mail. Next successful full write commits once:
// the following wait does not re-offer it.
test("wire write failure after end() does not commit wait handoff", async (t) => {
  const { call, issue, args } = lab("managed");
  const spawned: ChildProcess[] = [];
  t.after(() => {
    for (const c of spawned) c.kill();
  });
  const d = spawn(process.execPath, args("op", "daemon", "start"), {
    stdio: "pipe",
    env: { ...process.env, AIR_TEST_WIRE_WRITE_FAULT: "1" },
  });
  spawned.push(d);
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");
  val(call("a", "send", "@b", "wirefault", "--kind", "blocker", "--op", "wirefault"));
  function waitChild(timeout: string) {
    const c = spawn(process.execPath, args("b", "wait", "--timeout", timeout), {
      stdio: "pipe",
    });
    spawned.push(c);
    let out = "",
      err = "";
    c.stdout?.on("data", (b: Buffer) => (out += String(b)));
    c.stderr?.on("data", (b: Buffer) => (err += String(b)));
    return ended(c).then((code) => ({ code, out, err }));
  }
  const faulted = await waitChild("5");
  assert.notEqual(
    faulted.code,
    0,
    `injected partial write unexpectedly succeeded: ${faulted.out}${faulted.err}`,
  );
  const retry = await waitChild("5");
  assert.equal(retry.code, 0, retry.err);
  assert.match(retry.out, /wirefault/, "partial write committed marks; retry lost mail");
  const after = await waitChild("1");
  assert.equal(after.code, 1, after.out);
  assert.match(after.err, /"messages":\[\]/);
});

test("disconnect-mid-wait retry receives same mail, standalone", async (t) => {
  await exerciseDisconnect(t, "standalone");
});
test("disconnect-mid-wait retry receives same mail, managed", async (t) => {
  await exerciseDisconnect(t, "managed");
});
test("oversized backlog drains in bounded batches, standalone", async (t) => {
  await exerciseOversized(t, "standalone");
});
test("oversized backlog drains in bounded batches, managed", async (t) => {
  await exerciseOversized(t, "managed");
});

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
