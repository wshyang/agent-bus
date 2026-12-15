import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lab, ready, cli } from "./util.ts";
import { credentials } from "../src/storage.ts";
import { rpc } from "../src/wire.ts";
import { describedCatalogue } from "../src/describe.ts";

// Task 5.4: front-door operator group (bus extensions
// list|inspect|stage|enable|disable) + kernel read
// extensions.status. Verify: session-profile refusal, RPC/MCP
// unreachability of the front-door group (and MCP absence for
// extensions.status), inspect warning, owner-only status, and the
// managed next-daemon-start consequence. One sequential test:
// standalone phase, then managed phase, each with a fresh
// AGENT_BUS_TS_HOME (children inherit the process env).

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NL = String.fromCharCode(10);
const GOOD = [
  "export default (api) => {",
  "  api.registerCommand({",
  '    action: "good.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "full", session: "full" },',
  "    handler: (ctx) => ({ pong: ctx.mode }),",
  "  });",
  "};",
  "",
].join(NL);

const statusOut = z.object({
  extensions: z.array(
    z.looseObject({
      name: z.string(),
      kind: z.string(),
      state: z.string(),
      reason: z.string().optional(),
      digest: z.string().optional(),
      capabilities: z.array(z.string()),
    }),
  ),
  commands: z.number(),
});

function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extfd-home-")));
  chmodSync(home, 0o700);
  process.env["AGENT_BUS_TS_HOME"] = home;
  return home;
}

// A valid source dir (manifest digests match) and its pin.
function sourceDir(tampered = false): { dir: string; pin: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "extfd-src-")));
  chmodSync(dir, 0o700);
  const manifest = {
    name: "good.ext",
    version: "0.1.0",
    apiVersion: 1,
    kind: "external",
    host: "inproc",
    entry: "main.ts",
    capabilities: ["peers.read"],
    files: { "main.ts": sha(GOOD) },
  };
  const raw = JSON.stringify(manifest);
  writeFileSync(join(dir, "extension.json"), raw, { mode: 0o400 });
  writeFileSync(join(dir, "main.ts"), tampered ? GOOD + "x" : GOOD, {
    mode: 0o400,
  });
  chmodSync(dir, 0o500);
  return { dir, pin: sha(raw) };
}

const mcpLine = z.looseObject({
  id: z.union([z.int(), z.string()]).optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number() }).optional(),
});

test("extensions front door + status, standalone then managed", async (t) => {
  // ---- standalone ----
  const home = freshHome();
  const src = sourceDir();
  const { call, run, issue, args, dir } = lab("standalone");
  issue("a", "pi:x");

  // Session profile is refused everywhere in the group and on status.
  for (const a of [
    ["extensions", "list"],
    ["extensions", "enable", "good.ext"],
    ["extensions", "status"],
  ]) {
    const r = run("a", a, 2);
    assert.match(JSON.stringify(r), /operator required/, a.join(" "));
  }

  // F1/HIGH1: owner-kind profile + forged token is refused at
  // credentials() even with every marker-bound field intact.
  const opProfile: unknown = JSON.parse(
    readFileSync(String(args("op")[4]), "utf8"),
  );
  assert.ok(typeof opProfile === "object" && opProfile !== null);
  const forgedPath = join(dir, "opforged");
  writeFileSync(
    forgedPath,
    JSON.stringify({ ...opProfile, token: "f".repeat(64) }),
    { mode: 0o600 },
  );
  for (const a of [
    ["extensions", "list"],
    ["extensions", "enable", "good.ext"],
  ]) {
    const r = run("opforged", a, 2);
    assert.match(JSON.stringify(r), /unauthorized/, a.join(" "));
  }

  // Inspect shows digest + capabilities + the unisolated warning.
  const inspected = call("op", "extensions", "inspect", src.dir);
  assert.equal(inspected["name"], "good.ext");
  assert.equal(inspected["digest"], src.pin);
  assert.deepEqual(inspected["capabilities"], ["peers.read"]);
  assert.match(String(inspected["warning"]), /Trusted local code only/);
  assert.match(String(inspected["warning"]), /No isolation/);
  // A tampered source fails digest validation at inspect.
  const bad = run("op", ["extensions", "inspect", sourceDir(true).dir], 2);
  assert.match(JSON.stringify(bad), /digest mismatch/);

  // Stage copies into the home at the pin; re-stage is refused.
  const staged = call("op", "extensions", "stage", src.dir);
  assert.equal(staged["digest"], src.pin);
  assert.equal(staged["path"], join(home, "extensions", "good.ext", src.pin));
  const st = lstatSync(String(staged["path"]));
  assert.equal(st.mode & 0o077, 0, "staged dir must be owner-only");
  assert.ok(existsSync(join(String(staged["path"]), "main.ts")));
  const again = run("op", ["extensions", "stage", src.dir], 2);
  assert.match(JSON.stringify(again), /already staged/);

  // List shows the staged pin before enablement.
  const listed = call("op", "extensions", "list");
  assert.deepEqual(listed["staged"], [
    { name: "good.ext", digest: src.pin },
  ]);

  // Slice 38: enable requires an explicit name@<sha256> pin. Plain
  // auto-pick of the unique staged pin is refused fail-closed, as is
  // a pin that is not a staged digest; settings stay untouched.
  const refusal = run("op", ["extensions", "enable", "good.ext"], 2);
  assert.match(JSON.stringify(refusal), /pin required/);
  const wrongPin = run(
    "op",
    ["extensions", "enable", `good.ext@${"0".repeat(64)}`],
    2,
  );
  assert.match(JSON.stringify(wrongPin), /not staged/);
  const listedAfter = call("op", "extensions", "list");
  const listedEntries = z
    .object({ name: z.string().optional() })
    .array()
    .parse(listedAfter["entries"]);
  assert.ok(
    !listedEntries.some((e) => e.name === "good.ext"),
    "refused enables must not write settings",
  );
  // Explicit pin enables.
  const enabled = call(
    "op",
    "extensions",
    "enable",
    `good.ext@${src.pin}`,
  );
  assert.equal(enabled["enabled"], true);
  assert.equal(enabled["digest"], src.pin);
  assert.match(String(enabled["note"]), /next daemon start/);
  const settings = z
    .object({ extensions: z.array(z.string()) })
    .parse(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")));
  assert.ok(settings.extensions.includes(`good.ext@${src.pin}`));

  // Owner status (fresh CLI invocation loads current settings).
  const loaded = statusOut.parse(call("op", "extensions", "status"));
  const good = loaded.extensions.find((e) => e.name === "good.ext");
  assert.ok(good, "good.ext missing from status");
  assert.equal(good.state, "loaded");
  assert.equal(good.digest, src.pin);
  assert.deepEqual(good.capabilities, ["peers.read"]);
  assert.equal(
    loaded.extensions.find((e) => e.name === "builtin:messaging")?.state,
    "loaded",
  );

  // Builtin toggles round-trip through settings + status.
  call("op", "extensions", "disable", "builtin:usage");
  const disabled = statusOut.parse(call("op", "extensions", "status"));
  const usage = disabled.extensions.find((e) => e.name === "builtin:usage");
  assert.equal(usage?.state, "disabled");
  assert.match(usage?.reason ?? "", /disabled by settings/);
  call("op", "extensions", "enable", "builtin:usage");
  const reenabled = statusOut.parse(call("op", "extensions", "status"));
  assert.equal(
    reenabled.extensions.find((e) => e.name === "builtin:usage")?.state,
    "loaded",
  );

  // Disable removes the external entry; status no longer lists it.
  call("op", "extensions", "disable", "good.ext");
  const gone = statusOut.parse(call("op", "extensions", "status"));
  assert.equal(
    gone.extensions.find((e) => e.name === "good.ext"),
    undefined,
  );

  // MCP: neither the front-door group nor extensions.status is a tool.
  const reqs = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fake", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    {
      id: 100,
      method: "tools/call",
      params: { name: "extensions_status", arguments: {} },
    },
    {
      id: 101,
      method: "tools/call",
      params: { name: "extensions_list", arguments: {} },
    },
  ];
  const m = spawnSync(process.execPath, args("a", "mcp"), {
    encoding: "utf8",
    input:
      reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
      "\n",
    timeout: 15000,
  });
  assert.equal(m.status, 0, m.stderr);
  const byId = new Map(
    m.stdout
      .trim()
      .split("\n")
      .map((s) => mcpLine.parse(JSON.parse(s)))
      .filter((x) => x.id !== undefined)
      .map((x) => [x.id, x]),
  );
  const tools = z
    .object({
      tools: z.array(z.object({ name: z.string() })),
    })
    .parse(byId.get(2)?.result);
  assert.ok(
    !tools.tools.some((x) => x.name.startsWith("extensions")),
    "extensions must not be MCP tools",
  );
  assert.equal(byId.get(100)?.error?.code, -32602);
  assert.equal(byId.get(101)?.error?.code, -32602);

  // ---- managed ----
  const mhome = freshHome();
  const msrc = sourceDir();
  const mlab = lab("managed");
  // Stage + enable before daemon start: the worker loads at start.
  mlab.call("op", "extensions", "stage", msrc.dir);
  mlab.call("op", "extensions", "enable", `good.ext@${msrc.pin}`);
  const d = mlab.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  mlab.issue("a", "pi:x");

  const entry = realpathSync(cli);
  const ownerProfile = credentials(mlab.root, join(mlab.dir, "op"), entry);
  const sessionProfile = credentials(mlab.root, join(mlab.dir, "a"), entry);

  // Owner over RPC reads the worker's load report.
  const st1 = await rpc(ownerProfile, {
    action: "extensions.status",
    args: {},
    op: "st1",
  });
  assert.equal(st1.code, 0, JSON.stringify(st1.data));
  const mgood = statusOut
    .parse(st1.data)
    .extensions.find((e) => e.name === "good.ext");
  assert.equal(mgood?.state, "loaded");
  assert.equal(mgood?.digest, msrc.pin);

  // Session over RPC is refused (owner-only handler gate).
  const st2 = await rpc(sessionProfile, {
    action: "extensions.status",
    args: {},
    op: "st2",
  });
  assert.notEqual(st2.code, 0);
  assert.match(JSON.stringify(st2.data), /operator required/);

  // The front-door group has no RPC path at all.
  const lst = await rpc(ownerProfile, {
    action: "extensions.list",
    args: {},
    op: "st3",
  });
  assert.notEqual(lst.code, 0);
  assert.match(JSON.stringify(lst.data), /unsupported/);

  // Disabling while the daemon runs does not change its loaded
  // catalogue; it takes effect at the next daemon start (D8).
  const dis = mlab.call("op", "extensions", "disable", "good.ext");
  assert.match(String(dis["note"]), /next daemon start/);
  const st3 = await rpc(ownerProfile, {
    action: "extensions.status",
    args: {},
    op: "st4",
  });
  assert.equal(st3.code, 0);
  assert.equal(
    statusOut
      .parse(st3.data)
      .extensions.find((e) => e.name === "good.ext")?.state,
    "loaded",
  );
  assert.ok(mhome.length > 0);
});

// Pin38 LOW flag: pinned-form disable must actually evict the
// extension from every live surface — describe catalogue, MCP
// loadTools listing, and CLI parse. Seeded live through the front
// door (stage -> enable name@pin -> disable name@pin); the builtin
// -builtin: form gets the same three-surface treatment (external
// actions are not in the static MCP transport table, so the MCP
// surface is only meaningful for builtin tools like send).
test("pinned-form disable evicts describe/MCP/CLI surfaces (pin38)", () => {
  freshHome();
  const src = sourceDir();
  const { call, run, issue, args } = lab("standalone");
  issue("a", "pi:x");
  issue("b", "agy:y");
  const described = (p: string) => describedCatalogue.parse(call(p, "describe"));
  const mcpTools = () => {
    const reqs = [
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "fake", version: "1" },
        },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
    ];
    const m = spawnSync(process.execPath, args("a", "mcp"), {
      encoding: "utf8",
      input:
        reqs.map((v) => JSON.stringify({ ...v, jsonrpc: "2.0" })).join("\n") +
        "\n",
      timeout: 15000,
    });
    assert.equal(m.status, 0, m.stderr);
    const lines = z
      .array(mcpLine)
      .parse(m.stdout.trim().split("\n").map((s) => JSON.parse(s)));
    const result = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(lines.find((l) => l.id === 2)?.result);
    return result.tools.map((t) => t.name);
  };

  // External pinned-form: present everywhere, then evicted by
  // disable with the exact name@<sha256> target.
  call("op", "extensions", "stage", src.dir);
  call("op", "extensions", "enable", `good.ext@${src.pin}`);
  assert.equal(call("a", "good.ext.ping")["pong"], "standalone");
  assert.ok(
    described("a").actions.some((x) => x.action === "good.ext.ping"),
    "good.ext.ping missing from describe before disable",
  );
  const dis = call("op", "extensions", "disable", `good.ext@${src.pin}`);
  assert.equal(dis["enabled"], false);
  assert.equal(dis["changed"], true);
  const refused = run("a", ["good.ext.ping"], 2);
  assert.match(
    JSON.stringify(refused),
    /unsupported operation or disabled profile/,
  );
  assert.ok(
    !described("a").actions.some((x) => x.action === "good.ext.ping"),
    "good.ext.ping still in describe after pinned disable",
  );

  // Builtin -builtin: form: describe catalogue, MCP loadTools and
  // CLI parse all lose the messaging actions.
  assert.ok(
    described("a").actions.some(
      (x) => x.action === "send" && x.tool === "send",
    ),
    "send missing from describe before builtin disable",
  );
  assert.ok(mcpTools().includes("send"), "send missing from MCP tools");
  call("op", "extensions", "disable", "builtin:messaging");
  const after = described("a");
  assert.ok(!(after.builtins ?? []).includes("builtin:messaging"));
  assert.ok(
    !after.actions.some((x) => x.action === "send" || x.action === "inbox"),
  );
  assert.ok(!mcpTools().includes("send"), "send still in MCP tools");
  const sendRefused = run("a", ["send", "@b", "hi"], 2);
  assert.match(
    JSON.stringify(sendRefused),
    /unsupported operation or disabled profile/,
  );
});

// Tier2#5: concurrent operator settings edits (disable one pin +
// enable another) must not silently revert each other. The whole
// read-modify-write runs under dirLock(home) in
// updateSettingsEntries; launched truly concurrently per round,
// both changes must survive in the final file (or a clean refusal
// — never a silent revert of an accepted write).
test("settings RMW race: concurrent disable+enable both survive", async () => {
  const home = freshHome();
  const { args, issue } = lab("standalone");
  issue("a", "pi:x");
  const settings = () =>
    z
      .object({ extensions: z.array(z.string()) })
      .parse(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")))
      .extensions;
  const cliAsync = (p: string, ...a: string[]) =>
    new Promise<{ code: number | null; err: string }>((resolvePromise, reject) => {
      const ch = spawn(process.execPath, args(p, ...a), { stdio: "pipe" });
      let err = "";
      ch.stderr.on("data", (d) => (err += d));
      ch.on("error", reject);
      ch.on("close", (code) => resolvePromise({ code, err }));
    });
  for (let round = 0; round < 6; round++) {
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ extensions: ["+builtin:usage", "-builtin:views"] }),
      { mode: 0o600 },
    );
    const [r1, r2] = await Promise.all([
      cliAsync("op", "extensions", "disable", "builtin:usage"),
      cliAsync("op", "extensions", "enable", "builtin:views"),
    ]);
    assert.equal(r1.code, 0, r1.err);
    assert.equal(r2.code, 0, r2.err);
    const after = settings();
    assert.ok(
      after.includes("-builtin:usage"),
      `round ${round}: disable silently reverted: ${after}`,
    );
    assert.ok(
      after.includes("+builtin:views"),
      `round ${round}: enable silently reverted: ${after}`,
    );
    assert.equal(after.length, 2, `round ${round}: ${after}`);
  }
});
