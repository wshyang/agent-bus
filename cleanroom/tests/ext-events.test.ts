import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { lab, parse, ready, ended, val } from "./util.ts";
import { profile, json } from "../src/common.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";
import { monoNow } from "../src/clock.ts";
import {
  clearEventsForTest,
  deliverCommitted,
  registerGate,
  registerNotify,
  runGates,
} from "../src/ext/events.ts";
import { loadExtensions } from "../src/ext/load.ts";

const deny = { allow: false, reason: "gate refused: builtin:t" };

test("gates fail closed on deny, throw, thenable and malformed verdicts", () => {
  clearEventsForTest();
  try {
    const payload = { to: "claude:y", kind: "notice" };
    assert.deepEqual(runGates("mail.before_send", payload), {
      allow: true,
    });
    registerGate("builtin:t", "mail.before_send", () => ({
      allow: false,
      reason: "nope",
    }));
    assert.deepEqual(runGates("mail.before_send", payload), {
      allow: false,
      reason: "nope",
    });
    clearEventsForTest();
    registerGate("builtin:t", "mail.before_send", () => {
      throw new Error("boom");
    });
    assert.deepEqual(runGates("mail.before_send", payload), deny);
    clearEventsForTest();
    registerGate("builtin:t", "mail.before_send", async () => ({
      allow: true,
    }));
    assert.deepEqual(runGates("mail.before_send", payload), deny);
    // Async-throwing gate: deny, and the orphaned rejection must
    // be swallowed (an unhandled rejection would kill the process).
    clearEventsForTest();
    registerGate("builtin:t", "mail.before_send", async () => {
      throw new Error("async boom");
    });
    assert.deepEqual(runGates("mail.before_send", payload), deny);
    // Proxy whose `get` trap throws during then-detection:
    // deny, never escape runGates.
    clearEventsForTest();
    registerGate(
      "builtin:t",
      "mail.before_send",
      () =>
        new Proxy(
          {},
          {
            get: () => {
              throw new Error("get trap boom");
            },
          },
        ),
    );
    assert.deepEqual(runGates("mail.before_send", payload), deny);
    // Proxy whose `has` trap throws during verdict parsing:
    // deny, never escape runGates.
    clearEventsForTest();
    registerGate(
      "builtin:t",
      "mail.before_send",
      () =>
        new Proxy(
          {},
          {
            has: () => {
              throw new Error("has trap boom");
            },
          },
        ),
    );
    assert.deepEqual(runGates("mail.before_send", payload), deny);
    for (const bad of [{}, null, "allow", { allow: false }, { allow: "yes" }]) {
      clearEventsForTest();
      registerGate("builtin:t", "mail.before_send", () => bad);
      assert.deepEqual(runGates("mail.before_send", payload), deny);
    }
    // Registration order, first denial short-circuits.
    clearEventsForTest();
    let second = 0;
    registerGate("builtin:t", "command.before", (p) =>
      p["action"] === "send"
        ? { allow: false, reason: "halt" }
        : { allow: true },
    );
    registerGate("builtin:t", "command.before", () => {
      second++;
      return { allow: true };
    });
    assert.deepEqual(runGates("command.before", { action: "send" }), {
      allow: false,
      reason: "halt",
    });
    assert.equal(second, 0);
    assert.deepEqual(runGates("command.before", { action: "peers" }), {
      allow: true,
    });
    assert.equal(second, 1);
  } finally {
    clearEventsForTest();
  }
});

test("notify delivery: load order, frozen payloads, swallowed throws logged", () => {
  clearEventsForTest();
  const lines: string[] = [];
  const original = process.stderr.write;
  Object.defineProperty(process.stderr, "write", {
    configurable: true,
    value: (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    },
  });
  try {
    const seen: string[] = [];
    registerNotify("nt2", "mail.committed", () => {
      seen.push("thrower");
      throw new Error("boom");
    });
    registerNotify("nt", "mail.committed", (p) => {
      seen.push("nt:" + p.id);
      Object.assign(p, { id: "mutated" });
    });
    registerNotify("nt3", "mail.committed", (p) => {
      seen.push("nt3:" + p.id);
    });
    registerNotify("nt", "command.committed", (p) => {
      seen.push("cmd:" + p.action);
    });
    deliverCommitted([
      {
        event: "mail.committed",
        payload: { id: "m1", to: "claude:y" },
      },
      { event: "command.committed", payload: { action: "send" } },
    ]);
    assert.deepEqual(seen, ["thrower", "nt:m1", "nt3:m1", "cmd:send"]);
    const logged = lines.join("");
    assert.match(logged, /"notify":"nt2".*"event":"mail\.committed"/);
    assert.match(logged, /"notify":"nt".*"event":"mail\.committed"/);
  } finally {
    Object.defineProperty(process.stderr, "write", {
      configurable: true,
      value: original,
    });
    clearEventsForTest();
  }
});

test("deliverCommitted survives uncopyable payload, later events deliver", () => {
  clearEventsForTest();
  try {
    const seen: string[] = [];
    registerNotify("nt", "mail.committed", (p) => {
      seen.push("nt:" + p.id);
    });
    const evil: Record<string, unknown> = {};
    Object.defineProperty(evil, "x", {
      enumerable: true,
      get: () => {
        throw new Error("getter boom");
      },
    });
    assert.doesNotThrow(() =>
      deliverCommitted([
        { event: "mail.committed", payload: evil },
        {
          event: "mail.committed",
          payload: { id: "m-good", to: "claude:y" },
        },
      ]),
    );
    assert.deepEqual(seen, ["nt:m-good"]);
  } finally {
    clearEventsForTest();
  }
});

// Decision semantics (sol MEDIUM replacing the F1 capture
// shape): a synthetic (non-Promise) thenable gate is REFUSED
// (deny, fail-closed parity) WITHOUT invoking its arbitrary
// `then` — so no rejection is ever created, nested thenable
// shapes included. Unsupported synthetic-return behaviour is
// by design; genuine Promises are observed+logged instead
// (covered by the async-throwing gate in the gates test).
test("gate synthetic thenable refused without invoking then (REFUSED, no unhandled rejection)", async () => {
  clearEventsForTest();
  try {
    let invoked = false;
    registerGate("builtin:t", "mail.before_send", () => ({
      then: () => {
        invoked = true;
        return Promise.reject(new Error("synthetic boom"));
      },
    }));
    assert.deepEqual(runGates("mail.before_send", { to: "claude:y" }), deny);
    clearEventsForTest();
    // Double-nested shape (then returns another thenable): also
    // refused at the first level, never unwrapped or invoked.
    registerGate("builtin:t", "mail.before_send", () => ({
      then: () => {
        invoked = true;
        return {
          then: () => Promise.reject(new Error("nested boom")),
        };
      },
    }));
    assert.deepEqual(runGates("mail.before_send", { to: "claude:y" }), deny);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(invoked, false);
  } finally {
    clearEventsForTest();
  }
});

test("notify async rejection is logged, delivery continues", async () => {
  clearEventsForTest();
  const lines: string[] = [];
  const original = process.stderr.write;
  Object.defineProperty(process.stderr, "write", {
    configurable: true,
    value: (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    },
  });
  try {
    const seen: string[] = [];
    registerNotify("nt-async", "mail.committed", async () => {
      throw new Error("async boom");
    });
    registerNotify("nt-after", "mail.committed", () => {
      seen.push("after");
    });
    deliverCommitted([
      { event: "mail.committed", payload: { id: "m9", to: "claude:y" } },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(seen, ["after"]);
    assert.match(
      lines.join(""),
      /"notify":"nt-async".*"event":"mail\.committed".*"error":"async boom"/,
    );
  } finally {
    Object.defineProperty(process.stderr, "write", {
      configurable: true,
      value: original,
    });
    clearEventsForTest();
  }
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NL = String.fromCharCode(10);

function stageExt(
  home: string,
  name: string,
  code: string,
  capabilities: string[],
): string {
  const manifest = {
    name,
    version: "0.1.0",
    apiVersion: 1,
    kind: "external",
    host: "inproc",
    entry: "main.ts",
    capabilities,
    files: { "main.ts": sha(code) },
  };
  const raw = JSON.stringify(manifest),
    pin = sha(raw),
    dir = join(home, "extensions", name, pin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), raw, { mode: 0o400 });
  writeFileSync(join(dir, "main.ts"), code, { mode: 0o400 });
  chmodSync(dir, 0o500);
  return pin;
}

function stageHome(prefix: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(home, 0o700);
  return home;
}

test("external gate registration is a load error naming builtin-only", async () => {
  const home = stageHome("ext-gate-");
  const code = [
    "export default (api) => {",
    '  api.gate("mail.before_send", () => ({ allow: true }));',
    "};",
    "",
  ].join(NL);
  const pin = stageExt(home, "gt", code, []);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ extensions: [`gt@${pin}`] }),
    { mode: 0o600 },
  );
  const report = await loadExtensions("standalone", home);
  const entry = report.entries.find((e) => e.name === "gt");
  assert.ok(entry);
  assert.equal(entry.state, "skipped");
  assert.match(entry.reason ?? "", /builtin-only/);
});

async function exerciseGates(t: TestContext, mode: string) {
  clearEventsForTest();
  t.after(() => clearEventsForTest());
  const { dir, root, issue, child, init } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
    issue("a", "pi:x");
    issue("b", "claude:y");
    d.kill();
    await ended(d);
  } else {
    issue("a", "pi:x");
    issue("b", "claude:y");
  }
  const run = (
    p: string,
    action: string,
    op: string,
    args: Record<string, string>,
  ) => {
    const prof = profile.parse(json(dir + "/" + p)),
      s = open(root, val(init, "root"), mode === "managed");
    try {
      return service(
        s,
        {
          root: prof.root,
          token: prof.token,
          cmd: { action, op, args },
        },
        { scope: 5000, total: 50000 },
        () => ({ now: Date.now(), mono: monoNow() }),
        mode === "managed" ? process.pid : undefined,
        "",
      );
    } finally {
      s.close();
    }
  };
  assert.equal(run("b", "listen", "g-listen", { state: "on" }).code, 0);

  // mail.before_send throws: refused fail-closed, nothing stored,
  // and the retry with the same op id runs a gate again (no receipt
  // was stored for the refused attempt).
  let throwing = 0;
  registerGate("builtin:testgate", "mail.before_send", () => {
    throwing++;
    throw new Error("gate boom");
  });
  const sendArgs = { to: "@b", body: "hello", kind: "notice" };
  const refused = run("a", "send", "gate-send-1", sendArgs);
  assert.notEqual(refused.code, 0);
  assert.match(JSON.stringify(refused), /gate refused: builtin:testgate/);
  assert.equal(throwing, 1);
  const inbox0 = run("b", "inbox", "g-inbox-0", {});
  assert.equal(inbox0.code, 0, JSON.stringify(inbox0));
  assert.deepEqual(inbox0.data["messages"], []);

  clearEventsForTest();
  let benign = 0;
  registerGate("builtin:testgate", "mail.before_send", () => {
    benign++;
    return { allow: true };
  });
  const sent = run("a", "send", "gate-send-1", sendArgs);
  assert.equal(sent.code, 0, JSON.stringify(sent));
  assert.equal(benign, 1, "retry with same op runs the gate again");
  const replay = run("a", "send", "gate-send-1", sendArgs);
  assert.deepEqual(replay.data, sent.data);
  assert.equal(benign, 1, "receipt replay does not re-run the gate");
  const inbox1 = run("b", "inbox", "g-inbox-1", {});
  const messages = inbox1.data["messages"];
  assert.ok(Array.isArray(messages));
  assert.equal(messages.length, 1);

  // command.before denial carries the gate's reason.
  clearEventsForTest();
  registerGate("builtin:testgate", "command.before", (p) =>
    p["action"] === "send"
      ? { allow: false, reason: "command gate halt" }
      : { allow: true },
  );
  const cmdRefused = run("a", "send", "gate-send-2", {
    to: "@b",
    body: "second",
    kind: "notice",
  });
  assert.notEqual(cmdRefused.code, 0);
  assert.match(JSON.stringify(cmdRefused), /command gate halt/);
  clearEventsForTest();
}

test("gate fixture via service, standalone", async (t) => {
  await exerciseGates(t, "standalone");
});

test("gate fixture via service, managed", async (t) => {
  await exerciseGates(t, "managed");
});

// --- Dual-mode notify fixture over staged externals ---------------

const NT_CODE = [
  'import { appendFileSync } from "node:fs";',
  "const line = (s) =>",
  '  appendFileSync(process.env["NT_LOG"] ?? "/tmp/nt.log", s + "\\n");',
  "export default (api) => {",
  '  api.on("mail.committed", (p) => line("mail:" + p.id + ":" + p.to));',
  '  api.on("command.committed", (p) => line("cmd:" + p.action));',
  '  api.on("peer.registered", (p) => line("reg:" + p.session));',
  '  api.on("peer.stopped", (p) => line("stop:" + p.session));',
  '  api.on("daemon.start", (p) => line("dstart:" + p.generation));',
  '  api.on("daemon.stop", (p) => line("dstop:" + p.generation));',
  "  const reg = (action, handler) =>",
  "    api.registerCommand({",
  "      action,",
  "      args: api.z.strictObject({ value: api.z.string().optional() }),",
  '      positional: ["value"],',
  '      access: "write",',
  "      modes: { standalone: true, managed: true },",
  '      scopes: { owner: "full", session: "full" },',
  "      handler,",
  "    });",
  '  reg("nt.ping", (ctx, args) => {',
  '    ctx.emit("mail.committed", { id: "emit1", to: "peer1" });',
  "    return { pinged: args.value ?? \"\" };",
  "  });",
  '  reg("nt.failafteremit", (ctx) => {',
  '    ctx.emit("mail.committed", { id: "emit2", to: "peer2" });',
  '    ctx.fail("boom after emit");',
  "    return {};",
  "  });",
  "};",
  "",
].join(NL);

const NT2_CODE = [
  'import { appendFileSync } from "node:fs";',
  "export default (api) => {",
  '  api.on("mail.committed", (p) => {',
  '    appendFileSync(process.env["NT_LOG"] ?? "/tmp/nt.log", "thrower:" + p.id + "\\n");',
  '    throw new Error("nt2 boom");',
  "  });",
  "};",
  "",
].join(NL);

const notifyHome = stageHome("ext-notify-");
{
  const ntPin = stageExt(notifyHome, "nt", NT_CODE, ["mail.send"]);
  const nt2Pin = stageExt(notifyHome, "nt2", NT2_CODE, []);
  writeFileSync(
    join(notifyHome, "settings.json"),
    JSON.stringify({ extensions: [`nt2@${nt2Pin}`, `nt@${ntPin}`] }),
    { mode: 0o600 },
  );
}
const notifyLog = join(notifyHome, "nt.log");
process.env["AGENT_BUS_TS_HOME"] = notifyHome;
process.env["NT_LOG"] = notifyLog;

async function exerciseNotify(t: TestContext, mode: string) {
  writeFileSync(notifyLog, "");
  const { child, call, run, issue, args } = lab(mode);
  // Raw spawn for steps whose notify handlers log to stderr
  // (the lab run() helper asserts stderr stays empty on success).
  const raw = (p: string, a: string[]) => {
    const r = spawnSync(process.execPath, args(p, ...a), {
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(r.status, 0, a.join(" ") + " " + r.stderr);
    return parse(r.stdout);
  };
  let d: ReturnType<typeof child> | undefined;
  if (mode === "managed") {
    d = child("op", "daemon", "start");
    t.after(() => d?.kill());
    await ready(d);
  }
  const lines = () =>
    readFileSync(notifyLog, "utf8")
      .split(NL)
      .filter((x) => x.length > 0);
  if (mode === "managed")
    assert.ok(
      lines().some((x) => x.startsWith("dstart:") && x.length > 7),
      "daemon.start delivered in managed mode",
    );
  issue("a", "pi:x");
  issue("b", "claude:y");
  assert.ok(lines().includes("reg:pi:x"));
  assert.ok(lines().includes("reg:claude:y"));
  call("b", "listen", "on");

  // External actions run in both modes (managed via describe, 5.5).
  {
    const pinged = raw("a", ["nt", "ping", "x"]);
    assert.equal(pinged["pinged"], "x");
    assert.ok(lines().includes("mail:emit1:peer1"));
    assert.ok(lines().includes("cmd:nt.ping"));
    const before = lines().length;
    const failed = run("a", ["nt", "failafteremit"], 2);
    assert.match(JSON.stringify(failed), /boom after emit/);
    assert.equal(lines().length, before, "rollback drops buffered emits");
  }

  const sent = raw("a", ["send", "@b", "hello"]);
  const id = val(sent);
  const after = lines();
  const throwerAt = after.indexOf("thrower:" + id);
  const mailAt = after.indexOf("mail:" + id + ":claude:y");
  const cmdAt = after.indexOf("cmd:send");
  assert.ok(throwerAt >= 0, "throwing handler ran (and was swallowed)");
  assert.ok(mailAt > throwerAt, "later handler still receives the event");
  assert.ok(cmdAt > mailAt, "mail.committed precedes command.committed");

  const inbox = call("b", "inbox");
  assert.match(JSON.stringify(inbox), /hello/);

  if (mode === "managed" && d) {
    d.kill();
    await ended(d);
    assert.ok(
      lines().some((x) => x.startsWith("dstop:") && x.length > 6),
      "daemon.stop delivered in managed mode",
    );
  }
  if (mode === "standalone")
    assert.ok(
      !lines().some((x) => x.startsWith("dstart:")),
      "no daemon events in standalone mode",
    );
}

test("notify fixture, standalone", async (t) => {
  await exerciseNotify(t, "standalone");
});

test("notify fixture, managed", async (t) => {
  await exerciseNotify(t, "managed");
});
