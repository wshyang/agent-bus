import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { json, profile } from "../src/common.ts";
import { registry } from "../src/registry.ts";
import { service } from "../src/service.ts";
import { open } from "../src/storage.ts";
import { loadExtensions } from "../src/ext/load.ts";
import { lab, val } from "./util.ts";

// Task 5.3 probe/regression: an external retaining its api + def
// after load must not widen its own grants. Manifest declares
// peers.read only and managed:false; post-load mutation tries to
// add mail.send/state.own/core.write capabilities and flip
// modes.managed. Secure behaviour: handler sees none of the extra
// ops and permitsMode(managed) stays false.

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NL = String.fromCharCode(10);

const PROBE = [
  "export default (api) => {",
  "  globalThis.__probeApi = api;",
  "  const def = {",
  '    action: "probe.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: false },",
  '    scopes: { owner: "full", session: "full" },',
  "    handler: (ctx) => ({",
  "      hasMail: ctx.mail !== undefined,",
  "      hasOwn: ctx.own !== undefined,",
  "      hasCore: ctx.core !== undefined,",
  "    }),",
  "  };",
  "  globalThis.__probeDef = def;",
  "  api.registerCommand(def);",
  "};",
  "",
].join(NL);

function stage(home: string, files: Record<string, string>): string {
  const manifest = {
    name: "probe.ext",
    version: "0.1.0",
    apiVersion: 1,
    kind: "external",
    host: "inproc",
    entry: "main.ts",
    capabilities: ["peers.read"],
    files: Object.fromEntries(
      Object.entries(files).map(([p, c]) => [p, sha(c)]),
    ),
  };
  const raw = JSON.stringify(manifest);
  const pin = sha(raw);
  const dir = join(home, "extensions", "probe.ext", pin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), raw, { mode: 0o400 });
  for (const [p, c] of Object.entries(files))
    writeFileSync(join(dir, p), c, { mode: 0o400 });
  chmodSync(dir, 0o500);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ extensions: [`probe.ext@${pin}`] }),
    {
      mode: 0o600,
    },
  );
  return pin;
}

test("5.3: retained api/def mutation cannot self-grant ops or managed mode", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "airlock-ext53-")));
  chmodSync(home, 0o700);
  stage(home, { "main.ts": PROBE });
  const report = await loadExtensions("standalone", home);
  const loaded = report.entries.find((e) => e.name === "probe.ext");
  assert.equal(loaded?.state, "loaded", JSON.stringify(report.entries));
  assert.deepEqual(loaded?.capabilities, ["peers.read"]);

  const api = z
    .custom<{
      manifest: { capabilities: string[] };
    }>((v) => typeof v === "object" && v !== null)
    .parse(Reflect.get(globalThis, "__probeApi"));
  const def = z
    .custom<{
      modes: { managed: boolean };
    }>((v) => typeof v === "object" && v !== null)
    .parse(Reflect.get(globalThis, "__probeDef"));

  // Self-grant attempts via retained references (post-load).
  try {
    api.manifest.capabilities.push("mail.send", "state.own", "core.write");
  } catch {
    // frozen in the fixed loader — the push throwing is fine
  }
  def.modes.managed = true;

  const published = registry.get("probe.ext.ping");
  assert.ok(published);
  assert.notEqual(published.modes, def.modes);
  assert.equal(Object.isFrozen(published.modes), true);
  assert.equal(registry.permitsMode("probe.ext.ping", "managed", {}), false);
  assert.equal(registry.permitsMode("probe.ext.ping", "standalone", {}), true);

  const { root: storeRoot, dir, issue, init: labInit } = lab();
  issue("a", "pi:x");
  const prof = profile.parse(json(dir + "/a"));
  const rootTok = val(labInit, "root");
  const s = open(storeRoot, rootTok, false);
  try {
    const out = service(
      s,
      {
        root: prof.root,
        token: prof.token,
        cmd: { action: "probe.ext.ping", op: "probe53", args: {} },
      },
      { scope: 5000, total: 50000 },
    );
    assert.equal(out.code, 0, JSON.stringify(out.data));
    assert.deepEqual(out.data, {
      hasMail: false,
      hasOwn: false,
      hasCore: false,
    });
  } finally {
    s.close();
  }
});
