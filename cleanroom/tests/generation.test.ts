import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { lab, ready, ended, cli, parse } from "./util.ts";

// Task 2.1 (ticket 11): daemon generation on start. Restarting the
// managed daemon revokes leases, marks interrupted claims
// recovery-required (no double claim, no implicit adoption), and keeps
// the leader only when its holder re-verifies alive.
// Task 3.4: generation mismatch also kills trust grants (peer and
// project-wide); both are re-grantable in the new generation.

test("restart revokes leases and marks claims recovery-required", async (t) => {
  const { call, issue, run, child, root } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:a");
  issue("b", "pi:b");
  call("a", "lease", "acquire", "src/**");
  call("a", "lease", "acquire", "data/**");
  assert.equal(run("b", ["lease", "acquire", "src/a"], 4)["error"], "lease conflict");

  d.kill();
  await ended(d);
  // Tier2 nested-mail fence: managed fanout/send can no longer
  // create a queue: mail, so the claimed queue mail this scenario
  // needs is seeded directly into project state (daemon down):
  // one queue:any/dev mail claimed by b, daemon generation reset
  // so the next daemon runs the restart transition over it.
  const id = "seedmail1";
  const db = new DatabaseSync(join(root, "store"));
  try {
    const full = z
      .record(z.string(), z.unknown())
      .parse(
        JSON.parse(
          String(
            db.prepare("SELECT body FROM project WHERE name='lab'").get()?.["body"],
          ),
        ),
      );
    const row = z
      .object({
        peers: z.array(z.object({ id: z.string(), inc: z.string() })),
        messages: z.array(z.record(z.string(), z.unknown())),
      })
      .parse(full);
    const aPeer = row.peers.find((p) => p.id === "pi:a"),
      bPeer = row.peers.find((p) => p.id === "pi:b");
    assert.ok(aPeer && bPeer);
    const at = Date.now();
    row.messages.push({
      id,
      from: aPeer.id,
      at,
      to: "queue:any/dev",
      subject: "task.assign",
      body: "job one",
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
      claim: bPeer.inc,
      until: at + 900000,
      cancelled: false,
      recovery: false,
      artifact: "",
      batch: "",
    });
    full["messages"] = row.messages;
    full["daemonGen"] = "";
    db.prepare("UPDATE project SET body=? WHERE name='lab'").run(
      JSON.stringify(full),
    );
  } finally {
    db.close();
  }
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

// Task 3.4 (fc26): the generation transition is all-projects. A
// project untouched since the restart must not keep dead-generation
// trust (or leases) at rest after any sibling project's first
// post-restart request sweeps it.
test("restart sweep clears untouched sibling project trust at rest", async (t) => {
  const { call, issue, child, root } = lab("managed");
  let d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:a");
  issue("c", "pi:c", "dev", "other");
  issue("d", "pi:d", "dev", "other");
  call("c", "trust.add", "pi:d");
  call("op", "trust.project", "on", "other");
  call("c", "lease", "acquire", "src/**");
  assert.equal(call("c", "trust.list")["project"], true);

  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  // Touch only lab; no request names the other project.
  call("a", "trust.list");

  const db = new DatabaseSync(join(root, "store"), { readOnly: true });
  const rows = db.prepare("SELECT name, body FROM project ORDER BY name").all();
  db.close();
  const byName = new Map(
    rows.map((r) => [String(r["name"]), JSON.parse(String(r["body"]))]),
  );
  const other = byName.get("other");
  assert.ok(other, "other project row present");
  assert.equal(other["trust"], false);
  assert.equal(other["daemonGen"], byName.get("lab")["daemonGen"]);
  assert.ok(other["daemonGen"].length > 0, "swept project stamped new gen");
  assert.deepEqual(other["leases"], []);
  const cTrust = other["peers"].find((p: { alias: string }) => p.alias === "c")["trust"];
  assert.deepEqual(cTrust, []);
});

// Task 3.4 (fc26, standalone analogue): no daemon generation exists in
// standalone mode, so trust grants naming a stopped (dead) incarnation
// are pruned at dispatch; a heartbeat revive does not resurrect them
// (re-grant required), while live-peer grants persist across calls.
test("standalone prunes trust grants to stopped peers until re-granted", async () => {
  const { call, issue } = lab("standalone");
  issue("a", "pi:a");
  issue("b", "pi:b");
  call("a", "trust.add", "pi:b");
  const before = call("a", "trust.list")["trust"];
  assert.ok(Array.isArray(before) && before.length === 1, JSON.stringify(before));

  call("b", "deregister");
  assert.deepEqual(call("a", "trust.list")["trust"], []);

  // Revive does not resurrect the pruned grant.
  call("b", "heartbeat");
  assert.deepEqual(call("a", "trust.list")["trust"], []);
  // Re-grant works once b is live again.
  const regained = call("a", "trust.add", "pi:b")["trust"];
  assert.ok(Array.isArray(regained) && regained.length === 1, JSON.stringify(regained));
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
  // F1/HIGH2: the claim must arrive from the registered host pid
  // or its descendant, so the host claims via its own CLI child
  // once registration lands (trigger file), then stays killable.
  const script = join(dir, "host.mjs"),
    trigger = join(dir, "host.go"),
    result = join(dir, "host.result");
  writeFileSync(
    script,
    [
      "import { spawnSync } from 'node:child_process';",
      "import { existsSync, writeFileSync } from 'node:fs';",
      "const [cli, root, profile, go, out] = process.argv.slice(2);",
      "const iv = setInterval(() => {",
      "  if (!existsSync(go)) return;",
      "  clearInterval(iv);",
      "  const r = spawnSync(process.execPath, [cli, '--root', root, '--profile', profile, 'leader', 'claim'], { encoding: 'utf8', timeout: 8000 });",
      "  writeFileSync(out, JSON.stringify({ status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }));",
      "  setTimeout(() => process.exit(0), 8000);",
      "}, 25);",
      "",
    ].join("\n"),
  );
  const root = join(dir, "r");
  const host = spawn(process.execPath, [
    script,
    cli,
    root,
    join(dir, "host"),
    trigger,
    result,
  ]);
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
  writeFileSync(trigger, "");
  let claimRaw = "";
  for (let i = 0; i < 100 && !claimRaw; i++) {
    if (existsSync(result)) claimRaw = readFileSync(result, "utf8");
    else await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(claimRaw, "host claim result file");
  const claim = parse(claimRaw);
  assert.equal(claim["status"], 0, String(claim["stderr"]));
  assert.equal(parse(String(claim["stdout"]))["epoch"], 1);

  host.kill();
  await ended(host);
  d.kill();
  await ended(d);
  d = child("op", "daemon", "start");
  await ready(d);

  assert.equal(call("b", "leader", "status")["holder"], null);
  assert.equal(call("b", "leader", "claim")["epoch"], 2);
});
