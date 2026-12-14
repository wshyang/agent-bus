import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lab, ready, cli } from "./util.ts";
import { credentials } from "../src/storage.ts";
import { rpc } from "../src/wire.ts";

// Task 5.11: on-disk external fixtures under tests/fixtures/ext-*/.
// ext-hello is the happy path (own-state write/read, mail send/read)
// exercised in both modes; the ext-* failing fixtures each trip one
// loader or invoke refusal (factory throw, handler throw, async
// handler, bad apiVersion, worker host, digest mismatch, gate
// throw, external gate, action shadowing, project-local dir).

const sha = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const fixturesRoot = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixtureDir = (name: string) => join(fixturesRoot, name);
const pinOf = (name: string) =>
  sha(readFileSync(join(fixtureDir(name), "extension.json")));

// Manifest-valid fixtures stage through the front door; the rest
// cannot pass front-door validation (bad apiVersion, worker host,
// digest mismatch) and are placed in the staged layout by hand,
// exactly as a hostile or stale staged copy would look.
const STAGED_VIA_CLI = [
  "ext-hello",
  "ext-factory-throw",
  "ext-handler-throw",
  "ext-async-handler",
  "ext-gate-throw",
  "ext-external-gate",
  "ext-shadow",
];
const MANUAL = ["ext-bad-version", "ext-worker-host", "ext-digest-mismatch"];
const PROJECT_LOCAL = "ext-project-local";

const SKIPPED: readonly (readonly [string, RegExp])[] = [
  ["ext-factory-throw", /factory boom fixture/],
  ["ext-bad-version", /apiVersion 2/],
  ["ext-worker-host", /worker host reserved/],
  ["ext-digest-mismatch", /digest mismatch/],
  ["ext-external-gate", /builtin-only/],
  ["ext-shadow", /duplicate action/],
  ["ext-project-local", /missing or unsafe/],
];
const LOADED = [
  "ext-hello",
  "ext-handler-throw",
  "ext-async-handler",
  "ext-gate-throw",
];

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
type Status = z.infer<typeof statusOut>;

function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ext511-home-")));
  chmodSync(home, 0o700);
  process.env["AGENT_BUS_TS_HOME"] = home;
  return home;
}

// Place a fixture into the staged layout by hand: 0400 files under
// a 0500 dir at the manifest-byte pin, bypassing front-door checks.
function manualStage(home: string, name: string): void {
  const pin = pinOf(name);
  const base = join(home, "extensions", name);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dest = join(base, pin);
  mkdirSync(dest, { mode: 0o700 });
  for (const f of ["extension.json", "main.ts"])
    writeFileSync(join(dest, f), readFileSync(join(fixtureDir(name), f)), {
      mode: 0o400,
      flag: "wx",
    });
  chmodSync(dest, 0o500);
}

async function scenario(
  t: TestContext,
  mode: "standalone" | "managed",
): Promise<void> {
  const home = freshHome();
  const { call, run, issue, child, dir, root } = lab(mode);

  // Project-local fixture: copied only under the project dir, never
  // into the operator home, so discovery must not find it.
  cpSync(fixtureDir(PROJECT_LOCAL), join(dir, PROJECT_LOCAL), {
    recursive: true,
  });

  // Stage the valid-manifest fixtures through the front door and
  // confirm the staged pin is the manifest-byte digest.
  for (const name of STAGED_VIA_CLI) {
    const staged = call("op", "extensions", "stage", fixtureDir(name));
    assert.equal(staged["name"], name);
    assert.equal(staged["digest"], pinOf(name));
    assert.equal(call("op", "extensions", "enable", name)["enabled"], true);
  }
  // Hand-place the invalid-manifest fixtures, then pin everything
  // not already enabled by appending to settings.json directly.
  for (const name of MANUAL) manualStage(home, name);
  const settings = z
    .object({ extensions: z.array(z.string()) })
    .parse(
      JSON.parse(readFileSync(join(home, "settings.json"), "utf8")),
    );
  for (const name of [...MANUAL, PROJECT_LOCAL])
    settings.extensions.push(`${name}@${pinOf(name)}`);
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings), {
    mode: 0o600,
  });

  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:a");
  issue("b", "pi:b");

  const status: Status =
    mode === "standalone"
      ? statusOut.parse(call("op", "extensions", "status"))
      : statusOut.parse(
          (
            await rpc(
              credentials(root, join(dir, "op"), realpathSync(cli)),
              {
                action: "extensions.status",
                args: {},
                op: `fix511-${mode}`,
              },
            )
          ).data,
        );
  const byName = new Map(status.extensions.map((e) => [e.name, e]));
  for (const [name, reason] of SKIPPED) {
    const entry = byName.get(name);
    assert.ok(entry, `no load entry for ${name}`);
    assert.equal(entry.state, "skipped", `${name}: ${entry.reason ?? ""}`);
    assert.match(entry.reason ?? "", reason, name);
  }
  for (const name of LOADED) {
    const entry = byName.get(name);
    assert.ok(entry, `no load entry for ${name}`);
    assert.equal(entry.state, "loaded", `${name}: ${entry.reason ?? ""}`);
    assert.equal(entry.digest, pinOf(name));
  }

  // ext-hello happy path: own-state write by a, read back by b (the
  // slice is per-extension, not per-session), mail a -> b delivered.
  assert.equal(
    call("a", "ext-hello.note", "hello-fixture-511")["saved"],
    true,
  );
  assert.deepEqual(call("b", "ext-hello.read")["note"], {
    text: "hello-fixture-511",
  });
  const sent = call("a", "ext-hello.send", "pi:b", "mail-body-511");
  assert.equal(typeof sent["id"], "string");
  assert.equal(sent["recipients"], 1);
  assert.match(
    JSON.stringify(call("b", "ext-hello.inbox")),
    /mail-body-511/,
  );

  // Failing handlers load but fault at invoke, storing nothing.
  // A raw handler throw is sanitized by the kernel error mapping
  // (code 1, no internal message leak); loader-wrapper faults
  // (thenable result, builtin-only gate) are Faults keeping their
  // message at code 2.
  const faults: readonly (readonly [string[], number, RegExp])[] = [
    [["ext-handler-throw.boom"], 1, /local service unavailable/],
    [["ext-async-handler.ping"], 2, /returned a promise/],
    [["ext-gate-throw.ping"], 2, /builtin-only/],
  ];
  for (const [argv, exit, reason] of faults) {
    const r = run("a", argv, exit);
    assert.match(JSON.stringify(r), reason, argv.join(" "));
  }
  // Skipped extensions expose no action at all.
  for (const argv of [
    ["ext-factory-throw.ping"],
    ["ext-shadow.ping"],
    ["ext-project-local.ping"],
  ]) {
    const r = run("a", argv, 2);
    assert.match(JSON.stringify(r), /error/, argv.join(" "));
  }
}

test("ext fixtures in standalone mode", async (t) => {
  await scenario(t, "standalone");
});

test("ext fixtures in managed mode", async (t) => {
  await scenario(t, "managed");
});
