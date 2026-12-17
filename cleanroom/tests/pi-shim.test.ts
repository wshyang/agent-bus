import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ended, lab, parse, ready, temp } from "./util.ts";
import {
  createPiDeliveryShim,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiMessagePayload,
  type PiSendOptions,
} from "../connectors/pi/index.ts";

const extBin = join(process.cwd(), "bin/extensions.ts");

function stagePiPackage() {
  const pkgSrc = join(process.cwd(), "packages", "pi");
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

function makeFakePi() {
  const handlers = new Map<
    string,
    Array<(ev: unknown, ctx?: PiExtensionContext) => void | Promise<void>>
  >();
  const commands = new Map<
    string,
    (args: string, ctx?: PiExtensionContext) => void | Promise<void>
  >();
  const sent: Array<{ payload: PiMessagePayload; options: PiSendOptions }> = [];
  const notifications: string[] = [];

  const api: PiExtensionAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name, spec) {
      commands.set(name, spec.handler);
    },
    sendMessage(payload, options) {
      sent.push({ payload, options });
    },
  };

  const ctx = (hasUI = true): PiExtensionContext => ({
    hasUI,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
    },
    sessionManager: {
      getSessionId: () => "pi-test-session",
    },
  });

  async function emit(event: string, c?: PiExtensionContext) {
    for (const fn of handlers.get(event) ?? []) {
      await fn({}, c);
    }
  }

  async function runCmd(name: string, args: string, c?: PiExtensionContext) {
    const fn = commands.get(name);
    assert.ok(fn, `command ${name} registered`);
    await fn(args, c);
  }

  return { api, ctx, emit, runCmd, sent, notifications };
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

test("pi shim: non-UI and subagent sessions start no monitor", async () => {
  const pi1 = makeFakePi();
  const h1 = createPiDeliveryShim(pi1.api, {
    extensionsBin: extBin,
    stagedPackageDir: "/nonexistent",
    packageDigest: "0".repeat(64),
    root: "/nonexistent",
    profile: "/nonexistent",
  });
  await pi1.emit("session_start", pi1.ctx(false));
  assert.equal(h1.isRunning(), false);

  const pi2 = makeFakePi();
  const h2 = createPiDeliveryShim(pi2.api, {
    extensionsBin: extBin,
    stagedPackageDir: "/nonexistent",
    packageDigest: "0".repeat(64),
    root: "/nonexistent",
    profile: "/nonexistent",
    role: "subagent",
  });
  await pi2.emit("session_start", pi2.ctx(true));
  assert.equal(h2.isRunning(), false);
});

test("pi shim: digest mode delivers coalesced followUp at idle, holds during turn/compaction, supports /bus-listen, no auto-ACK", async () => {
  const env = lab("managed");
  const d = spawn(process.execPath, env.args("op", "daemon", "start"), {
    stdio: "pipe",
    env: {
      ...process.env,
      AIRLOCK_DELIVERY_DIGEST_HOSTS: "pi",
      AIRLOCK_MONITOR_COALESCE_MS: "250",
      AIRLOCK_MONITOR_PING_MS: "60000",
      AIRLOCK_MONITOR_BACKSTOP_MS: "60000",
    },
  });
  await ready(d);
  try {
    env.issue("sender", "pi:sender");
    env.issue("recv", "pi:recv");
    env.call("recv", "listen", "on");
    const piPkg = stagePiPackage();
    env.call(
      "op",
      "grant",
      "adapter",
      "pi:recv",
      "--project",
      "lab",
      "--package",
      piPkg.sha,
      "--out",
      join(env.dir, "recv-adapter"),
    );

    const fake = makeFakePi();
    let shimReady = false;
    const handle = createPiDeliveryShim(fake.api, {
      extensionsBin: extBin,
      stagedPackageDir: piPkg.stagedDir,
      packageDigest: piPkg.sha,
      root: env.root,
      profile: join(env.dir, "recv-adapter"),
      mode: "digest",
      setListen: (state) => {
        env.call("recv", "listen", state);
      },
      onReady: () => {
        shimReady = true;
      },
    });

    const uiCtx = fake.ctx(true);
    await fake.emit("session_start", uiCtx);
    await waitFor(() => (shimReady ? true : undefined));
    assert.equal(handle.isRunning(), true);

    // Hold during turn + compaction.
    await fake.emit("agent_start", uiCtx);
    await fake.emit("session_before_compact", uiCtx);
    env.call("sender", "send", "pi:recv", "--subject", "p1", "--body", "hello-1");
    env.call("sender", "send", "pi:recv", "--subject", "p2", "--body", "hello-2");
    await delay(320);
    assert.equal(fake.sent.length, 0, "held while busy + compacting");

    // Still held when agent ends if compaction is not yet done.
    await fake.emit("agent_end", uiCtx);
    await delay(120);
    assert.equal(fake.sent.length, 0, "held until compaction ends");

    // Compaction ends -> coalesced followUp delivered with canonical untrusted framing.
    await fake.emit("session_compact", uiCtx);
    const first = await waitFor(() => fake.sent[0]);
    assert.equal(first.options.deliverAs, "followUp");
    assert.equal(first.options.triggerTurn, true);
    assert.equal(first.payload.customType, "agent-bus");
    assert.match(first.payload.content, /\[agent-bus untrusted-message/);
    assert.match(first.payload.content, /owner > dispatcher > agent/);
    assert.match(first.payload.content, /hello-1/);
    assert.match(first.payload.content, /hello-2/);

    // No auto-ACK: both messages remain unread in inbox.
    await delay(80);
    const inbox = z
      .array(z.record(z.string(), z.unknown()))
      .parse(env.call("recv", "inbox")["messages"]);
    assert.equal(inbox.length, 2);

    // /bus-listen off silences wakes; /bus-listen on resumes.
    await fake.runCmd("bus-listen", "off", uiCtx);
    env.call("sender", "send", "pi:recv", "--subject", "p3", "--body", "after-off");
    await delay(320);
    assert.equal(fake.sent.length, 1);

    await fake.runCmd("bus-listen", "on", uiCtx);
    const second = await waitFor(() => fake.sent[1]);
    assert.equal(second.options.deliverAs, "followUp");
    assert.match(second.payload.content, /after-off/);

    await fake.emit("session_shutdown", uiCtx);
    assert.equal(handle.isRunning(), false);
  } finally {
    d.kill("SIGTERM");
    await ended(d);
  }
});

test("pi shim: L3 urgent mid-turn interrupt uses steer; normal while busy stays held and idle followUp; no auto-ACK", async () => {
  const env = lab("managed");
  const d = spawn(process.execPath, env.args("op", "daemon", "start"), {
    stdio: "pipe",
    env: {
      ...process.env,
      AIRLOCK_DELIVERY_DIGEST_HOSTS: "pi",
      AIRLOCK_DELIVERY_L3_HOSTS: "pi",
      AIRLOCK_MONITOR_COALESCE_MS: "200",
      AIRLOCK_MONITOR_PING_MS: "60000",
      AIRLOCK_MONITOR_BACKSTOP_MS: "60000",
    },
  });
  await ready(d);
  try {
    env.issue("sender", "pi:sender");
    env.issue("recv", "pi:recv");
    env.call("recv", "listen", "on");
    const piPkg = stagePiPackage();
    env.call(
      "op",
      "grant",
      "adapter",
      "pi:recv",
      "--project",
      "lab",
      "--package",
      piPkg.sha,
      "--out",
      join(env.dir, "recv-adapter"),
    );

    const fake = makeFakePi();
    let shimReady = false;
    const handle = createPiDeliveryShim(fake.api, {
      extensionsBin: extBin,
      stagedPackageDir: piPkg.stagedDir,
      packageDigest: piPkg.sha,
      root: env.root,
      profile: join(env.dir, "recv-adapter"),
      mode: "digest",
      setListen: (state) => {
        env.call("recv", "listen", state);
      },
      onReady: () => {
        shimReady = true;
      },
    });

    const uiCtx = fake.ctx(true);
    await fake.emit("session_start", uiCtx);
    await waitFor(() => (shimReady ? true : undefined));

    await fake.emit("agent_start", uiCtx);
    await delay(150);
    env.call(
      "sender",
      "send",
      "pi:recv",
      "--priority",
      "urgent",
      "--subject",
      "steer-now",
      "--body",
      "urgent-mid-turn",
    );
    const steer = await waitFor(() => fake.sent[0]);
    assert.equal(steer.options.deliverAs, "steer");
    assert.equal(steer.options.triggerTurn, true);
    assert.match(steer.payload.content, /\[agent-bus untrusted-message/);
    assert.match(steer.payload.content, /owner > dispatcher > agent/);
    assert.match(steer.payload.content, /urgent-mid-turn/);

    await delay(80);
    let inbox = z
      .array(z.record(z.string(), z.unknown()))
      .parse(env.call("recv", "inbox")["messages"]);
    assert.equal(inbox.length, 1, "no auto-ACK after L3 steer");

    // Non-urgent mail while still in turn stays held even with L3 enabled.
    env.call(
      "sender",
      "send",
      "pi:recv",
      "--subject",
      "normal-held",
      "--body",
      "wait-for-idle",
    );
    await delay(360);
    assert.equal(fake.sent.length, 1, "normal mail held mid-turn");

    await fake.emit("agent_end", uiCtx);
    const idle = await waitFor(() => fake.sent[1]);
    assert.equal(idle.options.deliverAs, "followUp");
    assert.equal(idle.options.triggerTurn, true);
    assert.match(idle.payload.content, /normal-held/);

    inbox = z
      .array(z.record(z.string(), z.unknown()))
      .parse(env.call("recv", "inbox")["messages"]);
    assert.equal(inbox.length, 2, "no auto-ACK after idle followUp");

    await fake.emit("session_shutdown", uiCtx);
    assert.equal(handle.isRunning(), false);
  } finally {
    d.kill("SIGTERM");
    await ended(d);
  }
});
