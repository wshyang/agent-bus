import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { z } from "zod";
import { lab, ready, val } from "./util.ts";
import { open } from "../src/storage.ts";
import { decode } from "../src/domain.ts";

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

  // 4.4a force-release (CLI-only, audited): leader may release
  // another holder's exact-resource lease row; a non-leader peer
  // may not, and the operator (owner profile, no peer row) may.
  call("b", "lease", "acquire", "docs/**");
  const forced = call("a", "lease", "release", "docs/**", "--force");
  assert.equal(forced["forced"], true);
  assert.match(JSON.stringify(forced["released"]), /"resource":"docs\/\*\*"/);
  assert.doesNotMatch(JSON.stringify(call("a", "lease", "list")), /docs/);
  run("b", ["lease", "release", "src/**", "--force"], 4);
  assert.match(JSON.stringify(call("a", "lease", "list")), /src\/\*\*/);
  call("b", "lease", "acquire", "docs/**");
  assert.equal(
    call("op", "lease", "release", "docs/**", "--force", "--project", "lab")[
      "forced"
    ],
    true,
  );
  assert.doesNotMatch(JSON.stringify(call("a", "lease", "list")), /docs/);

  // Swarm and tasks: init, add with dependency, cycle refused, list.
  assert.equal(call("a", "swarm", "init", "demo", "--epoch", "1")["run"], "demo");
  call("a", "tasks", "add", "x", "--epoch", "1");
  call("a", "tasks", "add", "y", "--epoch", "1", "--depends-on", "x");
  run("a", ["tasks", "update", "x", "--epoch", "1", "--depends-on", "y"], 2);
  const listed = JSON.stringify(call("a", "tasks", "list"));
  assert.match(listed, /"x"/);
  assert.match(listed, /"y"/);
  assert.equal(call("a", "swarm", "status")["run"], "demo");

  // Fanout -> claim -> release-claim -> cancel. Tier2 nested-mail
  // fence: in managed mode a queue: slice refuses the whole batch
  // atomically (zero delivered), so the claim leg only runs in
  // standalone; managed fans out to the peer directly.
  if (mode === "managed") {
    const refused = run(
      "a",
      [
        "fanout",
        JSON.stringify([
          { to: "@b", body: "job one" },
          { to: "queue:any/dev", body: "job two" },
        ]),
      ],
      2,
    );
    assert.equal(refused["error"], "managed workflow disabled");
    assert.deepEqual(call("b", "inbox"), { messages: [] });
  }
  const fan = call(
    "a",
    "fanout",
    JSON.stringify(
      mode === "managed"
        ? [
            { to: "@b", body: "job one" },
            { to: "@b", body: "job two" },
          ]
        : [
            { to: "queue:any/dev", body: "job one" },
            { to: "@b", body: "job two" },
          ],
    ),
  );
  const ids = fan["ids"];
  assert.ok(Array.isArray(ids) && ids.length === 2, JSON.stringify(fan));
  const first = String(ids[0] ?? ""),
    second = String(ids[1] ?? "");
  if (mode === "standalone") {
    const claimed = call("b", "claim");
    assert.equal(claimed["id"], first);
    assert.match(JSON.stringify(claimed["data"]), /job one/);
    assert.equal(call("b", "release-claim", first)["released"], first);
  }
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

// Tier2 nested-mail fence: tasks_update to in_review sends the
// review mail to the swarm verifier resolved from state, not from
// outer args — the pipeline fence (args.to only) cannot see it.
// In managed mode the queue fence refuses queue: recipients at
// the kernel send, so a queue: verifier is unusable there —
// swarm init rejects it at open (code 2) instead of letting the
// in_review transition fail late.
async function verifierScenario(
  mode: "standalone" | "managed",
  verifier: string,
  t: { after: (fn: () => void) => void },
  initCode = 0,
) {
  const { call, run, child, dir, root, init } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  // Distinct vendors so the reviewer is independent() of the
  // worker (claim filter) in the standalone queue-verifier case.
  const register = (alias: string, id: string, vendor: string, role: string) =>
    call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      "lab",
      "--role",
      role,
      "--vendor",
      vendor,
      "--alias",
      alias,
      "--out",
      join(dir, alias),
    );
  register("a", "pi:q", "north", "dev");
  register("b", "claude:r", "south", "review");
  assert.equal(call("a", "leader", "claim")["epoch"], 1);
  const initRes = run(
    "a",
    [
      "swarm",
      "init",
      "demo",
      "--epoch",
      "1",
      ...(verifier ? ["--verifier", verifier] : []),
    ],
    initCode,
  );
  if (initCode)
    return {
      call,
      run,
      task: () => undefined,
      initRes,
      root,
      rootId: val(init, "root"),
    };
  call("a", "tasks", "add", "x", "--epoch", "1");
  const task = () =>
    z
      .object({
        tasks: z.array(
          z.object({
            id: z.string(),
            state: z.string(),
            review: z.string(),
            revision: z.string(),
          }),
        ),
      })
      .parse(call("a", "tasks", "list"))
      .tasks.find((x) => x.id === "x");
  return {
    call,
    run,
    task,
    initRes,
    root,
    rootId: val(init, "root"),
  };
}

test("managed swarm init refuses queue verifier at open (CLI)", async (t) => {
  const { run, initRes } = await verifierScenario(
    "managed",
    "queue:any/review",
    t,
    2,
  );
  assert.equal(initRes["error"], "queue verifier unusable in managed mode");
  // No run was opened: tasks cannot be added, nothing to claim.
  assert.equal(run("a", ["tasks", "add", "x", "--epoch", "1"], 2)["error"], "no run");
  assert.equal(run("b", ["claim"], 1)["error"], "no claim");
});

test("standalone tasks_update queue verifier still works", async (t) => {
  const { call, task } = await verifierScenario(
    "standalone",
    "queue:any/review",
    t,
  );
  call(
    "a",
    "tasks",
    "update",
    "x",
    "--epoch",
    "1",
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  assert.equal(task()?.["state"], "in_review");
  assert.ok(task()?.["review"], "review mail id recorded");
  const claimed = call("b", "claim");
  assert.equal(claimed["id"], task()?.["review"]);
});

test("managed tasks_update without queue verifier still works", async (t) => {
  const { call, run, task } = await verifierScenario("managed", "", t);
  call(
    "a",
    "tasks",
    "update",
    "x",
    "--epoch",
    "1",
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  assert.equal(task()?.["state"], "in_review");
  assert.equal(task()?.["revision"], "r1");
  assert.equal(run("b", ["claim"], 1)["error"], "no claim");
});

// Tier2 slice B bundle LOW: tasks.verify must refuse a
// recovery-required review mail, matching claim (filter) and ack
// (claimant path) — verify consumes the claim like ack, so a
// stale-generation claimant cannot complete review bypassing the
// recovery gate (holder releases via release-claim instead).
test("tasks.verify refuses recovery review mail, standalone", async (t) => {
  const { call, run, task, root, rootId } = await verifierScenario(
    "standalone",
    "queue:any/review",
    t,
  );
  call(
    "a",
    "tasks",
    "update",
    "x",
    "--epoch",
    "1",
    "--state",
    "in_review",
    "--revision",
    "r1",
  );
  const reviewId = task()?.["review"];
  assert.ok(reviewId, "review mail id recorded");
  assert.equal(call("b", "claim")["id"], reviewId);
  const setRecovery = (value: boolean) => {
    const store = open(root, rootId, false);
    try {
      const row = store.db
        .prepare("SELECT body FROM project WHERE name=?")
        .get("lab");
      const s = decode(z.string().parse(row?.["body"]));
      const m = s.messages.find((x) => x.id === reviewId);
      assert.ok(m, "review mail in state");
      m.recovery = value;
      store.db
        .prepare("UPDATE project SET body=? WHERE name=?")
        .run(JSON.stringify(s), "lab");
    } finally {
      store.close();
    }
  };
  setRecovery(true);
  const refused = run("b", ["tasks", "verify", "x", "approve", "r1"], 2);
  assert.equal(refused["error"], "denied");
  assert.equal(task()?.["state"], "in_review");
  // Control: clearing recovery lets the same verify succeed, so
  // the refusal above is the recovery gate specifically.
  setRecovery(false);
  call("b", "tasks", "verify", "x", "approve", "r1");
  assert.equal(task()?.["state"], "done");
});
