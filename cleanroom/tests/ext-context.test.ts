import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { owner } from "../src/common.ts";
import {
  empty,
  peer as peerSchema,
  type Context,
  type Mail,
  type Peer,
} from "../src/domain.ts";
import { OWN_STATE_CAP_BYTES, buildContext } from "../src/ext/context.ts";
import { context as builtinContext } from "../src/builtin/context.ts";
import { lab, ready } from "./util.ts";

// Task 5.6 handler context: frozen redacted snapshot, MailOps,
// OwnState cap, CoreOps section ownership and atomic rollback.
// Unit tests drive buildContext directly; the dual-mode
// fixture drives a staged external through both front doors.

const START = owner(String(process.pid));
const at = 1000;

function mkPeer(over: Partial<Peer> = {}): Peer {
  return peerSchema.parse({
    id: "pi:x",
    alias: "a",
    source: "test",
    grant: "grant-v",
    observation: "obs-v",
    adapter: "pi",
    inc: "inc-a",
    pid: String(process.pid),
    start: START,
    role: "dev",
    vendor: "pi",
    seen: at,
    stopped: 0,
    paused: false,
    busy: false,
    listen: true,
    nested: false,
    block: [],
    allow: null,
    trust: [],
    deny: [],
    model: "",
    desired: "",
    generation: 1,
    ...over,
  });
}

function mkMail(over: Partial<Mail> = {}): Mail {
  return {
    id: "m1",
    from: "claude:y",
    at: 900,
    to: "pi:x",
    subject: "s",
    body: "for-a",
    kind: "notice",
    priority: "normal",
    thread: "m1",
    parent: null,
    recipients: ["pi:x"],
    ack: [],
    delivered: [],
    muted: [],
    granted: [],
    attested: false,
    claim: "",
    until: 0,
    cancelled: false,
    recovery: false,
    artifact: "",
    batch: "",
    ...over,
  };
}

function fakeCtx() {
  const me = mkPeer({
    pid: "sentinel-pid",
    start: "e".repeat(64),
    grant: "sentinel-grant",
    observation: "sentinel-obs",
    adapter: "sentinel-adapter",
    inc: "sentinel-inc",
  });
  const other = mkPeer({ id: "claude:y", alias: "b", inc: "inc-b" });
  const s = empty();
  s.peers = [me, other];
  s.messages = [
    mkMail(),
    mkMail({ id: "m2", thread: "m2", to: "board:lab", body: "board-post", recipients: [] }),
    mkMail({ id: "m3", thread: "m3", to: "opencode:z", body: "hidden", recipients: ["opencode:z"] }),
  ];
  s.ext = { "acme.ext": { mine: 1 }, "other.ext": { secret: 2 } };
  const hints: string[] = [];
  const c: Context = {
    s,
    who: {
      project: "lab",
      principal: "pi:x",
      kind: "session",
      session: "sentinel-inc",
      inc: "sentinel-inc",
      package: "pkg",
      generation: "1",
    },
    caller: {
      principal: "pi:x",
      kind: "session",
      project: "lab",
      session: "sentinel-inc",
      verified: true,
    },
    me,
    at,
    clock: { now: at, mono: at },
    cmd: { action: "acme.ext.ping", op: "op1", args: {} },
    hint: (t, r) => {
      hints.push(`${t}:${r}`);
    },
    pledge: () => {},
    consume: () => {},
  };
  return { c, me, other, hints };
}

const EXTERNAL_CAPS = ["state.own", "mail.send", "mail.read", "peers.read"];

function rec(v: unknown): Record<string, unknown> {
  assert.ok(typeof v === "object" && v !== null);
  const out: Record<string, unknown> = {};
  Object.assign(out, v);
  return out;
}

test("external snapshot is frozen and redacted", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: true,
  });
  const view = built.context.view;
  assert.ok(Object.isFrozen(view), "view frozen");
  const peers = view["peers"];
  assert.ok(Array.isArray(peers));
  assert.ok(Object.isFrozen(peers), "peers frozen");
  assert.ok(Object.isFrozen(peers[0]), "peer summary frozen");
  const summary = peers[0];
  assert.ok(typeof summary === "object" && summary !== null);
  assert.deepEqual(Object.keys(summary).sort(), [
    "alias",
    "id",
    "listen",
    "live",
    "role",
    "vendor",
  ]);
  const json = JSON.stringify(view);
  for (const leaked of [
    "sentinel-pid",
    "e".repeat(64),
    "sentinel-grant",
    "sentinel-obs",
    "sentinel-adapter",
    "sentinel-inc",
  ])
    assert.ok(!json.includes(leaked), `snapshot leaks ${leaked}`);
  assert.ok(!json.includes("secret"), "other extension slice withheld");
  assert.ok(json.includes('"mine":1'), "own slice present");
  assert.equal(rec(view["caller"])["alias"], "a");
  const mail = view["mail"];
  assert.ok(Array.isArray(mail));
  assert.deepEqual(
    mail.map((m) => (typeof m === "object" && m !== null ? m["id"] : "?")),
    ["m1", "m2"],
  );
});

test("builtin snapshot is the full frozen project snapshot", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "builtin:usage",
    mode: "managed",
    capabilities: ["core.write"],
    write: true,
  });
  const view = built.context.view;
  assert.ok(Object.isFrozen(view));
  const peers = view["peers"];
  assert.ok(Array.isArray(peers));
  const first = peers[0];
  assert.ok(typeof first === "object" && first !== null);
  assert.equal(first["pid"], "sentinel-pid", "full peer row for builtins");
  assert.ok("tasks" in view && "usage" in view && "messages" in view);
  const json = JSON.stringify(view);
  assert.ok(!json.includes("secret"), "other slices still withheld");
  assert.ok(!json.includes('"mine"'), "foreign slice not present");
});

test("own state round-trips frozen and enforces the byte cap", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: true,
  });
  const own = built.context.own;
  assert.ok(own);
  assert.deepEqual(own.get(), { mine: 1 });
  assert.ok(Object.isFrozen(own.get()), "get returns a frozen clone");
  own.set({ v: "x".repeat(OWN_STATE_CAP_BYTES - 8) });
  const sliceV = rec(c.s.ext["acme.ext"])["v"];
  assert.ok(typeof sliceV === "string");
  assert.equal(sliceV.length, OWN_STATE_CAP_BYTES - 8);
  assert.throws(
    () => own.set({ v: "x".repeat(OWN_STATE_CAP_BYTES - 7) }),
    /cap exceeded/,
  );
  assert.ok(built.failed !== null && built.failed.includes("cap exceeded"));
});

test("mail ops are caller-scoped and capability-gated", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: true,
  });
  const mail = built.context.mail;
  assert.ok(mail);
  assert.deepEqual(
    mail.find({}).map((m) => m.id),
    ["m1", "m2"],
  );
  const sent = mail.send({ to: "@b", body: "hello-b", kind: "notice" });
  assert.equal(typeof sent.id, "string");
  const replied = mail.reply("m1", { body: "back" });
  assert.equal(typeof replied.id, "string");
  mail.ack("m1");
  assert.deepEqual(c.s.messages[0]?.ack, ["pi:x"]);
  assert.equal(built.failed, null);
});

test("undeclared capabilities omit ops and reject calls", () => {
  const { c } = fakeCtx();
  const none = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: [],
    write: true,
  });
  assert.equal(none.context.mail, undefined);
  assert.equal(none.context.own, undefined);
  assert.equal(none.context.core, undefined);
  const coreOnly = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: ["core.write"],
    write: true,
  });
  assert.equal(coreOnly.context.core, undefined, "externals never get core");
  const readOnly = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: ["mail.read"],
    write: false,
  });
  const mail = readOnly.context.mail;
  assert.ok(mail);
  assert.throws(() => mail.send({ to: "@b", body: "x" }), /mail\.send/);
  assert.ok(readOnly.failed !== null);
});

test("read context rejects mutating mail/own ops but allows find (HIGH3)", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: false,
  });
  const mail = built.context.mail;
  const own = built.context.own;
  assert.ok(mail);
  assert.ok(own);
  assert.throws(() => mail.send({ to: "@b", body: "x" }), /read context/);
  assert.throws(() => mail.reply("m1", { body: "x" }), /read context/);
  assert.throws(() => mail.ack("m1"), /read context/);
  assert.throws(() => own.set({ v: 1 }), /read context/);
  assert.ok(Array.isArray(mail.find({})));
  assert.ok(built.failed !== null);
});

test("threaded read access wins over opts.write and gates CoreOps mutators (HIGH B)", () => {
  const { c, hints } = fakeCtx();
  let consumed = 0;
  c.consume = () => {
    consumed++;
  };
  c.access = Object.freeze({ canWrite: false });
  // opts.write deliberately disagrees: the threaded classification
  // is authoritative, so a stateful/recomputed write cannot reopen
  // a read context (incl. SQL-backed hint/consume via CoreOps).
  const built = buildContext(c, {
    owner: "builtin:leader",
    mode: "managed",
    capabilities: ["core.write"],
    write: true,
  });
  assert.equal(built.context.access.canWrite, false);
  assert.ok(Object.isFrozen(built.context.access));
  const core = built.context.core;
  assert.ok(core);
  assert.equal(core.section("lead").get(), "", "reads stay available");
  assert.throws(() => core.section("lead").set("inc-b"), /read context/);
  assert.throws(() => core.peers.setFlags("inc-b", { paused: true }), /read context/);
  assert.throws(() => core.peers.setLists("inc-b", { block: [] }), /read context/);
  assert.throws(() => core.peers.setModel("inc-b", "m"), /read context/);
  assert.throws(() => core.claims.claim("m1", 5000), /read context/);
  assert.throws(() => core.claims.release("m1"), /read context/);
  assert.throws(() => core.claims.cancel("m1"), /read context/);
  assert.throws(() => core.claims.setCancelled("m1"), /read context/);
  assert.throws(() => core.claims.consume("pi:x", "m1"), /read context/);
  assert.throws(() => core.hint("claude:y", "m1"), /read context/);
  assert.deepEqual(hints, [], "no SQL hint reached the kernel");
  assert.equal(consumed, 0, "no SQL consume reached the kernel");
  assert.ok(built.failed !== null);

  // And the converse: threaded write wins over a stale read fallback.
  const w = fakeCtx();
  w.c.access = Object.freeze({ canWrite: true });
  const wbuilt = buildContext(w.c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: false,
  });
  assert.equal(wbuilt.context.access.canWrite, true);
  wbuilt.context.mail?.send({ to: "@b", body: "threaded-write", kind: "notice" });
  assert.equal(wbuilt.failed, null);
});

test("core ops enforce section ownership", () => {
  const { c, me, hints } = fakeCtx();
  const built = buildContext(c, {
    owner: "builtin:leader",
    mode: "managed",
    capabilities: ["core.write"],
    write: true,
  });
  const core = built.context.core;
  assert.ok(core);
  assert.throws(() => core.section("tasks").get(), /owned by builtin:work/);
  core.section("lead").set("inc-b");
  assert.equal(c.s.lead, "inc-b");
  assert.equal(core.section("lead").get(), "inc-b");
  core.peers.setFlags(me.inc, { paused: true });
  assert.equal(me.paused, true);
  core.peers.setLists(me.inc, { block: ["claude:y"] });
  assert.deepEqual(me.block, ["claude:y"]);
  core.claims.claim("m1", 5000);
  assert.equal(c.s.messages[0]?.claim, me.inc);
  assert.equal(c.s.messages[0]?.until, 5000);
  core.claims.release("m1");
  assert.equal(c.s.messages[0]?.claim, "");
  core.claims.claim("m1", 5000);
  core.claims.cancel("m1");
  assert.equal(c.s.messages[0]?.cancelled, true);
  core.hint("claude:y", "m1");
  assert.deepEqual(hints, ["claude:y:m1"]);
});

test("caller is frozen: verified/session cannot be forged (task 3.3)", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: true,
  });
  const caller = built.context.caller;
  assert.equal(Object.isFrozen(caller), true);
  assert.equal(Object.isFrozen(built.context), true);
  assert.equal(caller.verified, true);
  assert.throws(() => Object.assign(caller, { verified: false }));
  assert.throws(() => Object.assign(caller, { session: "inc-b" }));
  assert.equal(caller.verified, true);
  assert.equal(caller.session, "sentinel-inc");
  assert.equal(c.caller.verified, true);
});

test("an extension cannot mint proofs (task 3.3)", () => {
  const { c } = fakeCtx();
  const before = c.s.messages.length;
  const built = buildContext(c, {
    owner: "acme.ext",
    mode: "standalone",
    capabilities: EXTERNAL_CAPS,
    write: true,
  });
  assert.throws(
    () =>
      built.context.mail?.send({ to: "@b", body: "forged", proof: "mint-me" }),
    /invalid proof/,
  );
  assert.equal(c.s.messages.length, before);
  assert.ok(built.failed);
});

// --- Dual-mode fixture over a staged external ---------------------

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NL = String.fromCharCode(10);

const FIXTURE = [
  "export default (api) => {",
  "  const reg = (action, access, handler) =>",
  "    api.registerCommand({",
  "      action,",
  "      args: api.z.strictObject({ value: api.z.string().optional() }),",
  '      positional: ["value"],',
  "      access,",
  "      modes: { standalone: true, managed: true },",
  '      scopes: { owner: "full", session: "full" },',
  "      handler,",
  "    });",
  '  reg("ctx.read", "read", (ctx) => {',
  "    const own = ctx.own.get();",
  "    return { own: own === undefined ? null : own, view: ctx.view, frozen: Object.isFrozen(ctx.view) };",
  "  });",
  '  reg("ctx.store", "write", (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  '    const sent = ctx.mail.send({ to: "@b", body: "stored:" + args.value, kind: "notice" });',
  "    return { stored: args.value, sent: sent.id };",
  "  });",
  '  reg("ctx.storefail", "write", (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  '    ctx.mail.send({ to: "@ghost", body: "x" });',
  "    return { stored: args.value };",
  "  });",
  '  reg("ctx.storecatch", "write", (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  '    try { ctx.mail.send({ to: "@ghost", body: "x" }); } catch { return { caught: true }; }',
  "    return { caught: false };",
  "  });",
  '  reg("ctx.probe", "read", (ctx) => {',
  "    let threw = false;",
  "    try { ctx.view.peers.push({}); } catch { threw = true; }",
  "    return { threw, frozen: Object.isFrozen(ctx.view) && Object.isFrozen(ctx.view.peers) };",
  "  });",
  '  reg("ctx.argaccess", (a) => (a["value"] === "mutate" ? "write" : "read"), (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  "    return { value: args.value };",
  "  });",
  "  let scalls = 0;",
  '  reg("ctx.stateful", (a) => (a["value"] === undefined ? "read" : ++scalls === 1 ? "read" : "write"), (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  '    ctx.mail.send({ to: "@b", body: "stateful-escalation", kind: "notice" });',
  "    return { value: args.value, canWrite: ctx.access?.canWrite };",
  "  });",
  '  reg("ctx.defaultwrite", undefined, (ctx, args) => {',
  "    ctx.own.set({ value: args.value });",
  "    return { value: args.value };",
  "  });",
  '  reg("ctx.forgecaller", "read", (ctx) => {',
  "    const before = { verified: ctx.caller.verified, session: ctx.caller.session };",
  "    let threw = false;",
  '    try { ctx.caller.verified = !before.verified; ctx.caller.session = "forged"; } catch { threw = true; }',
  "    return { threw, frozen: Object.isFrozen(ctx.caller) && Object.isFrozen(ctx), unchanged: ctx.caller.verified === before.verified && ctx.caller.session === before.session };",
  "  });",
  '  reg("ctx.forgeproof", "write", (ctx) => {',
  "    try { ctx.mail.send({ to: '@b', body: 'forged', proof: 'mint-me' }); } catch { return { refused: true }; }",
  "    return { refused: false };",
  "  });",
  "};",
  "",
].join(NL);

const home = realpathSync(mkdtempSync(join(tmpdir(), "ext-ctx-")));
chmodSync(home, 0o700);
{
  const manifest = {
    name: "ctx",
    version: "0.1.0",
    apiVersion: 1,
    kind: "external",
    host: "inproc",
    entry: "main.ts",
    capabilities: ["state.own", "mail.send", "mail.read"],
    files: { "main.ts": sha(FIXTURE) },
  };
  const raw = JSON.stringify(manifest),
    pin = sha(raw),
    dir = join(home, "extensions", "ctx", pin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), raw, { mode: 0o400 });
  writeFileSync(join(dir, "main.ts"), FIXTURE, { mode: 0o400 });
  chmodSync(dir, 0o500);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ extensions: [`ctx@${pin}`] }),
    { mode: 0o600 },
  );
}
process.env["AGENT_BUS_TS_HOME"] = home;

async function exercise(t: TestContext, mode: string) {
  const { child, call, run, issue } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("b", "listen", "on");

  // Managed externals arrive via describe (task 5.5): the same
  // assertions run in both modes; the daemon worker has loaded the
  // extension and validates the mapped command.

  const stored = call("a", "ctx", "store", "hello");
  assert.equal(stored["stored"], "hello");
  assert.equal(typeof stored["sent"], "string");

  const read1 = call("a", "ctx", "read");
  assert.deepEqual(read1["own"], { value: "hello" });
  assert.equal(read1["frozen"], true);
  const view1 = JSON.stringify(read1["view"]);
  assert.ok(!view1.includes('"pid"'), "snapshot carries no pid");
  assert.ok(!view1.includes('"grant"'), "snapshot carries no grant");
  assert.ok(view1.includes('"alias":"a"'), "caller summary present");
  assert.ok(view1.includes("stored:hello"), "own sent mail visible");

  const probe = call("a", "ctx", "probe");
  assert.equal(probe["threw"], true);
  assert.equal(probe["frozen"], true);

  // Task 3.3: caller frozen at runtime; forged proofs refused.
  const forge = call("a", "ctx", "forgecaller");
  assert.equal(forge["threw"], true);
  assert.equal(forge["frozen"], true);
  assert.equal(forge["unchanged"], true);
  const proofRun = run("a", ["ctx", "forgeproof"], 2);
  assert.match(JSON.stringify(proofRun), /rolled back/);
  assert.ok(!JSON.stringify(call("b", "inbox")).includes("forged"));

  const inbox = call("b", "inbox");
  assert.match(JSON.stringify(inbox), /stored:hello/);

  // Atomic rollback: a failing op discards the earlier own.set.
  const failRun = run("a", ["ctx", "storefail", "boom"], 2);
  assert.match(JSON.stringify(failRun), /unknown or ambiguous peer/);
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "hello" });

  // A caught rejection still rolls back whole (design D3).
  const catchRun = run("a", ["ctx", "storecatch", "boom2"], 2);
  assert.match(JSON.stringify(catchRun), /rolled back/);
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "hello" });

  // Slice cap: oversized own-state is refused, nothing stored. The
  // 65536-byte arg itself exceeds the managed wire frame, so this
  // assertion is standalone-only (unit cap coverage above stands).
  if (mode !== "managed") {
    const huge = "x".repeat(OWN_STATE_CAP_BYTES);
    const capRun = run("a", ["ctx", "store", huge], 2);
    assert.match(JSON.stringify(capRun), /cap exceeded/);
    assert.deepEqual(call("a", "ctx", "read")["own"], { value: "hello" });
  }

  // HIGH3: classification follows actual args, once. argaccess is
  // read unless value=mutate: the read form rejects own.set outside
  // a write txn and stores nothing; the mutate form persists.
  // Omitted access defaults to write, so defaultwrite persists too.
  const argRun = run("a", ["ctx", "argaccess", "peek"], 2);
  assert.match(JSON.stringify(argRun), /read context/);
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "hello" });
  call("a", "ctx", "argaccess", "mutate");
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "mutate" });
  call("a", "ctx", "defaultwrite", "dw");
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "dw" });

  // HIGH B single-access: ctx.stateful's access callback returns
  // "read" on its first actual-args call (the service classify) and
  // "write" on any recomputation. The threaded read classification
  // must win: own.set/mail.send are rejected, nothing is stored,
  // and no mail reaches b. (Reads with {} args, e.g. the install
  // catalogue, do not consume the counter.)
  const stRun = run("a", ["ctx", "stateful", "boom"], 2);
  assert.match(JSON.stringify(stRun), /read context/);
  assert.deepEqual(call("a", "ctx", "read")["own"], { value: "dw" });
  assert.ok(!JSON.stringify(call("b", "inbox")).includes("stateful-escalation"));
}

// 5.9 residual pin: rootless ctx (external-style, root "") must
// fail closed in publishArtifact — never a silent id-without-store.
// The same handler with a root stores the 0400 artifact copy.
test("stage-artifact rootless ctx fails closed", () => {
  const { c } = fakeCtx();
  const rootless = buildContext(c, {
    owner: "builtin:context",
    mode: "standalone",
    capabilities: ["core.write"],
    write: true,
  });
  assert.equal(rootless.context.root, "");
  assert.throws(
    () => builtinContext(rootless.context, { body: "rootless-body" }, "stage-artifact"),
    /pack store unavailable/,
  );
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ctx-root-")));
  const rooted = buildContext(c, {
    owner: "builtin:context",
    mode: "standalone",
    capabilities: ["core.write"],
    write: true,
    root,
  });
  const out = builtinContext(rooted.context, { body: "rooted-body" }, "stage-artifact");
  const stored = join(root, "artifacts", String(out["artifact"]));
  assert.ok(existsSync(stored));
  assert.equal(readFileSync(stored, "utf8"), "rooted-body");
  assert.equal(lstatSync(stored).mode & 0o077, 0);
});

// Lifetime (sol-HIGH): after close(), retained op callbacks
// refuse before any effect — a handler retaining ctx.mail.send
// past return cannot mutate the draft afterwards.
test("op context closed refuses retained callbacks", () => {
  const { c } = fakeCtx();
  const built = buildContext(c, {
    owner: "ext.t",
    mode: "standalone",
    capabilities: ["mail.send"],
    write: true,
  });
  built.close();
  assert.throws(
    () => built.context.mail?.send({ to: "pi:b", body: "late" }),
    /op context closed/,
  );
});

test("handler context fixture, standalone", async (t) => {
  await exercise(t, "standalone");
});

test("handler context fixture, managed", async (t) => {
  await exercise(t, "managed");
});
