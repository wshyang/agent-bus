import {
  DeliveryMonitorClient,
  type DigestFrame,
  type MonitorClientOptions,
  type WakeFrame,
} from "../../adapters/sdk/monitor.ts";

export interface CmdUI {
  setBadge?(count: number): void;
  notify?(message: string, level?: "info" | "warning"): void;
}

export interface CmdModAPI {
  onSessionStart(handler: (info: { sessionId?: string }) => void): void;
  onSessionEnd(handler: () => void): void;
  sendUserMessage?(body: string): void;
  prompt?: { submit?(body: string): void };
  onRunStart?(handler: (info: { sessionId?: string }) => void): void;
  onRunEnd?(handler: () => void): void;
  ui?: CmdUI;
}

export interface CmdMonitorClient {
  start(): void;
  stop(): void;
  setBusy(busy: boolean): void;
  confirm(batchId: string): void;
  readonly isStopped: boolean;
}

export interface CmdWakeShimConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  mode?: "wake" | "digest";
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  createClient?: (opts: MonitorClientOptions) => CmdMonitorClient;
  onReady?: () => void;
  onWake?: (frame: WakeFrame) => void;
  onDigest?: (frame: DigestFrame) => void;
  onRevoke?: (reason: string) => void;
}

export interface CmdWakeShimHandle {
  isRunning(): boolean;
  unreadCount(): number;
  clearBadge(): void;
  setBusy(busy: boolean): void;
  stop(): void;
}

const INJECT_GUARD_MS = 12000;

function sanitize(text: string, max: number): string {
  const clean = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

// v1.5 `wake` is metadata-only (zero body reads/turns); explicit
// status/inbox/ack/heartbeat stay on the 4-op ceiling. v2 `digest` idle/turn-end
// injection is owner-amended (2026-12-24) and implemented in this shim, but the
// managed daemon/helper still refuse a live hold cmd digest until the 1.98.0 Mod
// canary, native-id/ancestry/reload evidence and hold->canary promotion land
// (add-commandcode-harness tasks 4.2b / 2.1 / 3.x). Synthetic tests do not
// qualify a real host.
export function createCmdWakeShim(
  mod: CmdModAPI,
  config: CmdWakeShimConfig,
): CmdWakeShimHandle {
  let client: CmdMonitorClient | null = null;
  let lease = 0;
  let unread = 0;
  let revoked = false;
  let injecting = false;
  let lastInjectAt = 0;
  let injectTimer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    lease += 1;
    injecting = false;
    if (injectTimer) {
      clearTimeout(injectTimer);
      injectTimer = null;
    }
    if (!client) return;
    const old = client;
    client = null;
    old.stop();
  };

  const injectDigest = (frame: DigestFrame, myLease: number): void => {
    if (lease !== myLease || revoked) return;
    if (injecting || Date.now() - lastInjectAt < INJECT_GUARD_MS) return;
    const hasSink =
      typeof mod.sendUserMessage === "function" ||
      typeof mod.prompt?.submit === "function";
    if (!hasSink) return;
    try {
      if (typeof mod.sendUserMessage === "function") {
        mod.sendUserMessage(frame.framedText);
      } else {
        mod.prompt?.submit?.(frame.framedText);
      }
    } catch {
      // Sink threw: do NOT confirm/arm/notify. The batch stays unconfirmed so
      // the daemon confirm-timeout/EOF tears down and a reconnect re-offers it.
      return;
    }
    injecting = true;
    lastInjectAt = Date.now();
    injectTimer = setTimeout(() => {
      injecting = false;
      injectTimer = null;
    }, INJECT_GUARD_MS);
    client?.confirm(frame.batchId);
    config.onDigest?.(frame);
  };

  const start = () => {
    stop();
    if (revoked) return;
    const myLease = lease;
    const opts: MonitorClientOptions = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: config.mode ?? "wake",
      onReady: () => {
        if (lease !== myLease) return;
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        if (lease !== myLease) return;
        unread = frame.count;
        mod.ui?.setBadge?.(unread);
        const senders = sanitize(frame.senders.join(", "), 80);
        mod.ui?.notify?.(
          `agent-bus: ${frame.count} unread (${frame.priorities.join("/")}) from ${senders} — open inbox to pull`,
          "info",
        );
        config.onWake?.(frame);
      },
      onDigest: (frame: DigestFrame) => {
        if (lease !== myLease) return;
        injectDigest(frame, myLease);
      },
      onRevoke: (reason: string) => {
        if (lease !== myLease) return;
        revoked = true;
        client = null;
        mod.ui?.notify?.(`agent-bus wake monitor revoked: ${reason}`, "warning");
        config.onRevoke?.(reason);
      },
    };
    if (config.nodePath !== undefined) opts.nodePath = config.nodePath;
    if (config.env !== undefined) opts.env = config.env;
    if (config.initialBackoffMs !== undefined) {
      opts.initialBackoffMs = config.initialBackoffMs;
    }
    if (config.maxBackoffMs !== undefined) {
      opts.maxBackoffMs = config.maxBackoffMs;
    }
    const real = new DeliveryMonitorClient(opts);
    client = config.createClient ? config.createClient(opts) : real;
    client.start();
  };

  mod.onSessionStart(() => {
    start();
  });

  mod.onSessionEnd(() => {
    stop();
  });

  mod.onRunStart?.(() => {
    client?.setBusy(true);
  });
  mod.onRunEnd?.(() => {
    client?.setBusy(false);
  });

  return {
    isRunning: () => client !== null && !client.isStopped,
    unreadCount: () => unread,
    clearBadge: () => {
      unread = 0;
      mod.ui?.setBadge?.(0);
    },
    setBusy: (busy: boolean) => {
      client?.setBusy(busy);
    },
    stop,
  };
}
