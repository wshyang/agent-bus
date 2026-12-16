import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { lab, parse, ready } from "./util.ts";
import { command, owner } from "../src/common.ts";
import type { Clock } from "../src/clock.ts";
import { empty, identity, peer } from "../src/domain.ts";
import { hub } from "../src/hub.ts";
import { observe } from "../src/observation.ts";
import {
  HARNESS_PROFILES,
  checkHarnessVersion,
  evaluatePromotion,
  harnessStatusSummary,
  isVerifiedVersion,
  promoteHarness,
  readHarnessState,
  revertHarness,
} from "../src/harness.ts";
import { claude } from "../adapters/claude/decoder.ts";
import { opencode } from "../adapters/opencode/decoder.ts";
import { excerpt } from "../adapters/sdk/safe.ts";

function freshHome(extensions: string[]): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-home-")));
  chmodSync(home, 0o700);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ extensions }),
    { mode: 0o600 },
  );
  return home;
}

function makePeer(id: string) {
  const pid = String(process.pid);
  return peer.parse({
    id,
    alias: id.replace(":", "-"),
    source: "",
    grant: "",
    observation: "obs1",
    adapter: "gen1",
    inc: "inc-" + id.replace(":", "-"),
    pid,
    start: owner(pid),
    role: "dev",
    vendor: id.split(":")[0] ?? "pi",
    seen: Date.now(),
    stopped: 0,
    paused: false,
    busy: false,
    listen: true,
    nested: false,
    block: [],
    allow: null,
    trust: [],
    deny: [],
    model: "",
    desired: "",
    generation: 0,
    hold: false,
  });
}

test("6.2 version rule: exact match or newer patch in same minor; new minor rejected", () => {
  assert.equal(isVerifiedVersion("1.10.0", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("1.10.5", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("v1.10.1", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("1.9.9", ["1.10.0"]), false);
  assert.equal(isVerifiedVersion("1.11.0", ["1.10.0"]), false);
  assert.equal(isVerifiedVersion("2.1.348", ["2.1.348"]), true);
  assert.equal(isVerifiedVersion("2.1.347", ["2.1.348"]), false);
  assert.equal(isVerifiedVersion("2.2.0", ["2.1.348"]), false);
});

test("6.2 & 6.6 independent gating, agy promotion refusal, missing managed evidence", () => {
  const s = empty();
  const piPeer = makePeer("pi:one");
  const agyPeer = makePeer("agy:one");
  s.peers.push(piPeer, agyPeer);

  // agy promotion MUST be refused with unverified-host reason (task 6.6)
  const agyEval = evaluatePromotion("agy", "1.5.31");
  assert.equal(agyEval.ok, false);
  if (!agyEval.ok) assert.match(agyEval.reason, /unverified host: agy/);
  assert.throws(
    () => promoteHarness(s, "agy", "1.5.31"),
    /unverified host: agy/,
  );
  assert.equal(readHarnessState(s).agy.rollout, "hold");

  // opencode promotion succeeds for verified 2.5.1 (ticket 27 captured)
  const ocEval = evaluatePromotion("opencode", "2.5.1");
  assert.equal(ocEval.ok, true);

  // Missing managed-mode evidence blocks promotion (spec scenario)
  const noManagedProfile = {
    ...HARNESS_PROFILES.pi,
    acceptance: { ...HARNESS_PROFILES.pi.acceptance, managedPass: null },
  };
  const missingManaged = evaluatePromotion("pi", "1.10.0", noManagedProfile);
  assert.equal(missingManaged.ok, false);
  if (!missingManaged.ok)
    assert.match(missingManaged.reason, /missing managed-mode evidence/);

  // Promote pi to canary while agy stays at hold (independent gating)
  promoteHarness(s, "pi", "1.10.0");
  assert.equal(readHarnessState(s).pi.rollout, "canary");
  assert.equal(readHarnessState(s).agy.rollout, "hold");

  const summary = harnessStatusSummary(s);
  const piRow = summary.find((r) => r["host"] === "pi");
  const agyRow = summary.find((r) => r["host"] === "agy");
  assert.equal(piRow?.["rollout"], "canary");
  assert.equal(piRow?.["realSourceEnabled"], true);
  assert.equal(agyRow?.["rollout"], "hold");
  assert.equal(agyRow?.["realSourceEnabled"], false);

  // Real-source content allowed for canary pi, refused for hold agy
  const clock: Clock = { now: Date.now(), mono: 1_000_000 };
  const makeCtx = (args: Record<string, string>) => ({
    s,
    who: identity.parse({
      project: "lab",
      principal: "op1",
      kind: "owner",
      session: "",
      inc: "",
      package: "",
      generation: "",
    }),
    caller: {
      principal: "op1",
      kind: "owner" as const,
      project: "lab",
      session: "",
      verified: true,
    },
    me: undefined,
    at: clock.now,
    clock,
    cmd: command.parse({ action: "content", op: "c1", args }),
    hint: () => {},
    pledge: () => {},
    consume: () => {},
  });
  const piRes = observe(
    makeCtx({
      session: "pi:one",
      project: "lab",
      state: "on",
      source: "pi-v3",
    }),
    "root",
    [],
  );
  assert.equal(piRes["source"], "pi-v3");
  assert.equal(piRes["synthetic"], false);
  assert.throws(
    () =>
      observe(
        makeCtx({
          session: "agy:one",
          project: "lab",
          state: "on",
          source: "agy-headless",
        }),
        "root",
        [],
      ),
    /unverified host: agy/,
  );

  // Unverified version while at canary drops host to hold and revokes grants
  const out = checkHarnessVersion(s, "pi", "1.11.0", clock.now + 100);
  assert.equal(out.reverted, true);
  assert.equal(out.auditRef, "pi:unverified_version");
  assert.equal(readHarnessState(s).pi.rollout, "hold");
  assert.equal(readHarnessState(s).pi.revertedReason, "unverified_version");
  assert.equal(piPeer.source, "");
  assert.equal(piPeer.grant, "");
  assert.equal(piPeer.hold, true);
  for (const g of out.revokedGrants) hub.revoke(g);
});

test("6.2 revertHarness drops host to hold without touching other hosts", () => {
  const s = empty();
  const piPeer = makePeer("pi:r1");
  const clPeer = makePeer("claude:r1");
  piPeer.source = "pi-v3";
  piPeer.grant = "g-pi-r1";
  clPeer.source = "claude-display";
  clPeer.grant = "g-cl-r1";
  s.peers.push(piPeer, clPeer);
  promoteHarness(s, "pi", "1.10.0");
  promoteHarness(s, "claude", "2.1.348");

  const outcome = revertHarness(s, "pi", "drift", 12345);
  assert.equal(outcome.reverted, true);
  assert.deepEqual(outcome.revokedGrants, ["g-pi-r1"]);
  assert.equal(readHarnessState(s).pi.rollout, "hold");
  assert.equal(readHarnessState(s).claude.rollout, "canary");
  assert.equal(clPeer.source, "claude-display");
  assert.equal(clPeer.grant, "g-cl-r1");
});

test("6.4 claude live MessageDisplay (delta+final, ticket 26) and privacy canary", () => {
  const d = claude("sess-26");
  // Live Claude Code 2.1.348 shape: delta + final
  assert.deepEqual(
    d({
      hook_event_name: "MessageDisplay",
      session_id: "sess-26",
      turn_id: "t1",
      message_id: "m1",
      index: 0,
      delta: "Hello ",
      final: false,
    }),
    [],
  );
  assert.deepEqual(
    d({
      hook_event_name: "MessageDisplay",
      session_id: "sess-26",
      turn_id: "t1",
      message_id: "m1",
      index: 1,
      delta: "world",
      final: true,
    }),
    [{ kind: "excerpt", text: "Hello world" }],
  );
  // Mismatched pair (delta + last) must gap fail-closed
  assert.deepEqual(
    d({
      hook_event_name: "MessageDisplay",
      session_id: "sess-26",
      turn_id: "t2",
      message_id: "m2",
      index: 0,
      delta: "bad",
      last: true,
    }),
    [{ kind: "gap" }],
  );
  // Privacy canary phrase: secret/token shapes are redacted before leaving decoder
  const canarySecret = "CANARY_TOKEN=sk-secret9999999999";
  const redacted = d({
    hook_event_name: "MessageDisplay",
    session_id: "sess-26",
    turn_id: "t3",
    message_id: "m3",
    index: 0,
    delta: canarySecret,
    final: true,
  });
  assert.deepEqual(redacted, [{ kind: "excerpt", text: "[redacted]" }]);
  assert.doesNotMatch(JSON.stringify(redacted), /CANARY_TOKEN|sk-secret/);
  assert.equal(excerpt(canarySecret), "[redacted]");
});

test("6.5 opencode live JSON event stream (ticket 27, v2.5.1) and privacy canary", () => {
  const d = opencode("ses-27");
  assert.deepEqual(
    d({
      type: "step_start",
      timestamp: 1797457694794,
      sessionID: "ses-27",
      part: { id: "p1", sessionID: "ses-27", messageID: "m1", type: "step-start" },
    }),
    [],
  );
  assert.deepEqual(
    d({
      type: "text",
      timestamp: 1797457695549,
      sessionID: "ses-27",
      part: { id: "p2", sessionID: "ses-27", messageID: "m1", type: "text", text: "OK" },
    }),
    [{ kind: "excerpt", text: "OK" }],
  );
  // Replay of same part id deduplicates
  assert.deepEqual(
    d({
      type: "text",
      timestamp: 1797457695549,
      sessionID: "ses-27",
      part: { id: "p2", sessionID: "ses-27", messageID: "m1", type: "text", text: "OK" },
    }),
    [],
  );
  assert.deepEqual(
    d({
      type: "step_finish",
      timestamp: 1797457695552,
      sessionID: "ses-27",
      part: { id: "p3", sessionID: "ses-27", messageID: "m1", type: "step-finish", reason: "stop" },
    }),
    [{ kind: "stopped", reason: "stop", streak: 0 }],
  );
  // Privacy canary phrase redacted before leaving decoder
  const red = d({
    type: "text",
    timestamp: 1797457695555,
    sessionID: "ses-27",
    part: {
      id: "p4",
      sessionID: "ses-27",
      messageID: "m2",
      type: "text",
      text: "OPENCODE_CANARY_TOKEN=sk-secret999999",
    },
  });
  assert.deepEqual(red, [{ kind: "excerpt", text: "[redacted]" }]);
  assert.doesNotMatch(JSON.stringify(red), /OPENCODE_CANARY|sk-secret/);
});

test("6.2 all four harness extensions disabled: standalone + managed messaging still work", async (t) => {
  const home = freshHome([
    "-builtin:harness-pi",
    "-builtin:harness-claude",
    "-builtin:harness-opencode",
    "-builtin:harness-agy",
  ]);
  const env = { ...process.env, AGENT_BUS_TS_HOME: home };

  // Standalone leg
  const S = lab("standalone");
  const sRun = (who: string, ...a: string[]) =>
    spawnSync(process.execPath, S.args(who, ...a), {
      encoding: "utf8",
      timeout: 15000,
      env,
    });
  const regA = sRun("op", "register", "pi:a", "--project", "demo", "--role", "dev", "--alias", "a", "--pid", String(process.pid), "--out", S.dir + "/a");
  assert.equal(regA.status, 0, regA.stderr);
  const regB = sRun("op", "register", "claude:b", "--project", "demo", "--role", "dev", "--alias", "b", "--pid", String(process.pid), "--out", S.dir + "/b");
  assert.equal(regB.status, 0, regB.stderr);
  const sendS = sRun("a", "send", "--to", "claude:b", "--body", "pull ok");
  assert.equal(sendS.status, 0, sendS.stderr);
  const inboxS = sRun("b", "inbox");
  assert.equal(inboxS.status, 0, inboxS.stderr);
  assert.match(inboxS.stdout, /pull ok/);
  const statusS = parse(sRun("op", "status").stdout);
  const hsS = statusS["harnesses"];
  assert.ok(Array.isArray(hsS) && hsS.length === 4);
  for (const h of hsS) {
    assert.equal(h["enabled"], false);
    assert.equal(h["rollout"], "hold");
    assert.equal(h["realSourceEnabled"], false);
  }

  // Managed leg
  const M = lab("managed");
  const { spawn } = await import("node:child_process");
  const daemon = spawn(process.execPath, M.args("op", "daemon", "start"), {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => daemon.kill());
  await ready(daemon);

  const mRun = (who: string, ...a: string[]) =>
    spawnSync(process.execPath, M.args(who, ...a), {
      encoding: "utf8",
      timeout: 15000,
      env,
    });
  const regM = mRun("op", "register", "pi:m1", "--project", "demo", "--role", "dev", "--alias", "m1", "--pid", String(process.pid), "--out", M.dir + "/m1");
  assert.equal(regM.status, 0, regM.stderr);
  const statusM = parse(mRun("op", "status").stdout);
  const hsM = statusM["harnesses"];
  assert.ok(Array.isArray(hsM) && hsM.length === 4);
  for (const h of hsM) assert.equal(h["enabled"], false);
  // Zero raw canary leakage anywhere in managed root
  for (const name of readdirSync(M.root)) {
    const p = join(M.root, name);
    if (!statSync(p).isFile()) continue;
    assert.doesNotMatch(
      readFileSync(p).toString("latin1"),
      /CANARY_TOKEN|sk-secret/,
    );
  }
});

test("6.2 one host disabled (-builtin:harness-claude): other three remain loaded", () => {
  const home = freshHome(["-builtin:harness-claude"]);
  const S = lab("standalone");
  const r = spawnSync(process.execPath, S.args("op", "status"), {
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, AGENT_BUS_TS_HOME: home },
  });
  assert.equal(r.status, 0, r.stderr);
  const data = parse(r.stdout);
  const harnesses = data["harnesses"];
  assert.ok(Array.isArray(harnesses));
  const byHost = Object.fromEntries(
    harnesses.map((h) => [String(h["host"]), h]),
  );
  assert.equal(byHost["claude"]?.["enabled"], false);
  assert.equal(byHost["pi"]?.["enabled"], true);
  assert.equal(byHost["opencode"]?.["enabled"], true);
  assert.equal(byHost["agy"]?.["enabled"], true);
});
