import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { lab, ready, ended, val } from "./util.ts";
import { decode, type Peer } from "../src/domain.ts";
import { profile, json } from "../src/common.ts";
import { monoNow } from "../src/clock.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";
import { registry } from "../src/registry.ts";

const peerList = z.object({
  peers: z.array(
    z.object({
      alias: z.string(),
      live: z.boolean(),
      seen: z.number(),
    }),
  ),
});
const WINDOW = 300000;

test("service: verified read poll refreshes liveness and persists; stopped peer cannot revive", () => {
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
  const peersOf = (op: string) =>
    peerList.parse(run("b", "peers", op, {}).data).peers;
  assert.equal(run("a", "inbox", "in1", {}).code, 0);
  // Silence longer than the live window: pre-2.4 this poll was refused
  // with "stale binding" and the pull client could never recover.
  clock.now += WINDOW + 1000;
  assert.equal(run("a", "inbox", "in2", {}).code, 0);
  const after = peersOf("p1").find((p) => p.alias === "a");
  assert.ok(after);
  assert.equal(after.live, true);
  assert.equal(after.seen, clock.now);
  // A stopped (deregistered) peer does not revive on verified requests.
  assert.equal(run("a", "deregister", "dg1", {}).code, 0);
  clock.now += 1000;
  assert.equal(run("a", "inbox", "in3", {}).code, 2);
});

test("managed pull client: poll after long silence restores liveness", async (t) => {
  const { issue, child, call, root, init } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "agy:y");
  const seenOf = (o: unknown, alias: string) => {
    const p = peerList.parse(o).peers.find((x) => x.alias === alias);
    assert.ok(p);
    return p;
  };
  assert.equal(seenOf(call("b", "peers"), "a").live, true);
  d.kill();
  await ended(d);
  // Backdate a's seen beyond the live window while the daemon is down.
  const store = open(root, val(init, "root"), true);
  try {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name='lab'")
      .get();
    assert.ok(row);
    const s = decode(z.string().parse(row["body"])),
      p = s.peers.find((x) => x.id === "pi:x");
    assert.ok(p);
    p.seen -= WINDOW + 1000;
    store.db
      .prepare("UPDATE project SET body=? WHERE name='lab'")
      .run(JSON.stringify(s));
  } finally {
    store.close();
  }
  const d2 = child("op", "daemon", "start");
  t.after(() => d2.kill());
  await ready(d2);
  assert.equal(seenOf(call("b", "peers"), "a").live, false);
  // The pull poll itself is the heartbeat: succeeds and is persisted.
  call("a", "inbox");
  const revived = seenOf(call("b", "peers"), "a");
  assert.equal(revived.live, true);
  assert.ok(revived.seen > Date.now() - WINDOW);
});

// Ticket 36 (slice 4.2): explicit verified heartbeat revives a stopped
// slot for session+adapter kinds only; no TTL/purge; never MCP.
function storedPeer(root: string, initRoot: string, alias: string, managed = false) {
  const store = open(root, initRoot, managed);
  try {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name='lab'")
      .get();
    assert.ok(row);
    const p = decode(z.string().parse(row["body"])).peers.find(
      (x) => x.alias === alias,
    );
    assert.ok(p);
    return p;
  } finally {
    store.close();
  }
}
function mutatePeer(
  root: string,
  initRoot: string,
  alias: string,
  fn: (p: Peer) => void,
  managed = true,
) {
  const store = open(root, initRoot, managed);
  try {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name='lab'")
      .get();
    assert.ok(row);
    const s = decode(z.string().parse(row["body"]));
    const p = s.peers.find((x) => x.alias === alias);
    assert.ok(p);
    fn(p);
    store.db
      .prepare("UPDATE project SET body=? WHERE name='lab'")
      .run(JSON.stringify(s));
  } finally {
    store.close();
  }
}

test("heartbeat registry: session+adapter scopes, no view scope, no MCP tool (ticket 36)", () => {
  const def = registry.get("heartbeat");
  assert.ok(def);
  assert.equal(def.scopes.session, "full");
  assert.equal(def.scopes.adapter, "full");
  assert.equal(def.scopes.view, undefined);
  assert.equal(def.mcp, undefined);
  assert.ok(registry.allowed("session").has("heartbeat"));
  assert.ok(registry.allowed("adapter").has("heartbeat"));
  assert.ok(!registry.allowed("view").has("heartbeat"));
});

test("service: stopped session heartbeat revives (stopped cleared, seen refreshed) (ticket 36)", () => {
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
  assert.equal(run("a", "deregister", "dg36", {}).code, 0);
  clock.now += 1000;
  // Poll/read does not revive a stopped peer.
  assert.equal(run("a", "inbox", "in36a", {}).code, 2);
  const hb = run("a", "heartbeat", "hb36", { state: "idle" });
  assert.equal(hb.code, 0, JSON.stringify(hb.data));
  assert.equal(z.object({ seen: z.number() }).parse(hb.data).seen, clock.now);
  const p = storedPeer(root, val(init, "root"), "a");
  assert.equal(p.stopped, 0);
  assert.equal(p.seen, clock.now);
  // Revived slot serves normal verified requests again.
  assert.equal(run("a", "inbox", "in36b", {}).code, 0);
});

test("service: heartbeat accepts online status, records not-busy (I27)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  const clock = { now: Date.now(), mono: monoNow() };
  const run = (
    action: string,
    op: string,
    args: Record<string, string>,
  ) => {
    const prof = profile.parse(json(dir + "/a")),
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
  assert.equal(run("heartbeat", "hbOn1", { state: "busy" }).code, 0);
  assert.equal(storedPeer(root, val(init, "root"), "a").busy, true);
  clock.now += 1000;
  const hb = run("heartbeat", "hbOn2", { state: "online" });
  assert.equal(hb.code, 0, JSON.stringify(hb.data));
  const p = storedPeer(root, val(init, "root"), "a");
  assert.equal(p.busy, false);
  assert.equal(p.seen, clock.now);
  assert.equal(p.stopped, 0);
  assert.notEqual(run("heartbeat", "hbOn3", { state: "bogus" }).code, 0);
});

test("service: quota-paused heartbeat revives stopped but never lifts pause (I28t)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  const clock = { now: Date.now(), mono: monoNow() };
  const run = (
    action: string,
    op: string,
    args: Record<string, string>,
  ) => {
    const prof = profile.parse(json(dir + "/a")),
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
  const stored = () => storedPeer(root, val(init, "root"), "a");
  assert.equal(run("quota.pause", "qp1", {}).code, 0);
  assert.equal(stored().paused, true);
  // Heartbeat while paused: liveness/busy still update, pause holds.
  clock.now += 1000;
  assert.equal(run("heartbeat", "hbP1", { state: "busy" }).code, 0);
  assert.equal(stored().paused, true);
  assert.equal(stored().busy, true);
  assert.equal(stored().seen, clock.now);
  // Stop, then verified heartbeat revives the slot — pause survives.
  assert.equal(run("deregister", "dgP1", {}).code, 0);
  assert.ok(stored().stopped > 0);
  clock.now += 1000;
  assert.equal(run("heartbeat", "hbP2", { state: "online" }).code, 0);
  assert.equal(stored().stopped, 0);
  assert.equal(stored().paused, true);
  assert.equal(stored().busy, false);
  // Only explicit quota.resume lifts the pause.
  assert.equal(run("quota.resume", "qr1", {}).code, 0);
  assert.equal(stored().paused, false);
});

test("service: wrong-token heartbeat cannot revive stopped session (ticket 36)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  const clock = { now: Date.now(), mono: monoNow() };
  const run = (
    action: string,
    op: string,
    args: Record<string, string>,
    token?: string,
  ) => {
    const prof = profile.parse(json(dir + "/a")),
      s = open(root, val(init, "root"), false);
    try {
      return service(
        s,
        {
          root: prof.root,
          token: token ?? prof.token,
          cmd: { action, op, args },
        },
        { scope: 5000, total: 50000 },
        () => clock,
      );
    } finally {
      s.close();
    }
  };
  assert.equal(run("deregister", "dgw", {}).code, 0);
  // Unverified heartbeat neither revives nor clears the stopped flag.
  assert.equal(run("heartbeat", "hbw", { state: "idle" }, "wrong-token-value").code, 2);
  assert.ok(storedPeer(root, val(init, "root"), "a").stopped > 0);
  // Same-incarnation verified heartbeat still revives afterwards.
  assert.equal(run("heartbeat", "hbw2", { state: "idle" }).code, 0);
  assert.equal(storedPeer(root, val(init, "root"), "a").stopped, 0);
});

test("managed CLI: stopped adapter heartbeat revives; view heartbeat refused (ticket 36)", async (t) => {
  const { call, child, dir, issue, root, init, run } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  const grant = ["--project", "lab", "--package", "a".repeat(64), "--out"];
  call("op", "grant", "adapter", "pi:x", ...grant, dir + "/adapter");
  call("op", "grant", "view", ...grant, dir + "/view");
  call("a", "deregister");
  // Non-heartbeat adapter request does not revive.
  assert.equal(run("adapter", ["inbox"], 2)["error"], "stale binding");
  const hb = call("adapter", "heartbeat", "idle");
  assert.ok(z.number().parse(hb["seen"]) > Date.now() - WINDOW);
  const peers = peerList.parse(call("b", "peers")).peers;
  assert.equal(peers.find((x) => x.alias === "a")?.live, true);
  // View kind has no heartbeat scope; owner kind is handler-refused.
  assert.equal(run("view", ["heartbeat", "idle"], 2)["error"], "unknown command");
  // Owner has no peer row: refused before the kind check.
  assert.equal(run("op", ["heartbeat", "idle"], 2)["error"], "session required");
  d.kill();
  await ended(d);
  assert.equal(storedPeer(root, val(init, "root"), "a", true).stopped, 0);
});

test("managed CLI: dead incarnation heartbeat on stopped peer refused (ticket 36)", async (t) => {
  const { call, child, issue, root, init, run } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("a", "deregister");
  d.kill();
  await ended(d);
  // Verified mismatch: stored start no longer matches the pid's OS
  // start, so no heartbeat (even explicit) may revive the slot.
  mutatePeer(root, val(init, "root"), "a", (p) => {
    p.start = "f".repeat(64);
  });
  d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  assert.equal(run("a", ["heartbeat", "idle"], 2)["error"], "stale binding");
  const peers = peerList.parse(call("b", "peers")).peers;
  assert.equal(peers.find((x) => x.alias === "a")?.live, false);
  d.kill();
  await ended(d);
  assert.ok(storedPeer(root, val(init, "root"), "a", true).stopped > 0);
});

test("MCP: tools/list omits heartbeat and heartbeat call is -32602 (ticket 36)", () => {
  const { args, issue } = lab();
  issue("a", "pi:x");
  const reqs = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fake", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    {
      id: 100,
      method: "tools/call",
      params: {
        name: "heartbeat",
        arguments: { state: "idle", op: "hb-mcp1" },
      },
    },
  ];
  const r = spawnSync(process.execPath, args("a", "mcp"), {
    encoding: "utf8",
    input:
      reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
      "\n",
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  const line = z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.int(), z.string()]).optional(),
    result: z.unknown().optional(),
    error: z.strictObject({ code: z.int(), message: z.string() }).optional(),
  });
  const byId = new Map(
    r.stdout
      .trim()
      .split("\n")
      .map((s) => line.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  const listed = z
    .object({ tools: z.array(z.object({ name: z.string() })) })
    .parse(byId.get(2)?.result);
  assert.ok(
    !listed.tools.some((x) => x.name === "heartbeat"),
    "heartbeat must not be an MCP tool",
  );
  assert.equal(byId.get(100)?.error?.code, -32602);
});

// Task 2.4 (shape i'): a verified session WRITE that fails downstream
// still refreshes seen — the touch is re-persisted after the write
// transaction rolls back. Pre-touch refusals (unverified, stopped)
// must not heartbeat, and the re-persist must not clobber concurrent
// commits (fresh re-read inside its own transaction).
test("service: failed verified writes heartbeat; pre-touch refusals do not (2.4)", () => {
  const { dir, root, init, issue } = lab();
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
  const seenA = () => storedPeer(root, val(init, "root"), "a").seen;
  const bump = () => {
    clock.now += 60000;
  };

  // Failed claim (empty queue) refreshes seen.
  bump();
  assert.equal(run("a", "claim", "c1", {}).code, 1);
  assert.equal(seenA(), clock.now);

  // b commits a message; a's failed send (unknown peer) refreshes
  // seen without clobbering b's commit — the mail stays claimable.
  bump();
  assert.equal(
    run("b", "send", "s1", { to: "queue:any/dev", body: "keep" }).code,
    0,
  );
  bump();
  assert.notEqual(
    run("a", "send", "s2", { to: "pi:ghost", body: "x" }).code,
    0,
  );
  assert.equal(seenA(), clock.now);
  assert.equal(run("a", "claim", "c2", {}).code, 0);

  // Unverified (broken pid/start binding): refused before the touch
  // point, seen unchanged.
  const beforeUnverified = seenA();
  const origStart = storedPeer(root, val(init, "root"), "a").start;
  mutatePeer(
    root,
    val(init, "root"),
    "a",
    (p) => {
      p.start = "0".repeat(64);
    },
    false,
  );
  bump();
  assert.equal(run("a", "claim", "c3", {}).code, 2);
  assert.equal(seenA(), beforeUnverified);
  mutatePeer(
    root,
    val(init, "root"),
    "a",
    (p) => {
      p.start = origStart;
    },
    false,
  );

  // Stopped peer: refused before the touch point, seen unchanged
  // beyond the deregister request's own touch.
  assert.equal(run("a", "deregister", "dg", {}).code, 0);
  const beforeStopped = seenA();
  bump();
  assert.equal(run("a", "claim", "c4", {}).code, 2);
  assert.equal(seenA(), beforeStopped);
});
