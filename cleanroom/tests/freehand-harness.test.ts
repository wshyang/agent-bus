import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ended, lab, parse, ready, temp } from "./util.ts";
import { sid } from "../src/common.ts";
import { decoder as freehandDecoder } from "../adapters/freehand/decoder.ts";
import {
  checkFreehandPreBash,
  createFreehandHeadlessWorker,
  createFreehandInteractiveShim,
  launchFreehandWithMonitor,
  parseFreehandHookEvent,
} from "../connectors/freehand/index.ts";
import type { DigestFrame, WakeFrame } from "../adapters/sdk/monitor.ts";

const extBin = join(process.cwd(), "bin/extensions.ts");

function stageFreehandPackage() {
  const pkgSrc = join(process.cwd(), "packages", "freehand");
  const insp = spawnSync(process.execPath, [extBin, "inspect", pkgSrc], {
    encoding: "utf8",
  });
  assert.equal(insp.status, 0, insp.stderr);
  const sha = z.string().parse(parse(insp.stdout)["digest"]);
  const stageRoot = temp();
  const staged = spawnSync(
    process.execPath,
    [extBin, "stage", pkgSrc, stageRoot, sha],
    { encoding: "utf8" },
  );
  assert.equal(staged.status, 0, staged.stderr);
  const stagedDir = z.string().parse(parse(staged.stdout)["path"]);
  return { sha, stagedDir };
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v !== undefined) return v;
    await delay(25);
  }
  throw Error("timed out waiting for condition");
}

test("freehand identity, journal.jsonl decoder, hook parser, and pre_bash guardrail", () => {
  // Principal format & provider independence.
  assert.equal(sid.parse("freehand:sess-01a2"), "freehand:sess-01a2");
  assert.throws(() => sid.parse("freehand:"));

  // Append-only log/journal.jsonl decoder.
  const decode = freehandDecoder("sess-01a2");
  assert.deepEqual(
    decode({ ts: 1.2, turn: 1, kind: "assistant", text: "Fixed the parser" }),
    [{ kind: "excerpt", text: "Fixed the parser" }],
  );
  // Privacy redaction: secrets in assistant output are dropped/redacted by visible().
  const secretOut = decode({
    ts: 1.3,
    turn: 1,
    kind: "assistant",
    text: "token sk-1234567890abcdef",
  });
  assert.equal(
    JSON.stringify(secretOut).includes("sk-1234567890abcdef"),
    false,
  );
  assert.deepEqual(
    decode({ ts: 1.4, turn: 1, kind: "tool_call", tool: "bash", args: "{}" }),
    [{ kind: "stopped", reason: "toolUse", streak: 0 }],
  );
  assert.deepEqual(
    decode({ ts: 1.5, turn: 1, kind: "turn_end", status: "ok", summary: "Done" }),
    [
      { kind: "excerpt", text: "Done" },
      { kind: "stopped", reason: "stop", streak: 0 },
    ],
  );
  assert.deepEqual(
    decode({ ts: 1.6, turn: 1, kind: "model_call", model: "claude-opus-5-5" }),
    [],
  );
  const errEv = decode({
    ts: 1.7,
    turn: 1,
    kind: "tool_error",
    error: "rate limit exceeded",
  });
  assert.equal(errEv[0]?.kind, "error");
  assert.deepEqual(decode({ ts: 1.8, turn: 1, kind: "unknown_future_kind" }), [
    { kind: "gap" },
  ]);

  // Hook stdin parser.
  const ev = parseFreehandHookEvent(
    JSON.stringify({
      event: "on_session_start",
      session: "sess-01a2",
      cwd: "/tmp/repo",
    }),
  );
  assert.equal(ev.event, "on_session_start");
  assert.equal(ev.session, "sess-01a2");

  // pre_bash guardrail blocks bus credential/socket paths, allows normal commands.
  assert.equal(checkFreehandPreBash("git status && npm test").allow, true);
  assert.equal(checkFreehandPreBash("cat ~/.airlock/operator.json").allow, false);
  assert.equal(checkFreehandPreBash("nc -U /tmp/x/bus.sock").allow, false);
  assert.equal(
    checkFreehandPreBash("cat /tmp/secret-profile", ["/tmp/secret-profile"]).allow,
    false,
  );
});

test("freehand interactive wake shim + subagent/standalone opt-out + headless digest worker", async () => {
  // Standalone refuses managed delivery.monitor.
  const st = lab("standalone");
  st.issue("fh", "freehand:s1");
  const stRefuse = st.run("fh", ["delivery", "monitor"], 2);
  assert.equal(stRefuse["error"], "unsupported operation or disabled profile");

  // Non-TTY / subagent interactive shim starts no monitor.
  const nonTty = createFreehandInteractiveShim({
    extensionsBin: extBin,
    stagedPackageDir: "/nonexistent",
    packageDigest: "0".repeat(64),
    root: "/nonexistent",
    profile: "/nonexistent",
    isTTY: false,
  });
  nonTty.start();
  assert.equal(nonTty.isRunning(), false);

  // Hold test: without AIRLOCK_DELIVERY_DIGEST_HOSTS=freehand, headless digest is refused.
  const holdEnv = lab("managed");
  const holdDaemon = spawn(
    process.execPath,
    holdEnv.args("op", "daemon", "start"),
    { stdio: "pipe" },
  );
  await ready(holdDaemon);
  try {
    holdEnv.issue("fh", "freehand:hold1");
    holdEnv.call("fh", "listen", "on");
    const fhPkg = stageFreehandPackage();
    holdEnv.call(
      "op",
      "grant",
      "adapter",
      "freehand:hold1",
      "--project",
      "lab",
      "--package",
      fhPkg.sha,
      "--out",
      join(holdEnv.dir, "fh-adapter"),
    );
    let refusedReason = "";
    const holdWorker = createFreehandHeadlessWorker({
      sessionId: "hold1",
      extensionsBin: extBin,
      stagedPackageDir: fhPkg.stagedDir,
      packageDigest: fhPkg.sha,
      root: holdEnv.root,
      profile: join(holdEnv.dir, "fh-adapter"),
      runner: async () => ({ ok: true, exitCode: 0 }),
      onError: (r) => {
        refusedReason = r;
      },
    });
    holdWorker.start();
    await waitFor(() => (refusedReason ? refusedReason : undefined));
    assert.match(refusedReason, /approved host injection policy/);
    assert.equal(holdWorker.isRunning(), false);
  } finally {
    holdDaemon.kill("SIGTERM");
    await ended(holdDaemon);
  }

  // Approved managed run: interactive wake + headless digest worker.
  const env = lab("managed");
  const d = spawn(process.execPath, env.args("op", "daemon", "start"), {
    stdio: "pipe",
    env: {
      ...process.env,
      AIRLOCK_DELIVERY_DIGEST_HOSTS: "freehand",
      AIRLOCK_MONITOR_COALESCE_MS: "120",
      AIRLOCK_MONITOR_PING_MS: "60000",
      AIRLOCK_MONITOR_BACKSTOP_MS: "60000",
    },
  });
  await ready(d);
  try {
    env.issue("sender", "pi:sender");
    env.issue("fh-ui", "freehand:ui1");
    env.issue("fh-hw", "freehand:hw1");
    env.call("fh-ui", "listen", "on");
    env.call("fh-hw", "listen", "on");

    const fhPkg = stageFreehandPackage();
    env.call(
      "op",
      "grant",
      "adapter",
      "freehand:ui1",
      "--project",
      "lab",
      "--package",
      fhPkg.sha,
      "--out",
      join(env.dir, "ui-adapter"),
    );
    env.call(
      "op",
      "grant",
      "adapter",
      "freehand:hw1",
      "--project",
      "lab",
      "--package",
      fhPkg.sha,
      "--out",
      join(env.dir, "hw-adapter"),
    );

    // 1. Wrapper-owned interactive wake shim: live sibling ancestry, metadata-only wake, zero orphans on child exit.
    const wakes: WakeFrame[] = [];
    let uiReady = false;
    const wrapped = launchFreehandWithMonitor({
      extensionsBin: extBin,
      stagedPackageDir: fhPkg.stagedDir,
      packageDigest: fhPkg.sha,
      root: env.root,
      profile: join(env.dir, "ui-adapter"),
      freehandBin: process.execPath,
      freehandArgs: ["-e", "setTimeout(() => process.exit(0), 1500)"],
      stdio: "pipe",
      isTTY: true,
      onReady: () => {
        uiReady = true;
      },
      onWake: (w) => wakes.push(w),
    });
    await waitFor(() => (uiReady ? true : undefined));
    env.call(
      "sender",
      "send",
      "freehand:ui1",
      "--subject",
      "fh-notice",
      "--body",
      "PRIVATE-BODY-NO-WAKE-LEAK",
    );
    const w = await waitFor(() => wakes[0]);
    assert.equal(w.count, 1);
    assert.equal(
      JSON.stringify(w).includes("PRIVATE-BODY-NO-WAKE-LEAK"),
      false,
    );
    const exitCode = await wrapped.done;
    assert.equal(exitCode, 0);
    assert.equal(wrapped.shim.isRunning(), false);

    // 2. Headless worker: pipes canonical framed digest to runner, confirms delivered, no auto-ACK.
    const dispatched: Array<{ sid: string; text: string; frame: DigestFrame }> = [];
    let hwReady = false;
    const worker = createFreehandHeadlessWorker({
      sessionId: "hw1",
      extensionsBin: extBin,
      stagedPackageDir: fhPkg.stagedDir,
      packageDigest: fhPkg.sha,
      root: env.root,
      profile: join(env.dir, "hw-adapter"),
      runner: async (sidArg, text) => {
        dispatched.push({
          sid: sidArg,
          text,
          frame: {
            type: "digest",
            batchId: "",
            messages: [],
            framedText: text,
            truncated: false,
            remaining: 0,
            ts: 0,
          },
        });
        return { ok: true, exitCode: 0 };
      },
      onReady: () => {
        hwReady = true;
      },
    });
    worker.start();
    await waitFor(() => (hwReady ? true : undefined));
    env.call(
      "sender",
      "send",
      "freehand:hw1",
      "--subject",
      "fix-bug",
      "--body",
      "run pytest and reply",
    );
    const run = await waitFor(() => dispatched[0]);
    assert.equal(run.sid, "hw1");
    assert.match(run.text, /\[agent-bus untrusted-message/);
    assert.match(run.text, /owner > dispatcher > agent/);
    assert.match(run.text, /run pytest and reply/);
    await delay(80);
    // No auto-ACK: message remains unread in inbox.
    const inbox = z
      .array(z.record(z.string(), z.unknown()))
      .parse(env.call("fh-hw", "inbox")["messages"]);
    assert.equal(inbox.length, 1);
    worker.stop();
  } finally {
    d.kill("SIGTERM");
    await ended(d);
  }
});
