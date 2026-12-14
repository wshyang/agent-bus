import test from "node:test";
import assert from "node:assert/strict";
import { lab, ready } from "./util.ts";

// Task 2.3 (ticket 9): builtin:work and builtin:leader defs flipped to
// modes.managed=true. The same scenario must behave identically in
// standalone and managed modes: leader, lease, swarm, tasks, fanout,
// claim, release-claim and cancel.
async function scenario(
  mode: "standalone" | "managed",
  t: { after: (fn: () => void) => void },
) {
  const { call, issue, run, child } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:q");
  issue("b", "claude:r");

  // Leader: claim, contention, status, checkpoint.
  assert.equal(call("a", "leader", "claim")["epoch"], 1);
  run("b", ["leader", "claim"], 5);
  const status = call("a", "leader", "status");
  assert.equal(status["holder"], "pi:q");
  assert.equal(status["epoch"], 1);
  call("a", "leader", "checkpoint", "state-1", "--epoch", "1");
  assert.equal(call("a", "leader", "status")["checkpoint"], "state-1");

  // Leases: acquire, conflict, check, list, renew.
  assert.deepEqual(call("a", "lease", "acquire", "src/**"), {
    resources: ["src/**"],
  });
  run("b", ["lease", "acquire", "src/a"], 4);
  assert.deepEqual(call("a", "lease", "check", "src/**"), {
    resources: ["src/**"],
  });
  assert.match(JSON.stringify(call("a", "lease", "list")), /src\/\*\*/);
  call("a", "lease", "renew", "src/**");

  // Swarm and tasks: init, add with dependency, cycle refused, list.
  assert.equal(call("a", "swarm", "init", "demo", "--epoch", "1")["run"], "demo");
  call("a", "tasks", "add", "x", "--epoch", "1");
  call("a", "tasks", "add", "y", "--epoch", "1", "--depends-on", "x");
  run("a", ["tasks", "update", "x", "--epoch", "1", "--depends-on", "y"], 2);
  const listed = JSON.stringify(call("a", "tasks", "list"));
  assert.match(listed, /"x"/);
  assert.match(listed, /"y"/);
  assert.equal(call("a", "swarm", "status")["run"], "demo");

  // Fanout -> claim -> release-claim -> cancel.
  const fan = call(
    "a",
    "fanout",
    JSON.stringify([
      { to: "queue:any/dev", body: "job one" },
      { to: "@b", body: "job two" },
    ]),
  );
  const ids = fan["ids"];
  assert.ok(Array.isArray(ids) && ids.length === 2, JSON.stringify(fan));
  const first = String(ids[0] ?? ""),
    second = String(ids[1] ?? "");
  const claimed = call("b", "claim");
  assert.equal(claimed["id"], first);
  assert.match(JSON.stringify(claimed["data"]), /job one/);
  assert.equal(call("b", "release-claim", first)["released"], first);
  assert.equal(call("a", "cancel", second)["cancelled"], 1);
  const inboxText = JSON.stringify(call("b", "inbox"));
  assert.match(inboxText, /"kind":"task\.cancel"/);
  assert.match(inboxText, /job two[\s\S]*?"cancelled":true/);

  // Finish: tasks cancelled, swarm closed, lease released,
  // leadership transferred and released.
  call("a", "tasks", "update", "x", "--epoch", "1", "--state", "cancelled");
  call("a", "tasks", "update", "y", "--epoch", "1", "--state", "cancelled");
  assert.equal(call("a", "swarm", "close", "--epoch", "1")["closed"], true);
  call("a", "lease", "release", "src/**");
  assert.deepEqual(call("a", "lease", "list"), { leases: [] });
  assert.equal(call("a", "leader", "transfer", "@b", "--epoch", "1")["epoch"], 2);
  assert.equal(call("b", "leader", "release", "--epoch", "2")["epoch"], 3);
  assert.equal(call("a", "leader", "status")["holder"], null);
}

test("work/leader scenario in standalone mode", async (t) => {
  await scenario("standalone", t);
});

test("work/leader scenario in managed mode", async (t) => {
  await scenario("managed", t);
});
