import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lab, ready } from "./util.ts";

// Task 5.3 verify: `-builtin:usage` dual-mode test. With the builtin
// disabled by writer settings, usage commands are refused as
// unsupported in both modes while kernel and other builtin commands
// keep working. The staged home is inherited by every spawned CLI
// and daemon worker via the environment.
const home = realpathSync(mkdtempSync(join(tmpdir(), "ext-usage-")));
chmodSync(home, 0o700);
writeFileSync(
  join(home, "settings.json"),
  JSON.stringify({ extensions: ["-builtin:usage"] }),
  { mode: 0o600 },
);
process.env["AGENT_BUS_TS_HOME"] = home;

async function exercise(t: TestContext, mode: string) {
  const { child, call, run, issue } = lab(mode);
  if (mode === "managed") {
    const d = child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  issue("a", "pi:x");
  issue("b", "claude:y");

  // Disabled builtin: refused before any handler runs. Standalone
  // refuses at parse against the loaded registry; managed refuses
  // at the relay, whose queried writer catalogue omits it (F2/H3).
  const refused =
    mode === "managed"
      ? /unknown command/
      : /unsupported operation or disabled profile/;
  const summary = run("a", ["usage", "summary"], 2);
  assert.match(JSON.stringify(summary), refused);
  const report = run("a", ["usage", "report", "--spawn", "1"], 2);
  assert.match(JSON.stringify(report), refused);

  // Kernel commands still work.
  const peers = call("a", "peers");
  assert.ok(Array.isArray(peers["peers"]), "peers read works");

  // Another builtin (messaging) still works end to end.
  const sent = call("a", "send", "@b", "still-works", "--op", "ext-usage-1");
  assert.equal(typeof sent["id"], "string");
  const inbox = call("b", "inbox");
  assert.match(JSON.stringify(inbox), /still-works/);
}

test("-builtin:usage refused, others work, standalone", async (t) => {
  await exercise(t, "standalone");
});

test("-builtin:usage refused, others work, managed", async (t) => {
  await exercise(t, "managed");
});
