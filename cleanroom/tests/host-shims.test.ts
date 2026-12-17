import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ended, lab, parse, ready, temp } from "./util.ts";
import { createCmdWakeShim } from "../connectors/cmd/index.ts";
import { createOpenCodeDeliveryShim } from "../connectors/opencode/index.ts";
import { createClaudeDeliveryShim } from "../connectors/claude/index.ts";
import { createAgyDeliveryShim } from "../connectors/agy/index.ts";
import type { WakeFrame } from "../adapters/sdk/monitor.ts";

const extBin = join(process.cwd(), "bin/extensions.ts");

function stageHostPackage(host: string) {
  const pkgSrc = join(process.cwd(), "packages", host);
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

test("cmd v1.5 wake shim: metadata-only badge + notify, zero body leak, clean reload/end", async () => {
  const env = lab("managed");
  const d = spawn(process.execPath, env.args("op", "daemon", "start"), {
    stdio: "pipe",
    env: {
      ...process.env,
      AIRLOCK_MONITOR_COALESCE_MS: "100",
      AIRLOCK_MONITOR_PING_MS: "60000",
      AIRLOCK_MONITOR_BACKSTOP_MS: "60000",
    },
  });
  await ready(d);
  try {
    env.issue("sender", "pi:sender");
    env.issue("cmdpeer", "cmd:one");
    env.call("cmdpeer", "listen", "on");
    const cmdPkg = stageHostPackage("cmd");
    env.call(
      "op",
      "grant",
      "adapter",
      "cmd:one",
      "--project",
      "lab",
      "--package",
      cmdPkg.sha,
      "--out",
      join(env.dir, "cmd-adapter"),
    );

    let onStart: ((info: { sessionId?: string }) => void) | undefined;
    let onEnd: (() => void) | undefined;
    const badges: number[] = [];
    const notices: string[] = [];
    const wakes: WakeFrame[] = [];
    let isReady = false;

    const handle = createCmdWakeShim(
      {
        onSessionStart: (h) => {
          onStart = h;
        },
        onSessionEnd: (h) => {
          onEnd = h;
        },
        ui: {
          setBadge: (n) => badges.push(n),
          notify: (m) => notices.push(m),
        },
      },
      {
        extensionsBin: extBin,
        stagedPackageDir: cmdPkg.stagedDir,
        packageDigest: cmdPkg.sha,
        root: env.root,
        profile: join(env.dir, "cmd-adapter"),
        onReady: () => {
          isReady = true;
        },
        onWake: (w) => wakes.push(w),
      },
    );

    onStart?.({ sessionId: "one" });
    await waitFor(() => (isReady ? true : undefined));
    assert.equal(handle.isRunning(), true);

    env.call(
      "sender",
      "send",
      "cmd:one",
      "--subject",
      "cmd-alert",
      "--body",
      "TOP-SECRET-BODY-NO-LEAK",
    );
    const w = await waitFor(() => wakes[0]);
    assert.equal(w.count, 1);
    assert.equal(handle.unreadCount(), 1);
    assert.equal(badges.at(-1), 1);
    assert.equal(
      notices.some((n) => n.includes("TOP-SECRET-BODY-NO-LEAK")),
      false,
    );

    handle.clearBadge();
    assert.equal(handle.unreadCount(), 0);
    onEnd?.();
    assert.equal(handle.isRunning(), false);
  } finally {
    d.kill("SIGTERM");
    await ended(d);
  }
});

test("opencode, claude, and agy shims: idle promptAsync, hook drain, Stop decision:continue, subagent opt-out", async () => {
  const env = lab("managed");
  const d = spawn(process.execPath, env.args("op", "daemon", "start"), {
    stdio: "pipe",
    env: {
      ...process.env,
      AIRLOCK_DELIVERY_DIGEST_HOSTS: "opencode,claude,agy",
      AIRLOCK_MONITOR_COALESCE_MS: "120",
      AIRLOCK_MONITOR_PING_MS: "60000",
      AIRLOCK_MONITOR_BACKSTOP_MS: "60000",
    },
  });
  await ready(d);
  try {
    env.issue("sender", "pi:sender");
    env.issue("oc", "opencode:one");
    env.issue("cl", "claude:one");
    env.issue("ag", "agy:one");
    env.call("oc", "listen", "on");
    env.call("cl", "listen", "on");
    env.call("ag", "listen", "on");

    const ocPkg = stageHostPackage("opencode");
    const clPkg = stageHostPackage("claude");
    const agPkg = stageHostPackage("agy");

    env.call(
      "op",
      "grant",
      "adapter",
      "opencode:one",
      "--project",
      "lab",
      "--package",
      ocPkg.sha,
      "--out",
      join(env.dir, "oc-adapter"),
    );
    env.call(
      "op",
      "grant",
      "adapter",
      "claude:one",
      "--project",
      "lab",
      "--package",
      clPkg.sha,
      "--out",
      join(env.dir, "cl-adapter"),
    );
    env.call(
      "op",
      "grant",
      "adapter",
      "agy:one",
      "--project",
      "lab",
      "--package",
      agPkg.sha,
      "--out",
      join(env.dir, "ag-adapter"),
    );

    // 1. OpenCode shim: busy hold -> idle promptAsync with canonical framing.
    const prompts: string[] = [];
    let ocReady = false;
    const oc = createOpenCodeDeliveryShim(
      {
        sessionId: "one",
        session: {
          promptAsync: (req) => {
            prompts.push(req.body.parts[0]?.text ?? "");
          },
        },
      },
      {
        extensionsBin: extBin,
        stagedPackageDir: ocPkg.stagedDir,
        packageDigest: ocPkg.sha,
        root: env.root,
        profile: join(env.dir, "oc-adapter"),
        mode: "digest",
        onReady: () => {
          ocReady = true;
        },
      },
    );
    oc.start();
    await waitFor(() => (ocReady ? true : undefined));
    oc.onEvent({
      type: "session.status",
      properties: { sessionID: "one", status: { type: "busy" } },
    });
    env.call("sender", "send", "opencode:one", "--subject", "oc1", "--body", "oc-body");
    await delay(200);
    assert.equal(prompts.length, 0);
    oc.onEvent({ type: "session.idle", properties: { sessionID: "one" } });
    const ocPrompt = await waitFor(() => prompts[0]);
    assert.match(ocPrompt, /\[agent-bus untrusted-message/);
    assert.match(ocPrompt, /oc-body/);
    oc.onEvent({ type: "session.deleted", properties: { sessionID: "one" } });
    assert.equal(oc.isRunning(), false);

    // 2. Claude shim: background monitor + turn-boundary hook drain (no MCP) + subagent opt-out.
    const clSub = createClaudeDeliveryShim({
      extensionsBin: extBin,
      stagedPackageDir: clPkg.stagedDir,
      packageDigest: clPkg.sha,
      root: env.root,
      profile: join(env.dir, "cl-adapter"),
      role: "subagent",
    });
    clSub.start();
    assert.equal(clSub.isRunning(), false);

    let clReady = false;
    const cl = createClaudeDeliveryShim({
      extensionsBin: extBin,
      stagedPackageDir: clPkg.stagedDir,
      packageDigest: clPkg.sha,
      root: env.root,
      profile: join(env.dir, "cl-adapter"),
      ownerPid: process.pid,
      mode: "digest",
      onReady: () => {
        clReady = true;
      },
    });
    cl.start();
    await waitFor(() => (clReady ? true : undefined));
    env.call("sender", "send", "claude:one", "--subject", "cl1", "--body", "cl-body");
    const drained = await waitFor(() => cl.drainPendingForHook() ?? undefined);
    assert.match(drained.framedText, /cl-body/);
    assert.equal(cl.drainPendingForHook(), null);
    cl.stop();

    // 3. Agy shim: Stop decision: "continue" + listenEnabled=false opt-out.
    const agOff = createAgyDeliveryShim({
      extensionsBin: extBin,
      stagedPackageDir: agPkg.stagedDir,
      packageDigest: agPkg.sha,
      root: env.root,
      profile: join(env.dir, "ag-adapter"),
      listenEnabled: false,
    });
    agOff.start();
    assert.equal(agOff.isRunning(), false);
    assert.equal(await agOff.waitForStopContinue(50), null);

    let agReady = false;
    const ag = createAgyDeliveryShim({
      extensionsBin: extBin,
      stagedPackageDir: agPkg.stagedDir,
      packageDigest: agPkg.sha,
      root: env.root,
      profile: join(env.dir, "ag-adapter"),
      mode: "digest",
      onReady: () => {
        agReady = true;
      },
    });
    ag.start();
    await waitFor(() => (agReady ? true : undefined));
    const waitPromise = ag.waitForStopContinue(4000);
    env.call("sender", "send", "agy:one", "--subject", "ag1", "--body", "ag-body");
    const stopDecision = await waitPromise;
    assert.ok(stopDecision);
    assert.equal(stopDecision.decision, "continue");
    assert.match(stopDecision.reason, /\[agent-bus untrusted-message/);
    assert.match(stopDecision.reason, /ag-body/);
    ag.stop();
  } finally {
    d.kill("SIGTERM");
    await ended(d);
  }
});
