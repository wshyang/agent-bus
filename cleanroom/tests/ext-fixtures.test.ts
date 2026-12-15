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
// loader or invoke refusal (factory throw, handler throw,
// thenable result -- since sol-HIGH a REAL async handler whose
// rejection the loader must observe; src/ext/load.ts classifyThen
// refuses any thenable inside the transaction), bad apiVersion,
// worker host, bogus manifest digest, digest mutation after enable
// (standalone test below), external gate (factory), handler gate
// registration (the spec's true builtin gate-throw clause is
// covered inline by builtin:testgate in ext-events.test.ts),
// duplicate action (self-duplicate), send shadowing (builtin
// owner unaffected), project-local dir (never pinned -> absent
// from the load report), missing staged copy (pinned, not staged).

const sha = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const fixturesRoot = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixtureDir = (name: string) => join(fixturesRoot, name);
const pinOf = (name: string) =>
  sha(readFileSync(join(fixtureDir(name), "extension.json")));

// Manifest-valid fixtures stage through the front door; the rest
// cannot pass front-door validation (bad apiVersion, worker host,
// bogus digest) and are placed in the staged layout by hand,
// exactly as a hostile or stale staged copy would look.
const STAGED_VIA_CLI = [
  "ext-hello",
  "ext-factory-throw",
  "ext-handler-throw",
  "ext-async-handler",
  "ext-handler-gate-register",
  "ext-external-gate",
  "ext-duplicate-action",
  "ext-send-shadow",
];
const MANUAL = ["ext-bad-version", "ext-worker-host", "ext-bogus-digest"];
const PROJECT_LOCAL = "ext-project-local";
const MISSING_STAGED = "ext-missing-staged";

const SKIPPED: readonly (readonly [string, RegExp])[] = [
  ["ext-factory-throw", /factory boom fixture/],
  ["ext-bad-version", /apiVersion 2/],
  ["ext-worker-host", /worker host reserved/],
  ["ext-bogus-digest", /digest mismatch/],
  ["ext-external-gate", /builtin-only/],
  ["ext-duplicate-action", /duplicate action/],
  ["ext-send-shadow", /external action must be prefixed ext-send-shadow/],
  ["ext-missing-staged", /missing or unsafe/],
];
const LOADED = [
  "ext-hello",
  "ext-handler-throw",
  "ext-async-handler",
  "ext-handler-gate-register",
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
  // into the operator home and NEVER settings-pinned, so discovery
  // must not find it at all (absent from the load report).
  cpSync(fixtureDir(PROJECT_LOCAL), join(dir, PROJECT_LOCAL), {
    recursive: true,
  });

  // Stage the valid-manifest fixtures through the front door and
  // confirm the staged pin is the manifest-byte digest.
  for (const name of STAGED_VIA_CLI) {
    const staged = call("op", "extensions", "stage", fixtureDir(name));
    assert.equal(staged["name"], name);
    assert.equal(staged["digest"], pinOf(name));
    assert.equal(
      call("op", "extensions", "enable", `${name}@${pinOf(name)}`)[
        "enabled"
      ],
      true,
    );
  }
  // Hand-place the invalid-manifest fixtures, then pin everything
  // not already enabled by appending to settings.json directly.
  for (const name of MANUAL) manualStage(home, name);
  const settings = z
    .object({ extensions: z.array(z.string()) })
    .parse(
      JSON.parse(readFileSync(join(home, "settings.json"), "utf8")),
    );
  // ext-missing-staged is pinned here but deliberately never
  // staged into the operator home (the missing-staged-copy case);
  // ext-project-local is intentionally NOT pinned.
  for (const name of [...MANUAL, MISSING_STAGED])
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
  // Project-local clause (extension-framework spec): a copy that
  // only exists under the project dir, unpinned and unstaged, is
  // simply absent from the load report -- not skipped, not loaded.
  assert.ok(
    !byName.has(PROJECT_LOCAL),
    `${PROJECT_LOCAL} must be absent from the load report`,
  );
  // Send-shadowing clause (command-registry spec): the skipped
  // ext-send-shadow must not disturb the earlier builtin owner;
  // the real builtin `send` still works in both modes.
  assert.equal(
    typeof call("a", "send", "@b", "send-shadow-clause")["id"],
    "string",
  );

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
  // Slice A: a raw handler throw is NAMED at the loader wrapper
  // (code 2 `extension fault: <name>`, original message not
  // leaked); loader-wrapper faults (thenable result,
  // builtin-only gate) keep their message at code 2; ctx.fail
  // with an out-of-wire-range code (99999/negative) normalizes
  // to code 2 at the reply seam — the managed daemon survives
  // (proven by the commands after this loop).
  const faults: readonly (readonly [string[], number, RegExp])[] = [
    [["ext-handler-throw.boom"], 2, /extension fault: ext-handler-throw/],
    [["ext-handler-throw.failbig"], 2, /range boom/],
    [["ext-handler-throw.failneg"], 2, /range boom/],
    [["ext-async-handler.ping"], 2, /returned a promise/],
    [["ext-handler-gate-register.ping"], 2, /builtin-only/],
  ];
  for (const [argv, exit, reason] of faults) {
    const r = run("a", argv, exit);
    assert.match(JSON.stringify(r), reason, argv.join(" "));
  }
  // sol-HIGH async containment (both modes): the faults loop got
  // the printed exit-2 refusal above, proving the process/worker
  // survived the real async handler's rejection. The fixture's
  // delayed retained-callback send must not leak, and the next
  // command succeeds.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    JSON.stringify(call("b", "ext-hello.inbox")).includes(
      "retained-callback leak",
    ),
    false,
  );
  const again = String(
    call("a", "ext-hello.send", "pi:b", "after-async")["id"],
  );
  assert.ok(again.length > 0);
  assert.match(
    JSON.stringify(call("b", "ext-hello.inbox")),
    /after-async/,
  );

  // Skipped extensions expose no action at all. For
  // ext-send-shadow this includes its own legitimately-prefixed
  // ping, registered before the refused `send` (whole extension
  // dropped, other registrations absent).
  for (const argv of [
    ["ext-factory-throw.ping"],
    ["ext-duplicate-action.ping"],
    ["ext-send-shadow.ping"],
    ["ext-project-local.ping"],
    ["ext-missing-staged.ping"],
    ["ext-bogus-digest.ping"],
  ]) {
    const r = run("a", argv, 2);
    assert.match(JSON.stringify(r), /error/, argv.join(" "));
  }
}

// Digest-mismatch provenance clause (extension-framework spec):
// a staged fixture that was enabled and working, then has one
// byte flipped in its staged main.ts, is skipped on the NEXT load.
// Standalone only: each CLI invocation is a fresh load, which is
// the "next load" the clause names (managed mode defers extension
// changes to the next daemon generation, same loader path).
test("ext digest mutation after enable skips next load (standalone)", async () => {
  const home = freshHome();
  const { call, run, issue } = lab("standalone");
  const staged = call("op", "extensions", "stage", fixtureDir("ext-hello"));
  assert.equal(staged["name"], "ext-hello");
  assert.equal(staged["digest"], pinOf("ext-hello"));
  assert.equal(
    call("op", "extensions", "enable", `ext-hello@${pinOf("ext-hello")}`)[
      "enabled"
    ],
    true,
  );
  issue("a", "pi:a");
  assert.equal(call("a", "ext-hello.note", "before-flip")["saved"], true);

  // Flip exactly one byte in the staged copy (last byte), keeping
  // the manifest -- and therefore the settings pin -- untouched,
  // and restore the staged modes so only the digest check trips.
  const stagedDir = join(home, "extensions", "ext-hello", pinOf("ext-hello"));
  const stagedFile = join(stagedDir, "main.ts");
  chmodSync(stagedDir, 0o700);
  chmodSync(stagedFile, 0o600);
  const bytes = readFileSync(stagedFile);
  bytes[bytes.length - 1] = bytes[bytes.length - 1] === 10 ? 32 : 10;
  writeFileSync(stagedFile, bytes);
  chmodSync(stagedFile, 0o400);
  chmodSync(stagedDir, 0o500);

  const status: Status = statusOut.parse(call("op", "extensions", "status"));
  const entry = status.extensions.find((e) => e.name === "ext-hello");
  assert.ok(entry, "no load entry for ext-hello after flip");
  assert.equal(entry.state, "skipped", entry.reason ?? "");
  assert.match(entry.reason ?? "", /digest mismatch/);
  const r = run("a", ["ext-hello.note", "after-flip"], 2);
  assert.match(JSON.stringify(r), /error/);
});

test("ext fixtures in standalone mode", async (t) => {
  await scenario(t, "standalone");
});

test("ext fixtures in managed mode", async (t) => {
  await scenario(t, "managed");
});
