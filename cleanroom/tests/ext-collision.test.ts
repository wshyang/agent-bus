import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, mkdtempSync, readFileSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lab } from "./util.ts";

// C1 collision reservation: `taken` is seeded from ALL static
// defs (kernel + every builtin, enabled or not), so an external
// cannot shadow a disabled builtin's actions; and external defs
// carrying mcp metadata are refused at load (externals stay off
// MCP). Refusals are contained per-package skips.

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
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ext-coll-home-")));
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

test("disabled-builtin collision refused whole-load, other exts load (C1)", () => {
  freshHome();
  const L = lab("standalone");
  assert.equal(
    L.call("op", "extensions", "disable", "builtin:context")["enabled"],
    false,
  );
  stageEnable(L, "context");
  stageEnable(L, "ext-hello");
  const status = statusOut.parse(L.call("op", "extensions", "status"));
  const shadow = status.extensions.find((e) => e.name === "context");
  assert.ok(shadow);
  assert.equal(shadow.state, "skipped");
  assert.match(shadow.reason ?? "", /duplicate action: context\.list/);
  const hello = status.extensions.find((e) => e.name === "ext-hello");
  assert.ok(hello);
  assert.equal(hello.state, "loaded", "contained skip: other exts load");
  const described = describeOut.parse(L.call("op", "describe"));
  assert.ok(
    !described.actions.some((d) => d.action === "context.list"),
    "shadow never enters the catalogue",
  );
});

test("external mcp metadata refused at load (C1)", () => {
  freshHome();
  const L = lab("standalone");
  stageEnable(L, "ext-mcp-meta");
  L.issue("b", "pi:b");
  const status = statusOut.parse(L.call("op", "extensions", "status"));
  const entry = status.extensions.find((e) => e.name === "ext-mcp-meta");
  assert.ok(entry);
  assert.equal(entry.state, "skipped");
  assert.match(entry.reason ?? "", /mcp metadata/);
  const tools = toolsListNames(L, "b");
  assert.ok(!tools.some((n) => n.includes("mcp-meta")), "never a tool");
});
