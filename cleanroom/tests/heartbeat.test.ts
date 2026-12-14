import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { lab, ready, ended, val } from "./util.ts";
import { decode } from "../src/domain.ts";
import { profile, json } from "../src/common.ts";
import { monoNow } from "../src/clock.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";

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
