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
import { hash, key } from "../src/common.ts";
import { forms } from "../src/commands.ts";
import { registry } from "../src/registry.ts";
import { service } from "../src/service.ts";
import { open } from "../src/storage.ts";
import { loadExtensions, type LoadReport } from "../src/ext/load.ts";
import type { ExtensionApi } from "../src/ext/api.ts";
import { lab, val } from "./util.ts";

// Task 5.3 loader unit tests: one staged operator home exercising
// settings toggles, digest pins, manifest checks (apiVersion, host,
// kind/capability), factory failure isolation, missing requirements,
// unpinned entries, staged registration and registry freeze. Runs in
// its own process: the loader installs and freezes the singleton.

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NL = String.fromCharCode(10);

function stage(
  home: string,
  name: string,
  manifestExtra: Record<string, unknown>,
  files: Record<string, string>,
  tamperFile?: string,
): string {
  const manifest = {
    name,
    version: "0.1.0",
    apiVersion: 1,
    kind: "external",
    host: "inproc",
    entry: "main.ts",
    capabilities: ["peers.read"],
    ...manifestExtra,
    files: Object.fromEntries(
      Object.entries(files).map(([p, c]) => [p, sha(c)]),
    ),
  };
  const raw = JSON.stringify(manifest);
  const pin = sha(raw);
  const dir = join(home, "extensions", name, pin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), raw, { mode: 0o400 });
  for (const [p, c] of Object.entries(files))
    writeFileSync(join(dir, p), p === tamperFile ? c + "x" : c, {
      mode: 0o400,
    });
  chmodSync(dir, 0o500);
  return pin;
}

const GOOD = [
  "export default (api) => {",
  "  globalThis.__extApi = api;",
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

const THROWER = [
  "export default (api) => {",
  "  api.registerCommand({",
  '    action: "thrower.ext.boom",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "full" },',
  "    handler: () => ({ ok: true }),",
  "  });",
  '  throw new Error("factory boom");',
  "};",
  "",
].join(NL);

// Ticket 40 / task 6.1: an external factory declaring adapter (or
// view) scope widens beyond the kernel+builtin set; the loader
// must refuse it at load. Equal (good.ext: owner+session full) and
// narrower (owner read-form only, narrow.ext) registrations load.
const WIDENER = [
  "export default (api) => {",
  "  api.registerCommand({",
  '    action: "widener.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "full", adapter: "full" },',
  "    handler: () => ({ ok: true }),",
  "  });",
  "};",
  "",
].join(NL);

const NARROW = [
  "export default (api) => {",
  "  api.registerCommand({",
  '    action: "narrow.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "read-form" },',
  "    handler: () => ({ ok: true }),",
  "  });",
  "};",
  "",
].join(NL);

// Tier2 HIGH 1: retains its def so the test can mutate
// def.scopes after load; the published scopes must be an
// immutable loader-owned snapshot, unaffected by that mutation.
const MUTATER = [
  "export default (api) => {",
  "  const def = {",
  '    action: "mutate.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "full", session: "full" },',
  "    handler: () => ({ ok: true }),",
  "  };",
  "  globalThis.__extDef = def;",
  "  api.registerCommand(def);",
  "};",
  "",
].join(NL);

const GATER = [
  "export default (api) => {",
  '  api.gate("mail.before_send", () => ({ allow: true }));',
  "};",
  "",
].join(NL);

const NEEDMISSING = [
  "export default (api) => {",
  "  api.registerCommand({",
  '    action: "needmissing.ext.ping",',
  "    args: api.z.strictObject({}),",
  "    positional: [],",
  '    access: "read",',
  "    modes: { standalone: true, managed: true },",
  '    scopes: { owner: "full" },',
  "    handler: () => ({ ok: true }),",
  "  });",
  "};",
  "",
].join(NL);

test("loader settings, checks, isolation and freeze", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extload-")));
  chmodSync(home, 0o700);
  const pins = {
    good: stage(home, "good.ext", {}, { "main.ts": GOOD }),
    badver: stage(home, "badver.ext", { apiVersion: 2 }, { "main.ts": GOOD }),
    worker: stage(home, "worker.ext", { host: "worker" }, { "main.ts": GOOD }),
    thrower: stage(home, "thrower.ext", {}, { "main.ts": THROWER }),
    tamper: stage(home, "tamper.ext", {}, { "main.ts": GOOD }, "main.ts"),
    needmissing: stage(
      home,
      "needmissing.ext",
      { requires: ["nope.ext"] },
      { "main.ts": NEEDMISSING },
    ),
    gater: stage(home, "gater.ext", {}, { "main.ts": GATER }),
    widener: stage(home, "widener.ext", {}, { "main.ts": WIDENER }),
    narrow: stage(home, "narrow.ext", {}, { "main.ts": NARROW }),
    mutate: stage(home, "mutate.ext", {}, { "main.ts": MUTATER }),
  };
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      extensions: [
        "-builtin:usage",
        "-builtin:nope",
        `good.ext@${pins.good}`,
        `badver.ext@${pins.badver}`,
        `worker.ext@${pins.worker}`,
        `thrower.ext@${pins.thrower}`,
        `tamper.ext@${pins.tamper}`,
        `needmissing.ext@${pins.needmissing}`,
        `gater.ext@${pins.gater}`,
        `widener.ext@${pins.widener}`,
        `narrow.ext@${pins.narrow}`,
        `mutate.ext@${pins.mutate}`,
        "unpinned.ext",
      ],
    }),
    { mode: 0o600 },
  );

  const report: LoadReport = await loadExtensions("standalone", home);
  const byName = new Map(report.entries.map((e) => [e.name, e]));
  const reason = (n: string) => {
    const e = byName.get(n);
    assert.ok(e, `no load entry for ${n}`);
    return e.reason ?? "";
  };
  const state = (n: string) => {
    const e = byName.get(n);
    assert.ok(e, `no load entry for ${n}`);
    return e.state;
  };

  // Settings toggles and unknown names.
  assert.equal(state("builtin:usage"), "disabled");
  assert.match(reason("builtin:usage"), /disabled by settings/);
  assert.equal(state("builtin:messaging"), "loaded");
  assert.equal(state("builtin:nope"), "skipped");
  assert.match(reason("builtin:nope"), /unknown builtin/);

  // Manifest and staging checks skip only their own extension.
  assert.equal(state("badver.ext"), "skipped");
  assert.match(reason("badver.ext"), /apiVersion 2/);
  assert.equal(state("worker.ext"), "skipped");
  assert.match(reason("worker.ext"), /worker host reserved/);
  assert.equal(state("tamper.ext"), "skipped");
  assert.match(reason("tamper.ext"), /digest mismatch/);
  assert.equal(state("unpinned.ext"), "skipped");
  assert.match(reason("unpinned.ext"), /unpinned/);
  assert.equal(state("gater.ext"), "skipped");
  assert.match(reason("gater.ext"), /builtin-only/);

  // Scope widening (6.1): adapter-scope registration refused at
  // load and dropped; narrower-than-default registration admitted
  // with exactly its declared ceiling.
  assert.equal(state("widener.ext"), "skipped");
  assert.match(reason("widener.ext"), /external scope widening refused: widener\.ext\.ping declares adapter scope/);
  assert.equal(registry.get("widener.ext.ping"), undefined);
  assert.equal(state("narrow.ext"), "loaded");
  assert.ok(registry.get("narrow.ext.ping"));
  assert.equal(registry.permitsScope("narrow.ext.ping", "owner", {}), true);
  assert.equal(registry.permitsScope("narrow.ext.ping", "session", {}), false);
  assert.equal(registry.permitsScope("narrow.ext.ping", "adapter", {}), false);

  // Post-validation mutation (6.1 tier2): published scopes are a
  // frozen loader-owned snapshot, so mutating the retained
  // def.scopes after load cannot widen dispatch grants (adapter
  // stays denied; owner/session grants unchanged).
  assert.equal(state("mutate.ext"), "loaded");
  const mutDef = z
    .custom<{ scopes: Record<string, string | undefined> }>(
      (v) => typeof v === "object" && v !== null,
    )
    .parse(Reflect.get(globalThis, "__extDef"));
  const published = registry.get("mutate.ext.ping")?.scopes;
  assert.ok(published);
  assert.equal(Object.isFrozen(published), true);
  assert.notEqual(published, mutDef.scopes);
  assert.deepEqual({ ...published }, { owner: "full", session: "full" });
  mutDef.scopes["adapter"] = "full";
  mutDef.scopes["view"] = "full";
  mutDef.scopes["owner"] = undefined;
  mutDef.scopes["session"] = "read-form";
  assert.deepEqual({ ...published }, { owner: "full", session: "full" });
  assert.equal(registry.permitsScope("mutate.ext.ping", "adapter", {}), false);
  assert.equal(registry.permitsScope("mutate.ext.ping", "view", {}), false);
  assert.equal(registry.permitsScope("mutate.ext.ping", "owner", {}), true);
  assert.equal(registry.permitsScope("mutate.ext.ping", "session", {}), true);
  assert.equal(registry.allowed("adapter").has("mutate.ext.ping"), false);
  assert.throws(() => {
    published["adapter"] = "full";
  }, TypeError);

  // Prototype pollution (tier2-2): the published snapshot must be
  // prototype-free, so grants polluted onto Object.prototype after
  // load cannot be seen by service.ts dispatch (scopes[who.kind])
  // or by registry queries. mutate.ext.ping's snapshot has no
  // adapter grant; narrow.ext.ping's has no session grant.
  const narrowPublished = registry.get("narrow.ext.ping")?.scopes;
  assert.ok(narrowPublished);
  assert.equal(Object.getPrototypeOf(published), null);
  assert.equal(Object.getPrototypeOf(narrowPublished), null);
  const { root: storeRoot, init: labInit } = lab();
  const rootTok = val(labInit, "root");
  const adapterTok = key();
  const sessionTok = key();
  const seed = open(storeRoot, rootTok, false);
  try {
    const insert = seed.db.prepare("INSERT INTO binding VALUES(?,?,?)");
    insert.run(
      hash(adapterTok),
      "protoadapter",
      JSON.stringify({
        project: "lab",
        principal: "protoadapter",
        kind: "adapter",
        session: "",
        inc: "",
        package: "",
        generation: "",
      }),
    );
    insert.run(
      hash(sessionTok),
      "protosess",
      JSON.stringify({
        project: "lab",
        principal: "protosess",
        kind: "session",
        session: "protosess",
        inc: "",
        package: "",
        generation: "",
      }),
    );
  } finally {
    seed.close();
  }
  const dispatch = (token: string, action: string, op: string) => {
    const s = open(storeRoot, rootTok, false);
    try {
      return service(
        s,
        { root: rootTok, token, cmd: { action, op, args: {} } },
        { scope: 5000, total: 50000 },
      );
    } finally {
      s.close();
    }
  };
  // Control (no pollution): both dispatches already denied.
  assert.match(
    JSON.stringify(dispatch(adapterTok, "mutate.ext.ping", "proto-ctl-a")),
    /adapter scope/,
  );
  assert.match(
    JSON.stringify(dispatch(sessionTok, "narrow.ext.ping", "proto-ctl-s")),
    /"denied"/,
  );
  try {
    Reflect.set(Object.prototype, "adapter", "full");
    Reflect.set(Object.prototype, "session", "full");
    assert.equal(published["adapter"], undefined);
    assert.equal(narrowPublished["session"], undefined);
    assert.equal(registry.permitsScope("mutate.ext.ping", "adapter", {}), false);
    assert.equal(registry.permitsScope("narrow.ext.ping", "session", {}), false);
    assert.equal(registry.allowed("adapter").has("mutate.ext.ping"), false);
    assert.equal(registry.allowed("session").has("narrow.ext.ping"), false);
    assert.match(
      JSON.stringify(dispatch(adapterTok, "mutate.ext.ping", "proto-adapter")),
      /adapter scope/,
    );
    assert.match(
      JSON.stringify(dispatch(sessionTok, "narrow.ext.ping", "proto-session")),
      /"denied"/,
    );
  } finally {
    Reflect.deleteProperty(Object.prototype, "adapter");
    Reflect.deleteProperty(Object.prototype, "session");
  }
  assert.equal(registry.permitsScope("mutate.ext.ping", "adapter", {}), false);

  // Factory failure drops its staged registrations; dependents skip.
  assert.equal(state("thrower.ext"), "skipped");
  assert.match(reason("thrower.ext"), /factory boom/);
  assert.equal(registry.get("thrower.ext.boom"), undefined);
  assert.equal(state("needmissing.ext"), "skipped");
  assert.match(reason("needmissing.ext"), /missing requirement: nope\.ext/);

  // The good external loaded with its digest and capabilities.
  assert.equal(state("good.ext"), "loaded");
  const good = byName.get("good.ext");
  assert.ok(good);
  assert.equal(good.digest, pins.good);
  assert.equal(good.apiVersion, 1);
  assert.deepEqual(good.capabilities, ["peers.read"]);
  assert.equal(registry.get("good.ext.ping")?.owner, "good.ext");

  // Disabled builtin is absent from the registry and derived forms;
  // kernel commands remain.
  assert.equal(registry.get("usage.summary"), undefined);
  assert.equal(registry.get("usage.report"), undefined);
  assert.ok(!("usage.summary" in forms));
  assert.ok("good.ext.ping" in forms);
  assert.ok(registry.get("peers"), "kernel peers def present");

  // Registration after the factory settles is refused and changes
  // nothing.
  const captured: unknown = Reflect.get(globalThis, "__extApi");
  const api = z
    .custom<ExtensionApi>((v) => typeof v === "object" && v !== null)
    .parse(captured);
  assert.throws(
    () =>
      api.registerCommand({
        action: "good.ext.late",
        args: api.z.strictObject({}),
        positional: [],
        access: "read",
        modes: { standalone: true, managed: true },
        scopes: { owner: "full" },
        handler: () => ({ late: true }),
      }),
    /late registration refused/,
  );
  assert.equal(registry.get("good.ext.late"), undefined);

  // The registry is frozen: a second load returns the cached report.
  const again: LoadReport = await loadExtensions("standalone", home);
  assert.equal(again, report);
});
