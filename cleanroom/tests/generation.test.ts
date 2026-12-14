import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { lab, ready, ended } from "./util.ts";

// Task 2.1 (ticket 11): daemon generation on start. Restarting the
// managed daemon revokes leases, marks interrupted claims
// recovery-required (no double claim, no implicit adoption), and keeps
// the leader only when its holder re-verifies alive.
// Task 3.4: generation mismatch also kills trust grants (peer and
// project-wide); both are re-grantable in the new generation.

test("restart revokes leases and marks claims recovery-required", async (t) => {
  const { call, issue, run, child } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:a");
  issue("b", "pi:b");
  call("a", "lease", "acquire", "src/**");
  call("a", "lease", "acquire", "data/**");
  assert.equal(run("b", ["lease", "acquire", "src/a"], 4)["error"], "lease conflict");
  const fan = call(
    "a",
    "fanout",
    JSON.stringify([{ to: "queue:any/dev", body: "job one" }]),
  );
  const ids = fan["ids"];
  assert.ok(Array.isArray(ids) && ids.length === 1, JSON.stringify(fan));
  const id = String(ids[0] ?? "");
  assert.equal(call("b", "claim")["id"], id);

  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  // Lease revoked: b takes the overlapping resource, a's renew is gone.
  assert.deepEqual(call("b", "lease", "acquire", "src/a"), {
    resources: ["src/a"],
  });
  assert.equal(run("a", ["lease", "renew", "data/**"], 4)["error"], "no lease");
  // Claim recovery-required: not claimable by anyone (no double claim).
  assert.equal(run("a", ["claim"], 1)["error"], "no claim");
  // Holder-initiated release clears recovery; the mail is claimable again.
  assert.equal(call("b", "release-claim", id)["released"], id);
  assert.equal(call("a", "claim")["id"], id);
});

test("restart kills trust grants until re-granted", async (t) => {
  const { call, issue, child } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:a");
  issue("b", "pi:b");
  call("a", "trust.add", "pi:b");
  assert.equal(call("op", "trust.project", "on", "lab")["trust"], true);
  const before = call("a", "trust.list");
  assert.equal(before["project"], true);
  assert.ok(
    Array.isArray(before["trust"]) && before["trust"].length === 1,
    JSON.stringify(before),
  );

  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  const after = call("a", "trust.list");
  assert.equal(after["project"], false);
  assert.deepEqual(after["trust"], []);
  // Re-grant in the new generation: b re-verifies live() and is trusted again.
  call("b", "whoami");
  const regained = call("a", "trust.add", "pi:b");
  assert.ok(
    Array.isArray(regained["trust"]) && regained["trust"].length === 1,
    JSON.stringify(regained),
  );
});

test("restart keeps a leader whose holder re-verifies alive", async (t) => {
  const { call, issue, run, child } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:a");
  issue("b", "pi:b");
  assert.equal(call("a", "leader", "claim")["epoch"], 1);
  call("a", "leader", "checkpoint", "state-1", "--epoch", "1");

  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  const status = call("a", "leader", "status");
  assert.equal(status["holder"], "pi:a");
  assert.equal(status["epoch"], 1);
  assert.equal(status["checkpoint"], "state-1");
  assert.equal(run("b", ["leader", "claim"], 5)["error"], "occupied");
});

test("restart drops a leader whose holder is dead", async (t) => {
  const { call, issue, run, child, dir } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("b", "pi:b");
  const host = spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"]);
  t.after(() => host.kill());
  if (host.pid === undefined) throw new Error("host has no pid");
  run("op", [
    "register",
    "pi:host",
    "--pid",
    String(host.pid),
    "--project",
    "lab",
    "--role",
    "dev",
    "--alias",
    "host",
    "--out",
    join(dir, "host"),
  ]);
  assert.equal(call("host", "leader", "claim")["epoch"], 1);

  host.kill();
  await ended(host);
  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  assert.equal(call("b", "leader", "status")["holder"], null);
  assert.equal(call("b", "leader", "claim")["epoch"], 2);
});
