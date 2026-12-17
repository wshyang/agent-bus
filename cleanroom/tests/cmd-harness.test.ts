import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { sid, PACKAGE_ACTION_CEILING } from "../src/common.ts";
import { isHarnessHost } from "../src/harness.ts";

const pkgDir = new URL("../packages/cmd/", import.meta.url).pathname;
const adapterDir = new URL("../adapters/cmd/", import.meta.url).pathname;
const read = (p: string) => readFileSync(p, "utf8");
const sha = (b: string | Buffer) =>
  createHash("sha256").update(b).digest("hex");

test("cmd session identity uses the closed principal format", () => {
  for (const ok of ["cmd:p", "cmd:c1", "cmd:native-id_2"]) {
    assert.ok(sid.safeParse(ok).success, ok);
  }
  assert.ok(sid.safeParse("pi:p").success); // existing hosts unchanged
  for (const bad of [
    "commandcode:p",
    "cmd:",
    "cmd:p/q",
    "bad:p",
    "CMD:p",
    "cmd",
  ]) {
    assert.equal(sid.safeParse(bad).success, false, bad);
  }
});

test("cmd messaging ceiling is exactly status/inbox/ack/heartbeat", () => {
  const c = PACKAGE_ACTION_CEILING["cmd"];
  assert.ok(c, "cmd ceiling present");
  assert.deepEqual(
    [...c].sort(),
    ["ack", "heartbeat", "inbox", "status"].sort(),
  );
  for (const denied of ["send", "signal", "demand", "publish", "bridge"]) {
    assert.equal(c.includes(denied), false, denied);
  }
  // Other adapters keep the full shared catalogue (no narrower ceiling).
  assert.equal(PACKAGE_ACTION_CEILING["pi"], undefined);
  assert.equal(PACKAGE_ACTION_CEILING["claude"], undefined);
});

test("cmd stays outside the content/bridge rollout host set in messaging v1", () => {
  // Content/Follow/native-bridge/canary rollout is the deferred real-host
  // phase (builtin:harness-cmd, the in-process Mod and a 1.98.0 witness).
  // Messaging grants do not require rollout state; the supervisor bridge and
  // observation demand gates stay closed for cmd until that evidence lands.
  assert.equal(isHarnessHost("cmd"), false);
  for (const h of ["pi", "claude", "opencode", "agy"]) {
    assert.equal(isHarnessHost(h), true, h);
  }
});

test("built cmd package manifest matches the messaging ceiling", () => {
  const m = JSON.parse(read(pkgDir + "manifest.json"));
  assert.equal(m.name, "cmd");
  assert.equal(m.kind, "adapter");
  assert.equal(m.wire, 1);
  assert.equal(m.maxFrame, 65536);
  assert.deepEqual(m.argv, ["main.ts"]);
  assert.deepEqual(
    [...m.grants].sort(),
    ["ack", "heartbeat", "inbox", "status"].sort(),
  );
  for (const g of [
    "send",
    "signal",
    "demand",
    "publish",
    "projection",
    "card",
  ]) {
    assert.equal(m.grants.includes(g), false, g);
  }
  assert.equal(typeof m.node, "string");
  assert.ok(m.node.length > 0);
  assert.equal(typeof m.os, "string");
  assert.ok(m.os.length > 0);
});

test("cmd package files are present and match manifest digests", () => {
  const m = JSON.parse(read(pkgDir + "manifest.json"));
  assert.ok(existsSync(pkgDir + "main.ts"), "main.ts built");
  assert.ok(existsSync(pkgDir + "decoder.ts"), "decoder.ts built");
  assert.ok(Object.hasOwn(m.files, "main.ts"));
  assert.ok(Object.hasOwn(m.files, "decoder.ts"));
  for (const [name, digest] of Object.entries(m.files)) {
    const b = readFileSync(pkgDir + name);
    assert.equal(sha(b), digest, name);
  }
});

test("cmd adapter source wires the self-contained host SDK entry", () => {
  const main = read(adapterDir + "main.ts");
  assert.match(main, /host\(\s*["']cmd["']/);
  assert.match(main, /from "\.\.\/sdk\/host\.ts"/);
  const dec = read(adapterDir + "decoder.ts");
  assert.match(dec, /export const decoder/);
  assert.match(dec, /guard/);
});
