import test from "node:test";
import assert from "node:assert/strict";
import { forms, reads, validate } from "../src/commands.ts";
import { registry } from "../src/registry.ts";

// Frozen literals copied from the pre-registry code (checkpoint 1, task 1.1):
// forms/reads from src/commands.ts, the managed fence from the service.ts
// regex, the adapter/view allowlists from service.ts scope checks, and the
// MCP tool list from the mcp.ts shapes keys. These must not change during
// the registry refactor; steps 1.5-1.6 move the live copies onto the
// registry, at which point the derived side is the only side.
const FROZEN_FORMS: Record<string, string> = {
  "register": "session pid project role vendor alias nested tokenHash model",
  "rotate": "session project tokenHash",
  "revoke": "session project",
  "grant.view": "project tokenHash package",
  "grant.adapter": "session project tokenHash package",
  "whoami": "",
  "heartbeat": "state",
  "deregister": "",
  "quota.pause": "",
  "quota.resume": "",
  "listen": "state",
  "peers": "",
  "status": "",
  "monitor": "",
  "delivery.monitor": "mode",
  "watch": "",
  "archive": "",
  "escalations": "",
  "extensions.status": "",
  describe: "",
  "send": "to body subject priority kind allow-offline artifact proof fork",
  "reply": "id body kind subject priority artifact fork",
  "post": "body subject kind priority artifact fork",
  "inbox": "auto-ack offset limit",
  "board": "offset limit dump-frame tui view",
  "thread": "id offset limit",
  "ack": "id",
  "claim": "",
  "release-claim": "id",
  "fanout": "body",
  "cancel": "id",
  "block.add": "sender",
  "block.remove": "sender",
  "block.list": "",
  "allowlist.set": "sender",
  "allowlist.add": "sender",
  "allowlist.remove": "sender",
  "allowlist.off": "",
  "allowlist.list": "",
  "trust.add": "sender",
  "trust.deny": "sender",
  "trust.revoke": "sender",
  "trust.project": "state project",
  "trust.list": "",
  "attest.mint": "target fingerprint proofHash",
  "stage-artifact": "body",
  "context.create": "body files name summary",
  "context.show": "id",
  "context.list": "limit project",
  "context.fork": "target",
  "leader.status": "",
  "leader.claim": "epoch",
  "leader.transfer": "to epoch",
  "leader.release": "epoch",
  "leader.checkpoint": "body epoch",
  "lease.acquire": "resource",
  "lease.renew": "resource",
  "lease.release": "resource force project",
  "lease.check": "resource",
  "lease.list": "",
  "swarm.init": "id epoch request verifier",
  "swarm.status": "",
  "swarm.close": "epoch",
  "tasks.add": "id title depends-on epoch",
  "tasks.list": "",
  "tasks.update": "id epoch depends-on state revision",
  "tasks.verify": "id verdict revision project",
  "usage.report": "spawn fresh cacheRead cacheWrite output cost",
  "usage.summary": "",
  "model.set": "session model project",
  "model.applied": "generation",
  "model.failed": "generation",
  "model.cleared": "generation",
  "recover": "id",
  "prune": "id",
  "projection": "peer evidence follow",
  "signal": "seq",
  "observe": "session project state",
  "content": "session project state source",
  "publish": "body",
  "demand": "",
  "wait": "timeout parent",
  "view.revoke": "project"
};
const FROZEN_READS = [
  "allowlist.list",
  "archive",
  "block.list",
  "board",
  "context.fork",
  "context.list",
  "context.show",
  "delivery.monitor",
  "demand",
  "describe",
  "escalations",
  "extensions.status",
  "inbox",
  "leader.status",
  "lease.check",
  "lease.list",
  "monitor",
  "peers",
  "projection",
  "publish",
  "recover",
  "signal",
  "status",
  "swarm.status",
  "tasks.list",
  "thread",
  "trust.list",
  "usage.summary",
  "wait",
  "watch",
  "whoami",
];
// Pre-2.3 managed fence (legacy regex set). Task 2.3 flips exactly
// FLIPPED_2_3 (builtin:work + builtin:leader) to managed:true; the
// model.* defs stay standalone-only (phase 2+).
const LEGACY_FENCED = [
  "cancel",
  "claim",
  "fanout",
  "leader.checkpoint",
  "leader.claim",
  "leader.release",
  "leader.status",
  "leader.transfer",
  "lease.acquire",
  "lease.check",
  "lease.list",
  "lease.release",
  "lease.renew",
  "model.applied",
  "model.cleared",
  "model.failed",
  "model.set",
  "release-claim",
  "swarm.close",
  "swarm.init",
  "swarm.status",
  "tasks.add",
  "tasks.list",
  "tasks.update",
  "tasks.verify",
];
const FLIPPED_2_3 = [
  "cancel",
  "claim",
  "fanout",
  "leader.checkpoint",
  "leader.claim",
  "leader.release",
  "leader.status",
  "leader.transfer",
  "lease.acquire",
  "lease.check",
  "lease.list",
  "lease.release",
  "lease.renew",
  "release-claim",
  "swarm.close",
  "swarm.init",
  "swarm.status",
  "tasks.add",
  "tasks.list",
  "tasks.update",
  "tasks.verify",
];
const FROZEN_ADAPTER = [
  "ack",
  "attest.mint",
  "delivery.monitor",
  "demand",
  "describe",
  "heartbeat",
  "inbox",
  "publish",
  "send",
  "signal",
  "status",
  "whoami",
];
const FROZEN_GROUPS = [
  "allowlist",
  "attest",
  "block",
  "context",
  "delivery",
  "extensions",
  "grant",
  "leader",
  "lease",
  "model",
  "quota",
  "swarm",
  "tasks",
  "trust",
  "usage",
  "view",
];
const sorted = (s: Iterable<string>) => [...s].sort();

test("frozen forms and reads equal legacy exports and registry derivation", () => {
  assert.deepEqual(forms, FROZEN_FORMS);
  assert.deepEqual(registry.forms(), FROZEN_FORMS);
  assert.deepEqual(sorted(reads), FROZEN_READS);
  assert.deepEqual(sorted(registry.reads()), FROZEN_READS);
});

test("derived managed fence after 2.3 equals legacy set minus flipped work/leader actions, incl. to=queue:", () => {
  const expected = LEGACY_FENCED.filter((a) => !FLIPPED_2_3.includes(a));
  assert.deepEqual(expected, [
    "model.applied",
    "model.cleared",
    "model.failed",
    "model.set",
  ]);
  assert.deepEqual(sorted(registry.fenced("managed")), expected);
  assert.deepEqual(sorted(registry.fenced("standalone")), ["delivery.monitor"]);
  for (const a of FLIPPED_2_3) {
    const d = registry.get(a);
    assert.ok(d?.owner === "builtin:work" || d?.owner === "builtin:leader", a);
    assert.equal(d?.modes.managed, true, a);
  }
  for (const a of expected) assert.equal(registry.get(a)?.modes.managed, false, a);
  assert.ok(registry.fenced("managed", { to: "queue:any/worker" }).has("send"));
  assert.ok(!registry.fenced("managed", { to: "@peer" }).has("send"));
  assert.ok(!registry.fenced("managed", {}).has("send"));
});

test("derived scope allowlists equal today's adapter and view lists", () => {
  assert.deepEqual(sorted(registry.allowed("adapter")), FROZEN_ADAPTER);
  assert.deepEqual(sorted(registry.allowed("view")), [
    "describe",
    "projection",
  ]);
  assert.equal(registry.get("inbox")?.scopes.adapter, "read-form");
  assert.equal(registry.get("projection")?.scopes.view, "full");
  assert.equal(
    registry.allowed("owner").size,
    Object.keys(FROZEN_FORMS).length,
  );
  assert.equal(
    registry.allowed("session").size,
    Object.keys(FROZEN_FORMS).length,
  );
});

test("derived MCP tool list equals the ticket 37 set minus sol HOLD removals (task 4.4)", () => {
  const tools = registry
    .all()
    .filter((d) => d.mcp)
    .map((d) => d.mcp?.tool ?? d.action)
    .sort();
  assert.deepEqual(tools, [
    "ack",
    "allowlist_list",
    "block_list",
    "board",
    "cancel",
    "claim",
    "context_fork",
    "context_list",
    "context_show",
    "inbox",
    "leader_checkpoint",
    "leader_claim",
    "leader_release",
    "leader_status",
    "leader_transfer",
    "lease_check",
    "lease_list",
    "listen",
    "peers",
    "post",
    "quota_pause",
    "quota_resume",
    "release-claim",
    "reply",
    "send",
    "stage-artifact",
    "status",
    "swarm_close",
    "swarm_init",
    "swarm_status",
    "tasks_add",
    "tasks_list",
    "tasks_update",
    "tasks_verify",
    "thread",
    "trust_list",
    "wait",
    "whoami",
  ]);
  for (const d of registry.all())
    if (d.mcp) assert.ok(d.mcp.description.length > 0);
});

test("registry zod schemas accept exactly what validate() accepts", () => {
  const agree = (action: string, args: Record<string, string>) => {
    const def = registry.get(action);
    assert.ok(def, action);
    let legacy = true;
    try {
      validate({ action, op: "op1", args });
    } catch {
      legacy = false;
    }
    assert.equal(
      def.args.safeParse(args).success,
      legacy,
      `${action} ${JSON.stringify(args)}`,
    );
  };
  for (const def of registry.all()) {
    agree(def.action, {});
    for (const f of def.positional) {
      agree(def.action, { [f]: def.flags?.includes(f) ? "true" : "x" });
      agree(def.action, { [f]: "" });
    }
    for (const f of def.flags ?? []) agree(def.action, { [f]: "x" });
    agree(def.action, { unknownZZ: "x" });
  }
  assert.throws(() => validate({ action: "nope", op: "op1", args: {} }));
  assert.equal(registry.get("nope"), undefined);
});

test("validate() enforces schema length bounds (task 1.2)", () => {
  const run = (args: Record<string, string>) =>
    validate({ action: "context.create", op: "op1", args });
  assert.throws(
    () => run({ name: "n".repeat(129) }),
    /unsupported or missing option name/,
  );
  assert.throws(
    () => run({ summary: "s".repeat(2049) }),
    /unsupported or missing option summary/,
  );
  assert.throws(
    () => run({ summary: "" }),
    /unsupported or missing option summary/,
  );
  run({ name: "n".repeat(128), summary: "s".repeat(2048) });
  run({});
});

test("derived CLI group list equals today's parse groups (minus front-door daemon)", () => {
  const groups = new Set(
    registry
      .all()
      .map((d) => d.action)
      .filter((a) => a.includes("."))
      .map((a) => a.split(".")[0] ?? ""),
  );
  assert.deepEqual(sorted(groups), FROZEN_GROUPS);
});
