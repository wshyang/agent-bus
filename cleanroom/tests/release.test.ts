import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { lab, ready, ended, val } from "./util.ts";
test("crossed Unix socket sends no business operation, disabled managed routes", async (t) => {
  const a = lab("managed"),
    b = lab("managed");
  const d = b.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  symlinkSync(b.root + "/bus.sock", a.root + "/bus.sock");
  assert.equal(a.run("op", ["status"], 1)["error"], "managed unavailable");
  b.issue("bob", "pi:b");
  // Claim is unfenced in managed since 2.3: empty queue reads "no claim".
  b.run("bob", ["claim"], 1);
  b.run("bob", ["send", "queue:any/dev", "wrong"], 2);
  b.run("op", ["daemon", "prune-targets"], 2);
});
test("kill managed after commit, recover same ACK and isolate incoming selection", async (t) => {
  const { issue, child, call, run, args } = lab("managed");
  const initial = child("op", "daemon", "start");
  t.after(() => initial.kill());
  await ready(initial);
  issue("a", "pi:x");
  issue("b", "agy:y");
  call("a", "send", "@b", "first");
  initial.kill();
  await ended(initial);
  const crash = spawn(process.execPath, args("op", "daemon", "start"), {
    env: { ...process.env, AIR_TEST_FAULT: "committed" },
  });
  t.after(() => crash.kill());
  await ready(crash);
  const op = ["inbox", "--auto-ack", "--op", "frozen"];
  assert.equal(run("b", op, 1)["error"], "outcome unknown");
  await ended(crash);
  const next = child("op", "daemon", "start");
  t.after(() => next.kill());
  await ready(next);
  call("a", "send", "@b", "after");
  assert.doesNotMatch(JSON.stringify(call("b", ...op)), /after/);
  assert.match(JSON.stringify(call("b", "inbox")), /after/);
});
test("terminal frames and synthetic independent verification without ACK coupling", () => {
  const { issue, call, run, dir, args } = lab();
  issue("a", "pi:x");
  for (const [alias, vendor] of [
    ["same", "north"],
    ["independent", "south"],
  ] as const)
    call(
      "op",
      "register",
      "claude:" + alias,
      "--pid",
      String(process.pid),
      "--project",
      "lab",
      "--role",
      "review",
      "--vendor",
      vendor,
      "--alias",
      alias,
      "--out",
      dir + "/" + alias,
    );
  call(
    "op",
    "register",
    "agy:lead",
    "--pid",
    String(process.pid),
    "--project",
    "lab",
    "--vendor",
    "north",
    "--alias",
    "lead",
    "--out",
    dir + "/lead",
  );
  const frame = spawnSync(
    process.execPath,
    args("a", "board", "--dump-frame", "48x7"),
    { encoding: "utf8" },
  );
  assert.equal(frame.status, 0);
  assert.deepEqual(frame.stdout.trimEnd().length > 0, true);
  assert.equal(frame.stdout.length, 49 * 7);
  run("a", ["board", "--dump-frame", "-5x0"], 2);
  const ref = val(call("lead", "context", "create", "original"));
  call("lead", "leader", "claim");
  call(
    "lead",
    "swarm",
    "init",
    "demo",
    "--epoch",
    "1",
    "--request",
    ref,
    "--verifier",
    "queue:any/review",
  );
  call("lead", "tasks", "add", "one", "--epoch", "1");
  call(
    "lead",
    "tasks",
    "update",
    "one",
    "--epoch",
    "1",
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  run("same", ["claim"], 1);
  const review = call("independent", "claim");
  assert.equal(review["artifact"], ref);
  call("independent", "ack", val(review));
  assert.match(JSON.stringify(call("lead", "tasks", "list")), /in_review/);
  run("same", ["tasks", "verify", "one", "approve", "r1"], 2);
  call("independent", "tasks", "verify", "one", "reject", "r1");
  assert.match(JSON.stringify(call("lead", "tasks", "list")), /working/);
});
test("refuse incompatible schema before database changes", () => {
  const { run, root } = lab(),
    path = root + "/store",
    db = readFileSync(path);
  db.writeUInt32BE(42, 60);
  writeFileSync(path, db);
  run("op", ["status"], 2);
  assert.deepEqual(readFileSync(path), db);
});
