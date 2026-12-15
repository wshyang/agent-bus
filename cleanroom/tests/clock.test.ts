import test from "node:test";
import assert from "node:assert/strict";
import { lab, val } from "./util.ts";
import {
  decode,
  empty,
  proofFingerprint,
  send,
  type Context,
  type Mail,
  type Peer,
  type State,
} from "../src/domain.ts";
import { leaderBuiltin } from "../src/builtin/leader.ts";
import { buildContext } from "../src/ext/context.ts";
import type { CommandContext } from "../src/ext/api.ts";
import { Fault, hash, json, owner, profile } from "../src/common.ts";
import {
  CLAIM_TTL,
  LEASE_TTL,
  LEADER_TTL,
  PROOF_TTL,
  monoNow,
  type Clock,
} from "../src/clock.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";

const W = 1800000000000;
function peer(id: string, inc: string, alias: string): Peer {
  return {
    id,
    alias,
    inc,
    source: "",
    grant: "",
    observation: "",
    adapter: "",
    pid: "1",
    start: "0".repeat(64),
    role: "dev",
    vendor: "unknown",
    seen: W,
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
  };
}
let seq = 0;
function ctx(s: State, me: Peer, clock: Clock): CommandContext {
  const c: Context = {
    s,
    me,
    who: {
      principal: me.inc,
      project: "lab",
      kind: "session",
      session: me.id,
      inc: me.inc,
      package: "",
      generation: "",
    },
    at: clock.now,
    clock,
    caller: {
      principal: me.inc,
      kind: "session",
      project: "lab",
      session: me.id,
      verified: true,
    },
    cmd: { action: "", op: "op" + String(++seq), args: {} },
    hint() {},
    pledge() {},
    consume() {},
  };
  return buildContext(c, {
    owner: "builtin:leader",
    mode: "standalone",
    capabilities: ["core.write"],
    write: true,
  }).context;
}
function fails(fn: () => unknown, code: number) {
  assert.throws(fn, (e: unknown) => e instanceof Fault && e.code === code);
}

test("leader freshness follows mono, not wall jumps", () => {
  const s = empty(),
    a = peer("pi:a", "inca", "a"),
    b = peer("claude:b", "incb", "b");
  s.peers.push(a, b);
  const t0: Clock = { now: W, mono: 1000000 };
  const claim = leaderBuiltin(ctx(s, a, t0), {}, "leader.claim");
  assert.equal(claim["epoch"], 1);
  assert.equal(claim["expires"], 1000000 + LEADER_TTL);
  // Wall jumps +2d while mono advances 60s: leader still held.
  const jumped: Clock = { now: W + 2 * 86400000, mono: 1060000 };
  fails(() => leaderBuiltin(ctx(s, b, jumped), {}, "leader.claim"), 5);
  assert.equal(leaderBuiltin(ctx(s, a, jumped), {}, "leader.status")["holder"], a.id);
  assert.equal(
    leaderBuiltin(ctx(s, a, jumped), { body: "x", epoch: "1" }, "leader.checkpoint")[
      "epoch"
    ],
    1,
  );
  // Mono passes the TTL while wall jumps backward: leader expires.
  const later: Clock = {
    now: W - 86400000,
    mono: 1000000 + LEADER_TTL + 1000,
  };
  assert.equal(leaderBuiltin(ctx(s, b, later), {}, "leader.claim")["epoch"], 2);
  fails(
    () => leaderBuiltin(ctx(s, a, later), { body: "x", epoch: "1" }, "leader.checkpoint"),
    6,
  );
});

test("lease expiry follows mono, not wall jumps (acquire, renew, expiry)", () => {
  const s = empty(),
    a = peer("pi:a", "inca", "a"),
    b = peer("claude:b", "incb", "b");
  s.peers.push(a, b);
  const t0: Clock = { now: W, mono: 5000000 };
  leaderBuiltin(ctx(s, a, t0), { resource: "src/**" }, "lease.acquire");
  // Wall jumps +30d, mono advances 60s: lease still held.
  const fwd: Clock = { now: W + 30 * 86400000, mono: 5060000 };
  fails(() => leaderBuiltin(ctx(s, b, fwd), { resource: "src/a" }, "lease.acquire"), 4);
  // Renew with the wall clock jumped backward a day: the new deadline is
  // mono+TTL, so restoring the wall clock must not shorten it.
  const back: Clock = { now: W - 86400000, mono: 6500000 };
  leaderBuiltin(ctx(s, a, back), { resource: "src/**" }, "lease.renew");
  const restored: Clock = {
    now: W,
    mono: 6500000 + LEASE_TTL - 60000,
  };
  fails(
    () => leaderBuiltin(ctx(s, b, restored), { resource: "src/a" }, "lease.acquire"),
    4,
  );
  const listed = leaderBuiltin(ctx(s, a, restored), {}, "lease.list")["leases"];
  assert.ok(Array.isArray(listed));
  assert.equal(listed.length, 1);
  // Mono passes the renewed deadline while wall is far in the past:
  // the lease expires on mono time and another peer can acquire it.
  const expired: Clock = {
    now: W - 30 * 86400000,
    mono: 6500000 + LEASE_TTL + 1000,
  };
  leaderBuiltin(ctx(s, b, expired), { resource: "src/a" }, "lease.acquire");
  const after = leaderBuiltin(ctx(s, b, expired), {}, "lease.list")["leases"];
  assert.ok(Array.isArray(after));
  assert.equal(after.length, 1);
});

test("service path: backward wall jump does not shorten a renewed lease; mono expiry frees it", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  issue("b", "agy:y");
  const clock = { now: Date.now(), mono: monoNow() };
  const run = (
    p: string,
    action: string,
    op: string,
    args: Record<string, string>,
  ) => {
    const prof = profile.parse(json(dir + "/" + p)),
      s = open(root, val(init, "root"), false);
    try {
      return service(
        s,
        { root: prof.root, token: prof.token, cmd: { action, op, args } },
        { scope: 5000, total: 50000 },
        () => clock,
      );
    } finally {
      s.close();
    }
  };
  const lead = run("a", "leader.claim", "lead1", {});
  assert.equal(lead.code, 0);
  assert.equal(lead.data["expires"], clock.mono + LEADER_TTL);
  assert.equal(run("a", "lease.acquire", "lease1", { resource: "res" }).code, 0);
  // Wall jumps backward a day; renew aligns the deadline to mono.
  clock.now -= 86400000;
  assert.equal(run("a", "lease.renew", "lease2", { resource: "res" }).code, 0);
  // Wall restored; mono advances one minute: both still held.
  clock.now += 86400000;
  clock.mono += 60000;
  assert.equal(run("b", "lease.acquire", "lease3", { resource: "res" }).code, 4);
  assert.equal(
    run("a", "leader.checkpoint", "lead2", { body: "x", epoch: "1" }).code,
    0,
  );
  // Mono passes every deadline without the wall clock moving: freed.
  clock.mono += LEASE_TTL;
  assert.equal(run("b", "lease.acquire", "lease4", { resource: "res" }).code, 0);
  const claim = run("b", "leader.claim", "lead3", {});
  assert.equal(claim.code, 0);
  assert.equal(claim.data["epoch"], 2);
});

function svcRun(dir: string, root: string, rootTok: string, clock: Clock) {
  return (p: string, action: string, op: string, args: Record<string, string>) => {
    const prof = profile.parse(json(dir + "/" + p)),
      s = open(root, rootTok, false);
    try {
      return service(
        s,
        { root: prof.root, token: prof.token, cmd: { action, op, args } },
        { scope: 5000, total: 50000 },
        () => clock,
      );
    } finally {
      s.close();
    }
  };
}

test("claim expiry follows mono, not wall jumps (service path)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  issue("b", "agy:y");
  const clock = { now: Date.now(), mono: monoNow() };
  const run = svcRun(dir, root, val(init, "root"), clock);
  assert.equal(
    run("a", "send", "send1", {
      to: "queue:any/dev",
      body: "job",
      kind: "task.assign",
    }).code,
    0,
  );
  const c1 = run("a", "claim", "claim1", {});
  assert.equal(c1.code, 0);
  assert.equal(c1.data["until"], clock.mono + CLAIM_TTL);
  // Wall jumps +2d while mono advances 60s: claim still held by a,
  // so b cannot take it and a can still release it.
  clock.now += 2 * 86400000;
  clock.mono += 60000;
  assert.equal(run("b", "heartbeat", "hb1", { state: "idle" }).code, 0);
  assert.notEqual(run("b", "claim", "claim2", {}).code, 0);
  assert.equal(run("a", "heartbeat", "hb2", { state: "idle" }).code, 0);
  assert.equal(
    run("a", "release-claim", "rel1", { id: String(c1.data["id"]) }).code,
    0,
  );
  // Re-claim, then mono passes the TTL while wall jumps backward:
  // expired on mono time, so a can no longer release and b can claim.
  const c2 = run("a", "claim", "claim3", {});
  assert.equal(c2.code, 0);
  clock.now -= 30 * 86400000;
  clock.mono += CLAIM_TTL + 1000;
  assert.equal(run("a", "heartbeat", "hb3", { state: "idle" }).code, 0);
  assert.notEqual(
    run("a", "release-claim", "rel2", { id: String(c2.data["id"]) }).code,
    0,
  );
  assert.equal(run("b", "heartbeat", "hb4", { state: "idle" }).code, 0);
  const c3 = run("b", "claim", "claim4", {});
  assert.equal(c3.code, 0);
  assert.equal(c3.data["id"], c2.data["id"]);
});

test("attest proof expiry follows mono, not wall jumps (domain send)", () => {
  const me = peer("pi:x", "inc-a", "a"),
    other = peer("claude:y", "inc-b", "b");
  other.pid = String(process.pid);
  other.start = owner(String(process.pid));
  const s = empty();
  s.peers.push(me, other);
  const args = { to: "claude:y", body: "hi", proof: "secret" };
  const seed = (mono: number) => {
    s.proofs = [
      {
        key: hash("secret"),
        inc: me.inc,
        expires: mono + PROOF_TTL,
        op: "op1",
        fingerprint: proofFingerprint(args),
      },
    ];
  };
  const ctxFor = (clock: Clock): Context => ({
    s,
    me,
    who: {
      principal: me.inc,
      project: "lab",
      kind: "session",
      session: me.id,
      inc: me.inc,
      package: "",
      generation: "",
    },
    at: clock.now,
    clock,
    caller: {
      principal: me.inc,
      kind: "session",
      project: "lab",
      session: me.id,
      verified: true,
    },
    cmd: { action: "send", op: "op1", args },
    hint() {},
    pledge() {},
    consume() {},
  });
  // Wall jumps +30d while mono advances 6s (< proof TTL): proof lives.
  seed(2000000);
  const jumped: Clock = { now: W + 30 * 86400000, mono: 2006000 };
  other.seen = jumped.now;
  send(ctxFor(jumped), args);
  assert.equal(s.messages.at(-1)?.attested, true);
  assert.equal(s.proofs.length, 0);
  // Mono passes the deadline while wall is long past: proof dead.
  seed(jumped.mono);
  const later: Clock = {
    now: W,
    mono: jumped.mono + PROOF_TTL + 1000,
  };
  other.seen = later.now;
  assert.throws(() => send(ctxFor(later), args), /invalid proof/);
});

test("service drops pre-fix wall-clock claim/proof expiries, keeps mono ones", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  const clock = { now: Date.now(), mono: 5000000 };
  const run = svcRun(dir, root, val(init, "root"), clock);
  const store = open(root, val(init, "root"), false);
  try {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name=?")
      .get("lab");
    assert.ok(row);
    const s = decode(String(row["body"]));
    const me = s.peers.find((p) => p.id === "pi:x");
    assert.ok(me);
    s.proofs.push(
      {
        key: hash("wallproof"),
        inc: me.inc,
        expires: clock.now + PROOF_TTL,
        op: "send",
        fingerprint: hash("f1"),
      },
      {
        key: hash("monoproof"),
        inc: me.inc,
        expires: clock.mono + PROOF_TTL,
        op: "send",
        fingerprint: hash("f2"),
      },
    );
    const mail = (id: string, until: number): Mail => ({
      id,
      from: "pi:x",
      at: clock.now,
      to: "queue:any/dev",
      subject: "task.assign",
      body: "job",
      kind: "task.assign",
      priority: "normal",
      thread: id,
      parent: null,
      recipients: [],
      ack: [],
      delivered: [],
      muted: [],
      granted: [],
      attested: false,
      claim: me.inc,
      until,
      cancelled: false,
      recovery: false,
      artifact: "",
      batch: "",
    });
    s.messages.push(
      mail("mwall", clock.now + CLAIM_TTL),
      mail("mmono", clock.mono + CLAIM_TTL),
    );
    store.db
      .prepare("UPDATE project SET body=? WHERE name=?")
      .run(JSON.stringify(s), "lab");
  } finally {
    store.close();
  }
  assert.equal(run("a", "heartbeat", "hb1", { state: "idle" }).code, 0);
  const store2 = open(root, val(init, "root"), false);
  try {
    const row = store2.db
      .prepare("SELECT body FROM project WHERE name=?")
      .get("lab");
    assert.ok(row);
    const s = decode(String(row["body"]));
    assert.deepEqual(
      s.proofs.map((p) => p.key),
      [hash("monoproof")],
    );
    assert.equal(s.messages.find((m) => m.id === "mwall")?.until, 0);
    assert.equal(
      s.messages.find((m) => m.id === "mmono")?.until,
      clock.mono + CLAIM_TTL,
    );
  } finally {
    store2.close();
  }
});
