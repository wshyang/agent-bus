import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lab, ready, ended, temp } from "./util.ts";
import { hash } from "../src/common.ts";
import {
  attestSocket,
  backfillStart,
  callerOf,
  captureStart,
  helperPath,
  selfOrDescendant,
  startMatches,
  verifyHelper,
} from "../src/identity.ts";
import { identity, peer, type Binding } from "../src/domain.ts";

const darwinArm64 = process.platform === "darwin" && process.arch === "arm64";
const ZERO = "0".repeat(64);

function fakePeer(pid: string, start: string) {
  return peer.parse({
    id: "pi:x",
    alias: "x",
    source: "",
    grant: "",
    observation: "",
    adapter: "",
    inc: "inc1",
    pid,
    start,
    role: "dev",
    vendor: "pi",
    seen: Date.now(),
    stopped: 0,
    paused: false,
    busy: false,
    listen: false,
    nested: false,
    block: [],
    allow: null,
    trust: [],
    deny: [],
    model: "",
    desired: "",
    generation: 0,
  });
}
const binding: Binding = identity.parse({
  project: "lab",
  principal: "p1",
  kind: "session",
  session: "pi:x",
  inc: "inc1",
  package: "",
  generation: "g1",
});
function liveChild(t: test.TestContext) {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"]);
  t.after(() => child.kill());
  if (child.pid === undefined) throw new Error("live child has no pid");
  return { child, pid: child.pid };
}
async function deadPid() {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"]);
  if (child.pid === undefined) throw new Error("child has no pid");
  const pid = child.pid;
  child.kill();
  await ended(child);
  return pid;
}

// H4: the attestation test uses a DISTINCT connector process, not the
// test process itself. The pid reported for the accepted socket must be
// the connector child's pid, which differs from this process's pid.
test(
  "attestSocket reports a distinct connector process pid (macOS)",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "identity-")),
      path = join(dir, "s.sock");
    const accepted = new Promise<number>((resolve, reject) => {
      const server = createServer((sock) => {
        attestSocket(sock).then(
          (pid) => {
            sock.destroy();
            resolve(pid);
          },
          reject,
        );
      });
      t.after(() => server.close());
      server.listen(path);
    });
    const connector = spawn(
      process.execPath,
      [
        "-e",
        `const {connect}=require("net");const s=connect(${JSON.stringify(path)});s.on("connect",()=>process.stdout.write("ready\\n"));setTimeout(()=>{},8000);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(() => connector.kill());
    if (connector.pid === undefined) throw new Error("connector has no pid");
    const pid = await accepted;
    assert.equal(pid, connector.pid);
    assert.notEqual(pid, process.pid);
  },
);

// H4: a matching checksum is byte-integrity only, not provenance. The
// explicit statement is pinned in helper/README.md and in identity.ts.
test(
  "helper checksum is integrity, not provenance",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  () => {
    const good = helperPath(),
      base = good.split("/").at(-1) ?? "";
    assert.equal(verifyHelper(good), hash(readFileSync(good)));
    const dir = temp(),
      copy = join(dir, base);
    writeFileSync(copy, readFileSync(good));
    writeFileSync(copy, "tampered");
    assert.throws(() => verifyHelper(copy), /unverified host/);
    assert.throws(
      () => verifyHelper(join(dir, "missing", base)),
      /unverified host/,
    );
    assert.match(
      readFileSync(join(process.cwd(), "helper", "README.md"), "utf8"),
      /not provenance/,
    );
  },
);

test("start-time capture refuses unreadable and invalid pids", async (t) => {
  assert.throws(() => captureStart("0"), /invalid PID/);
  const dead = await deadPid();
  assert.throws(() => captureStart(String(dead)), /unverified host/);
  const { pid } = liveChild(t);
  assert.equal(startMatches(fakePeer(String(pid), captureStart(String(pid)))), true);
});

test("pid reuse / start mismatch is refused, never backfilled over", async (t) => {
  const { pid } = liveChild(t),
    start = captureStart(String(pid)),
    reuse = fakePeer(String(pid), captureStart(String(process.pid)));
  assert.equal(startMatches(reuse), false);
  assert.equal(backfillStart(reuse, "heartbeat"), false);
  assert.equal(reuse.start, captureStart(String(process.pid)));
  assert.equal(startMatches(fakePeer(String(await deadPid()), start)), false);
});

test("Caller.verified conjunction, owner case and frozen caller", (t) => {
  const { pid } = liveChild(t),
    me = fakePeer(String(pid), captureStart(String(pid)));
  assert.equal(callerOf(binding, me, undefined, "standalone").verified, true);
  assert.equal(callerOf(binding, me, undefined, "managed").verified, false);
  assert.equal(callerOf(binding, me, 0, "managed").verified, false);
  assert.equal(callerOf(binding, me, pid, "managed").verified, true);
  assert.equal(callerOf(binding, undefined, pid, "managed").verified, false);
  // F1/HIGH2: sibling connector (not me, not my descendant) fails.
  const sib = liveChild(t);
  assert.equal(callerOf(binding, me, sib.pid, "managed").verified, false);
  const caller = callerOf(binding, me, undefined, "managed");
  assert.equal(Object.isFrozen(caller), true);
  assert.equal(Reflect.set(caller, "verified", true), false);
  assert.equal(caller.verified, false);
});

test("connector pid binding: self or descendant only (F1/HIGH2)", async (t) => {
  const a = liveChild(t),
    b = liveChild(t);
  assert.equal(selfOrDescendant(a.pid, String(a.pid)), true);
  assert.equal(selfOrDescendant(a.pid, String(process.pid)), true);
  assert.equal(selfOrDescendant(b.pid, String(a.pid)), false);
  assert.equal(selfOrDescendant(process.pid, String(a.pid)), false);
  assert.equal(selfOrDescendant(a.pid, ""), false);
  const dead = await deadPid();
  assert.equal(selfOrDescendant(dead, String(process.pid)), false);
  assert.equal(selfOrDescendant(a.pid, String(dead)), false);
});

test("managed: token from unrelated process is a stale binding (F1/HIGH2)", async (t) => {
  const { child, call, run, issue, dir } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  const holder = liveChild(t);
  call(
    "op",
    "register",
    "pi:w",
    "--pid",
    String(holder.pid),
    "--project",
    "lab",
    "--role",
    "dev",
    "--alias",
    "w",
    "--out",
    join(dir, "w"),
  );
  assert.equal(run("w", ["whoami"], 2)["error"], "stale binding");
  // Control: registered to this runner, CLI descendants pass.
  issue("a", "pi:x");
  assert.equal(call("a", "whoami")["verified"], true);
});

test("zero-start backfills only from heartbeat/send (01 Q3d)", async (t) => {
  const { pid } = liveChild(t),
    p = fakePeer(String(pid), ZERO);
  assert.equal(backfillStart(p, "whoami"), false);
  assert.equal(p.start, ZERO);
  assert.equal(backfillStart(p, "send"), true);
  assert.equal(startMatches(p), true);
  const dead = await deadPid();
  assert.throws(
    () => backfillStart(fakePeer(String(dead), ZERO), "heartbeat"),
    /unverified host/,
  );
});

test("standalone identity: capture at register, refuse dead/reused host", async (t) => {
  const { issue, call, run, dir } = lab();
  issue("a", "pi:x");
  assert.equal(call("a", "whoami")["verified"], true);
  const dead = await deadPid();
  assert.equal(
    run(
      "op",
      [
        "register",
        "pi:dead",
        "--pid",
        String(dead),
        "--project",
        "lab",
        "--role",
        "dev",
        "--alias",
        "dead",
        "--out",
        join(dir, "dead"),
      ],
      2,
    )["error"],
    "unverified host",
  );
  const { child, pid } = liveChild(t);
  run("op", [
    "register",
    "pi:host",
    "--pid",
    String(pid),
    "--project",
    "lab",
    "--role",
    "dev",
    "--alias",
    "host",
    "--out",
    join(dir, "host"),
  ]);
  assert.equal(call("host", "whoami")["verified"], true);
  child.kill();
  await ended(child);
  assert.equal(run("host", ["whoami"], 2)["error"], "stale binding");
});

test("register --model recorded on peer (I7)", () => {
  const { call, run, dir } = lab();
  run("op", [
    "register",
    "pi:m1",
    "--pid",
    String(process.pid),
    "--project",
    "lab",
    "--role",
    "dev",
    "--alias",
    "m1",
    "--model",
    "muse-ember-1.1",
    "--out",
    join(dir, "m1"),
  ]);
  const peers = z
    .object({ alias: z.string(), model: z.string() })
    .array()
    .parse(call("m1", "peers")["peers"]);
  assert.equal(peers.find((p) => p.alias === "m1")?.model, "muse-ember-1.1");
});

test(
  "managed identity: whoami verified only via connect attestation",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  async (t) => {
    const { issue, child, call } = lab("managed");
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
    issue("a", "pi:x");
    assert.equal(call("a", "whoami")["verified"], true);
  },
);

// H4 installed-daemon fail-closed case: with no valid helper the daemon
// must refuse to start and managed calls stay unavailable (no fallback
// to unattested requests).
test(
  "installed managed daemon fails closed without a valid helper",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  async (t) => {
    const { args, run, dir } = lab("managed");
    const bad = spawn(process.execPath, args("op", "daemon", "start"), {
      env: {
        ...process.env,
        AGENT_BUS_ATTEST_HELPER: join(
          dir,
          "missing",
          "attest-helper-darwin-arm64",
        ),
      },
    });
    t.after(() => bad.kill());
    const code = await Promise.race([
      ended(bad),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("bad daemon still running")), 5000),
      ),
    ]);
    assert.notEqual(code, 0);
    assert.equal(run("op", ["status"], 1)["error"], "managed unavailable");
  },
);
