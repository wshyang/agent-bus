import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lab, ready } from "./util.ts";

// Tier2#4 + tier1b#3 + standalone-mode bundle: discovery must never
// execute extension access classifiers; the local extensions
// front-door group must not execute staged factories (only
// extensions.status loads); standalone:false must refuse standalone.

const sha = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const fixturesRoot = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixtureDir = (name: string) => join(fixturesRoot, name);
const pinOf = (name: string) =>
  sha(readFileSync(join(fixtureDir(name), "extension.json")));

const statusOut = z.object({
  extensions: z.array(
    z.looseObject({
      name: z.string(), state: z.string(),
      reason: z.string().optional(), capabilities: z.array(z.string()),
    }),
  ),
  commands: z.number(),
});
const describeOut = z.object({
  actions: z.array(z.object({ action: z.string() })),
  builtins: z.array(z.string()),
});
const mcpLine = z.object({
  id: z.union([z.int(), z.string()]).optional(),
  result: z.unknown().optional(),
});

function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ext-disc-home-")));
  chmodSync(home, 0o700);
  process.env["AGENT_BUS_TS_HOME"] = home;
  return home;
}

function stageEnable(L: ReturnType<typeof lab>, name: string): void {
  const staged = L.call("op", "extensions", "stage", fixtureDir(name));
  assert.equal(staged["name"], name);
  assert.equal(
    L.call("op", "extensions", "enable", `${name}@${pinOf(name)}`)["enabled"],
    true,
  );
}

function toolsListNames(L: ReturnType<typeof lab>, profile: string): string[] {
  const reqs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "fake", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const r = spawnSync(process.execPath, L.args(profile, "mcp"), {
    encoding: "utf8",
    input: reqs.map((v) => JSON.stringify(v)).join("\n") + "\n",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n")
    .map((s) => mcpLine.parse(JSON.parse(s)));
  const listed = lines.find((x) => x.id === 2);
  assert.ok(listed);
  const tools = z.object({
    tools: z.array(z.object({ name: z.string() })),
  }).parse(listed.result);
  return tools.tools.map((x) => x.name);
}

test("access-throws fixture cannot break describe/status/tools-list (standalone)", () => {
  freshHome();
  const L = lab("standalone");
  stageEnable(L, "ext-access-throws");
  L.issue("a", "pi:a");
  L.issue("b", "pi:b");
  const status = statusOut.parse(L.call("op", "extensions", "status"));
  const entry = status.extensions.find((e) => e.name === "ext-access-throws");
  assert.ok(entry);
  assert.equal(entry.state, "skipped");
  assert.match(entry.reason ?? "", /access classifier/);
  const described = describeOut.parse(L.call("op", "describe"));
  const actions = described.actions.map((d) => d.action);
  assert.ok(actions.includes("status"), "kernel catalogue intact");
  assert.ok(!actions.includes("ext-access-throws.boom"));
  const tools = toolsListNames(L, "b");
  assert.ok(tools.includes("status"), "tools/list intact");
  assert.ok(!tools.some((n) => n.includes("access-throws")));
});

test("access-throws fixture cannot break managed describe/status (daemon)", async (t: TestContext) => {
  freshHome();
  const L = lab("managed");
  stageEnable(L, "ext-access-throws");
  const d = L.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  L.issue("a", "pi:a");
  const described = describeOut.parse(L.call("op", "describe"));
  const actions = described.actions.map((x) => x.action);
  assert.ok(actions.includes("status"), "managed catalogue intact");
  assert.ok(!actions.includes("ext-access-throws.boom"));
  const status = statusOut.parse(L.call("op", "extensions", "status"));
  const entry = status.extensions.find((e) => e.name === "ext-access-throws");
  assert.ok(entry);
  assert.equal(entry.state, "skipped");
});

test("extensions local group executes no factories; status does (tier1b#3)", () => {
  freshHome();
  const L = lab("standalone");
  const marker = join(L.dir, "factory-marker");
  process.env["EXT_SIDE_EFFECT_MARKER"] = marker;
  try {
    stageEnable(L, "ext-side-effect");
    const pin = pinOf("ext-side-effect");
    const absent = () => {
      assert.equal(existsSync(marker), false, "factory executed");
      rmSync(marker, { force: true });
    };
    absent();
    L.call("op", "extensions", "list");
    absent();
    L.call("op", "extensions", "inspect", fixtureDir("ext-side-effect"));
    absent();
    L.call("op", "extensions", "disable", `ext-side-effect@${pin}`);
    absent();
    L.call("op", "extensions", "enable", `ext-side-effect@${pin}`);
    absent();
    L.call("op", "extensions", "status");
    assert.equal(existsSync(marker), true, "status must load factories");
  } finally {
    delete process.env["EXT_SIDE_EFFECT_MARKER"];
  }
});

test("standalone:false extension refused standalone, allowed managed", async (t: TestContext) => {
  const name = "ext-standalone-false";
  freshHome();
  const sa = lab("standalone");
  stageEnable(sa, name);
  sa.issue("a", "pi:a");
  const refused = sa.run("op", [`${name}.ping`], 2);
  assert.match(String(refused["error"] ?? ""),
    /unsupported operation or disabled profile/);
  freshHome();
  const mg = lab("managed");
  stageEnable(mg, name);
  const d = mg.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  mg.issue("a", "pi:a");
  assert.deepEqual(mg.call("op", `${name}.ping`), { ran: true });
});
