import test from "node:test";
import assert from "node:assert/strict";
import { lab, val } from "./util.ts";
import { empty, type Context, type Peer, type State } from "../src/domain.ts";
import { leaderBuiltin } from "../src/builtin/leader.ts";
import { buildContext } from "../src/ext/context.ts";
import type { CommandContext } from "../src/ext/api.ts";
import { Fault, profile, json } from "../src/common.ts";
import {
  LEASE_TTL,
  LEADER_TTL,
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
