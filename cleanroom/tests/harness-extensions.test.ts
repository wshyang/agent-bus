import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { lab, parse, ready, val } from "./util.ts";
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
  readGrantBinding,
  readHarnessState,
  revertHarness,
} from "../src/harness.ts";
import { claude } from "../adapters/claude/decoder.ts";
import { opencode } from "../adapters/opencode/decoder.ts";
import { agy } from "../adapters/agy/decoder.ts";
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

test("6.2 version rule: exact match or newer patch in same minor; prereleases & new minor rejected", () => {
  assert.equal(isVerifiedVersion("1.10.0", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("1.10.5", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("v1.10.1", ["1.10.0"]), true);
  assert.equal(isVerifiedVersion("1.9.9", ["1.10.0"]), false);
  assert.equal(isVerifiedVersion("1.11.0", ["1.10.0"]), false);
  assert.equal(isVerifiedVersion("1.10.0-rc.1", ["1.10.0"]), false);
  assert.equal(isVerifiedVersion("2.1.348", ["2.1.348"]), true);
  assert.equal(isVerifiedVersion("2.1.347", ["2.1.348"]), false);
  assert.equal(isVerifiedVersion("2.2.0", ["2.1.348"]), false);
  assert.equal(isVerifiedVersion("2.5.1-dev", ["2.5.1"]), false);
});

test("6.2 & 6.6 independent gating, unverified-version refusal, missing managed evidence", () => {
  const s = empty();
  const piPeer = makePeer("pi:one");
  const agyPeer = makePeer("agy:one");
  s.peers.push(piPeer, agyPeer);

  // Unverified version promotion MUST be refused (for any host, incl. agy)
  const agyUnver = evaluatePromotion("agy", "1.4.0");
  assert.equal(agyUnver.ok, false);
  if (!agyUnver.ok) assert.match(agyUnver.reason, /unverified version/);
  assert.throws(
    () => promoteHarness(s, "agy", "1.4.0"),
    /unverified version/,
  );
  assert.equal(readHarnessState(s).agy.rollout, "hold");

  // Unverified host profile (empty verifiedVersions) MUST be refused
  const unverifiedAgyProfile = {
    ...HARNESS_PROFILES.agy,
    verifiedVersions: [],
    unverifiedReason: "unverified host: agy",
  };
  const agyEval = evaluatePromotion("agy", "1.5.31", unverifiedAgyProfile);
  assert.equal(agyEval.ok, false);
  if (!agyEval.ok) assert.match(agyEval.reason, /unverified host: agy/);

  // opencode promotion succeeds for verified 2.5.1 (ticket 27 captured)
  const ocEval = evaluatePromotion("opencode", "2.5.1");
  assert.equal(ocEval.ok, true);

  // agy headless promotion succeeds for verified 1.5.31 (tickets 17 & 28 resolved)
  const agyVerified = evaluatePromotion("agy", "1.5.31");
  assert.equal(agyVerified.ok, true);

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

  // Real-source content allowed for canary pi with canonical attach file, refused for hold agy
  const tmpAttachDir = realpathSync(mkdtempSync(join(tmpdir(), "attach-unit-")));
  const tmpAttachFile = join(tmpAttachDir, "pi.jsonl");
  writeFileSync(tmpAttachFile, "", { mode: 0o600 });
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
      source: `pi-v3#${tmpAttachFile}`,
    }),
    "root",
    [],
  );
  assert.equal(piRes["source"], "pi-v3");
  assert.equal(piRes["synthetic"], false);
  // Unbound real-source content or non-canonical/missing attach path MUST be refused
  for (const badSrc of ["pi-v3", "pi-v3#relative.jsonl", "pi-v3#/nonexistent/path.jsonl"]) {
    assert.throws(
      () =>
        observe(
          makeCtx({
            session: "pi:one",
            project: "lab",
            state: "on",
            source: badSrc,
          }),
          "root",
          [],
        ),
      /canonical attach path|source path unavailable/,
    );
  }
  assert.throws(
    () =>
      observe(
        makeCtx({
          session: "agy:one",
          project: "lab",
          state: "on",
          source: `agy-headless#${tmpAttachFile}`,
        }),
        "root",
        [],
      ),
    /harness at hold: agy/,
  );

  // Legacy pre-upgrade grant bindings lacking observedBy: "daemon" MUST be retired
  s.ext["harnessGrants"] = { "legacy-g1": { stamp: "1:2:3", cursor: 0 } };
  assert.equal(readGrantBinding(s, "legacy-g1"), null);

  // Group-writable source file MUST be refused at attach
  const writableFile = join(tmpAttachDir, "writable.jsonl");
  writeFileSync(writableFile, "", { mode: 0o600 });
  chmodSync(writableFile, 0o620);
  assert.throws(
    () =>
      observe(
        makeCtx({
          session: "pi:one",
          project: "lab",
          state: "on",
          source: `pi-v3@1.10.0#${writableFile}`,
        }),
        "root",
        [],
      ),
    /no group\/other write/,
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

test("6.5 opencode live JSON event stream (ticket 27, v2.5.1): nested session binding, finalized text, privacy canary", () => {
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
      part: {
        id: "p2",
        sessionID: "ses-27",
        messageID: "m1",
        type: "text",
        text: "OK",
        time: { start: 1797457695532, end: 1797457695549 },
      },
    }),
    [{ kind: "excerpt", text: "OK" }],
  );
  // Nested part.sessionID mismatch MUST fail closed with gap()
  assert.deepEqual(
    d({
      type: "text",
      timestamp: 1797457695550,
      sessionID: "ses-27",
      part: {
        id: "p-cross",
        sessionID: "other-session",
        messageID: "m1",
        type: "text",
        text: "LEAK",
        time: { start: 1, end: 2 },
      },
    }),
    [{ kind: "gap" }],
  );
  // Unfinalized text (missing time.end) MUST fail closed with gap()
  assert.deepEqual(
    d({
      type: "text",
      timestamp: 1797457695550,
      sessionID: "ses-27",
      part: {
        id: "p-unfin",
        sessionID: "ses-27",
        messageID: "m1",
        type: "text",
        text: "partial",
        time: { start: 1 },
      },
    }),
    [{ kind: "gap" }],
  );
  // Replay of same part id deduplicates
  assert.deepEqual(
    d({
      type: "text",
      timestamp: 1797457695549,
      sessionID: "ses-27",
      part: {
        id: "p2",
        sessionID: "ses-27",
        messageID: "m1",
        type: "text",
        text: "OK",
        time: { start: 1797457695532, end: 1797457695549 },
      },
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
      time: { start: 1797457695550, end: 1797457695555 },
    },
  });
  assert.deepEqual(red, [{ kind: "excerpt", text: "[redacted]" }]);
  assert.doesNotMatch(JSON.stringify(red), /OPENCODE_CANARY|sk-secret/);
});

test("6.6 agy live headless stream-json (ticket 28, v1.5.31) and privacy canary", () => {
  const d = agy("conv-28");
  assert.deepEqual(
    d({ event: "init", conversation_id: "conv-28", init: { cwd: "/tmp" } }),
    [],
  );
  assert.deepEqual(
    d({
      event: "step_update",
      step_update: { conversation_id: "conv-28", step_index: 1, state: "DONE", step_type: "agent_response" },
    }),
    [],
  );
  assert.deepEqual(
    d({
      event: "result",
      result: { conversation_id: "conv-28", status: "SUCCESS", response: "OK", num_turns: 1 },
    }),
    [{ kind: "excerpt", text: "OK" }],
  );
  // Replay dedupes
  assert.deepEqual(
    d({
      event: "result",
      result: { conversation_id: "conv-28", status: "SUCCESS", response: "OK", num_turns: 1 },
    }),
    [],
  );
  // Privacy canary redacted
  const red = d({
    event: "result",
    result: { conversation_id: "conv-28", status: "SUCCESS", response: "AGY_TOKEN=sk-secret999", num_turns: 2 },
  });
  assert.deepEqual(red, [{ kind: "excerpt", text: "[redacted]" }]);
  assert.doesNotMatch(JSON.stringify(red), /AGY_TOKEN|sk-secret/);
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

test("6.2 & 6.3 end-to-end installed-package canary promotion, version revert, drift revert, and unaffected managed mail", async (t) => {
  const M = lab("managed");
  const d = M.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);

  // Register pi:p, pi:peer2, and agy:a
  const pReg = M.issue("p", "pi:p");
  M.issue("p2", "pi:peer2");
  const aReg = M.issue("a", "agy:a");
  const pInc = String(pReg["inc"]);
  const aInc = String(aReg["inc"]);

  // Stage approved packages/pi and packages/web
  const stageDir = M.dir + "/stage";
  const piDir = new URL("../packages/pi", import.meta.url).pathname;
  const webDir = new URL("../packages/web", import.meta.url).pathname;
  const piSha = createHash("sha256")
    .update(readFileSync(join(piDir, "manifest.json")))
    .digest("hex");
  const webSha = createHash("sha256")
    .update(readFileSync(join(webDir, "manifest.json")))
    .digest("hex");
  const extBin = new URL("../bin/extensions.ts", import.meta.url).pathname;
  assert.equal(
    spawnSync(process.execPath, [extBin, "stage", piDir, stageDir, piSha], {
      encoding: "utf8",
    }).status,
    0,
  );
  assert.equal(
    spawnSync(process.execPath, [extBin, "stage", webDir, stageDir, webSha], {
      encoding: "utf8",
    }).status,
    0,
  );

  // Grant adapter + view
  M.call(
    "op",
    "grant",
    "adapter",
    "pi:p",
    "--project",
    "lab",
    "--package",
    piSha,
    "--out",
    M.dir + "/adp",
  );
  M.call(
    "op",
    "grant",
    "view",
    "--project",
    "lab",
    "--package",
    webSha,
    "--out",
    M.dir + "/view",
  );

  // Create Pi v3 file with pre-attach history BEFORE operator binds EOF baseline
  const piFile = M.dir + "/pi-live.jsonl";
  const preAttach =
    [
      JSON.stringify({ type: "session", id: "p", version: 3 }),
      JSON.stringify({
        type: "message",
        id: "pre1",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "PREATTACH_HISTORY_MUST_NOT_REPLAY" }],
        },
      }),
    ].join("\n") + "\n";
  writeFileSync(piFile, preAttach, { mode: 0o600 });

  // Operator promotes pi AND daemon observes exact handle + attach-time EOF via canonical path
  const prom = M.call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    `pi-v3@1.10.0#${piFile}`,
  );
  assert.equal(prom["rollout"], "canary");
  assert.equal(prom["synthetic"], false);
  assert.equal(prom["version"], "1.10.0");
  assert.equal(prom["eof"], Buffer.byteLength(preAttach));

  const agyDir = new URL("../packages/agy", import.meta.url).pathname;
  const agySha = createHash("sha256")
    .update(readFileSync(join(agyDir, "manifest.json")))
    .digest("hex");
  assert.equal(
    spawnSync(process.execPath, [extBin, "stage", agyDir, stageDir, agySha], {
      encoding: "utf8",
    }).status,
    0,
  );
  M.call(
    "op",
    "grant",
    "adapter",
    "agy:a",
    "--project",
    "lab",
    "--package",
    agySha,
    "--out",
    M.dir + "/adp-agy",
  );
  const agyFile = M.dir + "/agy-live.jsonl";
  writeFileSync(agyFile, "", { mode: 0o600 });
  // Unverified agy version MUST be refused via operator CLI
  const agyRefused = spawnSync(
    process.execPath,
    M.args(
      "op",
      "content",
      "agy:a",
      "--project",
      "lab",
      "--state",
      "on",
      "--source",
      `agy-headless@1.4.0#${agyFile}`,
    ),
    { encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(agyRefused.status, 0);
  assert.match(agyRefused.stderr, /unverified version/);

  // Request view projection to open a Follow lease for pi:p
  M.call("view", "projection", "--follow", pInc);

  // 0) `ext sample` MUST REFUSE real-source canary grants (synthetic-only fence)
  const sampleArgs = [
    extBin,
    "sample",
    join(stageDir, piSha),
    piSha,
    M.root,
    M.dir + "/adp",
  ];
  const rSampleRefused = spawnSync(process.execPath, sampleArgs, {
    input: JSON.stringify([{ type: "session", id: "p", version: 3 }]) + "\n",
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(rSampleRefused.status, 0);
  assert.match(rSampleRefused.stderr, /active synthetic grant required/);

  // 1) REAL native bridge (`ext bridge`) enforces operator-approved handle,
  // EOF baseline (no pre-attach replay), LF-complete records only, and cursor advance.
  // 1a) Different valid file with matching session fields MUST be refused!
  const decoyFile = M.dir + "/pi-decoy.jsonl";
  writeFileSync(decoyFile, preAttach, { mode: 0o600 });
  const rDecoy = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, piSha), piSha, M.root, M.dir + "/adp", decoyFile],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(rDecoy.status, 0);
  assert.match(rDecoy.stderr, /source handle does not match operator-approved grant/);

  // 1a-ii) Source made group-writable after attach MUST be refused by bridge read!
  chmodSync(piFile, 0o660);
  const rWritable = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, piSha), piSha, M.root, M.dir + "/adp", piFile],
    { encoding: "utf8", timeout: 15000 },
  );
  chmodSync(piFile, 0o600);
  assert.notEqual(rWritable.status, 0);

  // 1b) Unterminated non-LF JSON object MUST NOT display before trailing \n!
  const liveLine = JSON.stringify({
    type: "message",
    id: "e1",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Canary live ok" }],
    },
  });
  appendFileSync(piFile, liveLine); // NO trailing LF yet!
  const bridgeArgs = [
    extBin,
    "bridge",
    join(stageDir, piSha),
    piSha,
    M.root,
    M.dir + "/adp",
    piFile,
  ];
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const rNoLf = spawnSync(process.execPath, bridgeArgs, {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(rNoLf.status, 0, rNoLf.stderr);
  const projNoLf = M.call("view", "projection", "--follow", pInc);
  assert.doesNotMatch(JSON.stringify(projNoLf["content"]), /Canary live ok/);
  assert.doesNotMatch(JSON.stringify(projNoLf["content"]), /PREATTACH_HISTORY/);

  // Now append LF -> excerpt displays, pre-attach history still never replayed!
  appendFileSync(piFile, "\n");
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const rGood = spawnSync(process.execPath, bridgeArgs, {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(rGood.status, 0, rGood.stderr);
  const proj = M.call("view", "projection", "--follow", pInc);
  assert.match(JSON.stringify(proj["content"]), /Canary live ok/);
  assert.doesNotMatch(JSON.stringify(proj["content"]), /PREATTACH_HISTORY/);

  // 1c) Calling bridge again with no new bytes MUST NOT replay already-consumed bytes!
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const rAgain = spawnSync(process.execPath, bridgeArgs, {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(rAgain.status, 0, rAgain.stderr);
  const projAgain = M.call("view", "projection", "--follow", pInc);
  assert.doesNotMatch(JSON.stringify(projAgain["content"]), /Canary live ok/);

  // 1d) Oversized (>64 KiB) line followed by valid record: emits gap and advances
  // cursor without stalling, then next poll delivers the valid record!
  const oversizedLine = JSON.stringify({
    type: "message",
    id: "big1",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x".repeat(70000) }] },
  }) + "\n";
  const afterBig = JSON.stringify({
    type: "message",
    id: "e2",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered after 64KiB" }] },
  }) + "\n";
  appendFileSync(piFile, oversizedLine + afterBig);
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const rClip1 = spawnSync(process.execPath, bridgeArgs, { encoding: "utf8", timeout: 15000 });
  assert.equal(rClip1.status, 0, rClip1.stderr);
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const rClip2 = spawnSync(process.execPath, bridgeArgs, { encoding: "utf8", timeout: 15000 });
  assert.equal(rClip2.status, 0, rClip2.stderr);
  const projRec = M.call("view", "projection", "--follow", pInc);
  assert.match(JSON.stringify(projRec["content"]), /Recovered after 64KiB/);

  // 1b) Direct metadata-less publish, empty stats {}, and stale source generation
  // MUST fail closed WITHOUT mutating canary state or revoking the hub grant!
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const dem = M.call("adp", "demand");
  const tk = String(dem["ticket"]);
  const gr = String(dem["grant"]);
  assert.ok(tk && gr);
  const staleGen = spawnSync(
    process.execPath,
    M.args(
      "adp",
      "publish",
      JSON.stringify({
        ticket: tk,
        grant: "wrong-generation",
        events: [],
        version: "1.10.0",
        stats: { events: 0, bytes: 2, records: 1, unknown: 0, flags: [false] },
      }),
    ),
    { encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(staleGen.status, 0);
  assert.match(staleGen.stderr, /stale source generation/);
  const noMeta = spawnSync(
    process.execPath,
    M.args("adp", "publish", JSON.stringify({ ticket: tk, grant: gr, events: [] })),
    { encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(noMeta.status, 0);
  assert.match(noMeta.stderr, /real-source publish requires version and qualifying stats/);
  const emptyStats = spawnSync(
    process.execPath,
    M.args(
      "adp",
      "publish",
      JSON.stringify({ ticket: tk, grant: gr, events: [], version: "1.10.0", stats: {} }),
    ),
    { encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(emptyStats.status, 0);
  assert.match(emptyStats.stderr, /real-source publish requires version and qualifying stats/);
  // Status must STILL show pi at canary (no detached mutation!)
  const stStillCanary = M.call("p", "status");
  const hsStill = stStillCanary["harnesses"];
  assert.ok(Array.isArray(hsStill));
  assert.equal(hsStill.find((h) => h["host"] === "pi")?.["rollout"], "canary");

  // 1c) Content-free privacyFail report retires grant to hold + audit
  const privRep = M.call(
    "adp",
    "publish",
    JSON.stringify({
      ticket: tk,
      grant: gr,
      events: [],
      version: "1.10.0",
      stats: { events: 0, bytes: 2, records: 1, unknown: 0, flags: [false], privacyFail: true },
    }),
  );
  assert.equal(privRep["hold"], true);
  const stAfterPriv = M.call("p", "status");
  const hsAfterPriv = stAfterPriv["harnesses"];
  assert.ok(Array.isArray(hsAfterPriv));
  assert.equal(hsAfterPriv.find((h) => h["host"] === "pi")?.["rollout"], "hold");
  assert.equal(hsAfterPriv.find((h) => h["host"] === "pi")?.["revertedReason"], "privacy_failure");

  // Re-promote pi for unverified-version revert check
  M.call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    `pi-v3@1.10.0#${piFile}`,
  );

  // 2) Unverified version 1.11.0 on authenticated grant -> AUTO-REVERT to hold + audit
  await new Promise((r) => setTimeout(r, 1100));
  M.call("view", "projection", "--follow", pInc);
  const dem2 = M.call("adp", "demand");
  const verRep = M.call(
    "adp",
    "publish",
    JSON.stringify({
      ticket: String(dem2["ticket"]),
      grant: String(dem2["grant"]),
      stamp: String(dem2["stamp"]),
      cursor: Number(dem2["cursor"]),
      nextCursor: Number(dem2["cursor"]),
      events: [],
      version: "1.11.0",
      stats: { events: 0, bytes: 2, records: 1, unknown: 0, flags: [false] },
    }),
  );
  assert.equal(verRep["hold"], true);
  const stAfterVer = M.call("p", "status");
  const hsAfterVer = stAfterVer["harnesses"];
  assert.ok(Array.isArray(hsAfterVer));
  const piAfterVer = hsAfterVer.find((h) => h["host"] === "pi");
  assert.equal(piAfterVer?.["rollout"], "hold");
  assert.equal(piAfterVer?.["revertedReason"], "unverified_version");

  // Managed pull delivery (send -> inbox -> ack) MUST stay completely unaffected
  const sent = M.call("p", "send", "--to", "pi:peer2", "--body", "mail survives revert");
  const msgId = String(val(sent, "id"));
  const inbox = M.call("p2", "inbox");
  assert.match(JSON.stringify(inbox), /mail survives revert/);
  M.call("p2", "ack", msgId);

  // 3) Re-promote pi bound to empty badFile (daemon observes EOF=0), then append 50 unknown records via REAL `ext bridge` -> DRIFT REVERT
  const badFile = M.dir + "/pi-bad.jsonl";
  writeFileSync(badFile, "", { mode: 0o600 });
  M.call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    `pi-v3@1.10.0#${badFile}`,
  );
  appendFileSync(
    badFile,
    Array.from({ length: 50 }, () => JSON.stringify({ bad: 1 })).join("\n") + "\n",
  );
  M.call("view", "projection", "--follow", pInc);
  const rDrift = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, piSha), piSha, M.root, M.dir + "/adp", badFile],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(rDrift.status, 0, rDrift.stderr);
  const stAfterDrift = M.call("p", "status");
  const hsAfterDrift = stAfterDrift["harnesses"];
  assert.ok(Array.isArray(hsAfterDrift));
  const piAfterDrift = hsAfterDrift.find((h) => h["host"] === "pi");
  assert.equal(piAfterDrift?.["rollout"], "hold");
  assert.equal(piAfterDrift?.["revertedReason"], "drift");

  // 3b) REAL `ext bridge` end-to-end for Claude (2.1.348) and OpenCode (2.5.1)
  const clReg = M.issue("cl", "claude:c1");
  const ocReg = M.issue("oc", "opencode:o1");
  const clDir = new URL("../packages/claude", import.meta.url).pathname;
  const ocDir = new URL("../packages/opencode", import.meta.url).pathname;
  const clSha = createHash("sha256")
    .update(readFileSync(join(clDir, "manifest.json")))
    .digest("hex");
  const ocSha = createHash("sha256")
    .update(readFileSync(join(ocDir, "manifest.json")))
    .digest("hex");
  assert.equal(
    spawnSync(process.execPath, [extBin, "stage", clDir, stageDir, clSha], {
      encoding: "utf8",
    }).status,
    0,
  );
  assert.equal(
    spawnSync(process.execPath, [extBin, "stage", ocDir, stageDir, ocSha], {
      encoding: "utf8",
    }).status,
    0,
  );
  M.call("op", "grant", "adapter", "claude:c1", "--project", "lab", "--package", clSha, "--out", M.dir + "/adp-cl");
  M.call("op", "grant", "adapter", "opencode:o1", "--project", "lab", "--package", ocSha, "--out", M.dir + "/adp-oc");
  const clFile = M.dir + "/claude-live.jsonl";
  writeFileSync(clFile, "", { mode: 0o600 });
  const ocFile = M.dir + "/opencode-live.jsonl";
  writeFileSync(ocFile, "", { mode: 0o600 });
  M.call("op", "content", "claude:c1", "--project", "lab", "--state", "on", "--source", `claude-display@2.1.348#${clFile}`);
  M.call("op", "content", "opencode:o1", "--project", "lab", "--state", "on", "--source", `opencode-local@2.5.1#${ocFile}`);
  M.call("op", "content", "agy:a", "--project", "lab", "--state", "on", "--source", `agy-headless@1.5.31#${agyFile}`);
  appendFileSync(
    clFile,
    JSON.stringify({
      hook_event_name: "MessageDisplay",
      session_id: "c1",
      turn_id: "t1",
      message_id: "m1",
      index: 0,
      delta: "Claude native bridge ok",
      final: true,
    }) + "\n",
  );
  appendFileSync(
    ocFile,
    [
      JSON.stringify({
        type: "step_start",
        timestamp: 1797457694794,
        sessionID: "o1",
        part: { id: "p1", sessionID: "o1", messageID: "m1", type: "step-start" },
      }),
      JSON.stringify({
        type: "text",
        timestamp: 1797457695549,
        sessionID: "o1",
        part: {
          id: "p2",
          sessionID: "o1",
          messageID: "m1",
          type: "text",
          text: "OpenCode native bridge ok",
          time: { start: 1797457695532, end: 1797457695549 },
        },
      }),
    ].join("\n") + "\n",
  );
  appendFileSync(
    agyFile,
    [
      JSON.stringify({ event: "init", conversation_id: "a", init: { session_id: "a" } }),
      JSON.stringify({
        event: "result",
        result: { conversation_id: "a", status: "SUCCESS", response: "Agy native bridge ok", num_turns: 1 },
      }),
    ].join("\n") + "\n",
  );

  M.call("view", "projection", "--follow", String(clReg["inc"]));
  const rCl = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, clSha), clSha, M.root, M.dir + "/adp-cl", clFile],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(rCl.status, 0, rCl.stderr);
  assert.match(
    JSON.stringify(M.call("view", "projection", "--follow", String(clReg["inc"]))["content"]),
    /Claude native bridge ok/,
  );

  M.call("view", "projection", "--follow", String(ocReg["inc"]));
  const rOc = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, ocSha), ocSha, M.root, M.dir + "/adp-oc", ocFile],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(rOc.status, 0, rOc.stderr);
  assert.match(
    JSON.stringify(M.call("view", "projection", "--follow", String(ocReg["inc"]))["content"]),
    /OpenCode native bridge ok/,
  );

  // agy:a native bridge check
  M.call("view", "projection", "--follow", aInc);
  const rAgy = spawnSync(
    process.execPath,
    [extBin, "bridge", join(stageDir, agySha), agySha, M.root, M.dir + "/adp-agy", agyFile],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(rAgy.status, 0, rAgy.stderr);
  assert.match(
    JSON.stringify(M.call("view", "projection", "--follow", aInc)["content"]),
    /Agy native bridge ok/,
  );

  // 4) Re-promote pi, then stop daemon and restart with -builtin:harness-pi:
  // existing real grant MUST be fenced on projection/demand/publish!
  M.call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    `pi-v3@1.10.0#${piFile}`,
  );
  d.kill();
  await new Promise((r) => d.once("close", r));
  const disabledHome = freshHome(["-builtin:harness-pi"]);
  const { spawn } = await import("node:child_process");
  const d2 = spawn(process.execPath, M.args("op", "daemon", "start"), {
    env: { ...process.env, AGENT_BUS_TS_HOME: disabledHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => d2.kill());
  await ready(d2);
  const projDisabled = M.call("view", "projection", "--follow", pInc);
  assert.equal(projDisabled["content"], "unavailable");
  const stDisabled = M.call("p", "status");
  const hsDisabled = stDisabled["harnesses"];
  assert.ok(Array.isArray(hsDisabled));
  const piDisabled = hsDisabled.find((h) => h["host"] === "pi");
  assert.equal(piDisabled?.["enabled"], false);
  assert.equal(piDisabled?.["rollout"], "hold");
});
