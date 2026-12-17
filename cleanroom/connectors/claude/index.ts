import {
  DeliveryMonitorClient,
  type DigestFrame,
  type WakeFrame,
} from "../../adapters/sdk/monitor.ts";

// Claude Code delivery monitor shim (Task 5.1, zero MCP):
// Claude Code lifecycle hooks (`SessionStart`/`Stop`) only fire at turn
// boundaries, not spontaneously while an interactive session sits idle.
// This shim therefore runs the persistent `extensions.ts monitor` client in
// the background (zero polling turns) and supports two delivery seams:
//   1. Native idle callback (`onIdleInject` / `onIdleNotify`) when a host-side
//      idle notification/input seam is wired;
//   2. Turn-boundary hook drain (`drainPendingForHook`) for `SessionStart`/`Stop`
//      hook fallback, confirming `delivered` only when the hook consumes the
//      framed digest (never auto-ACKing).
export interface ClaudeShimConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  ownerPid?: number;
  mode?: "wake" | "digest";
  role?: string;
  subagent?: boolean;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onReady?: () => void;
  onIdleNotify?: (frame: WakeFrame) => void;
  onIdleInject?: (frame: DigestFrame) => boolean | Promise<boolean>;
  onRevoke?: (reason: string) => void;
}

export interface ClaudeShimHandle {
  start(): void;
  setBusy(busy: boolean): void;
  drainPendingForHook(): DigestFrame | null;
  isRunning(): boolean;
  stop(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createClaudeDeliveryShim(
  config: ClaudeShimConfig,
): ClaudeShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let pendingHookDigest: DigestFrame | null = null;
  let revoked = false;
  let busy = false;

  const isSubagent =
    config.subagent === true ||
    config.role === "subagent" ||
    process.env["AGENT_BUS_SUBAGENT"] === "1";

  const stop = () => {
    pendingHookDigest = null;
    if (!client) return;
    const c = client;
    client = null;
    c.stop();
  };

  const start = () => {
    if (isSubagent || revoked || client) return;
    const opts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: config.mode ?? "wake",
      isAlive: () =>
        config.ownerPid !== undefined ? pidAlive(config.ownerPid) : true,
      onReady: () => {
        client?.setBusy(busy);
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        config.onIdleNotify?.(frame);
      },
      onDigest: (frame: DigestFrame) => {
        if (config.onIdleInject) {
          void Promise.resolve(config.onIdleInject(frame))
            .then((accepted) => {
              if (accepted) client?.confirm(frame.batchId);
            })
            .catch(() => {
              /* leave unconfirmed */
            });
          return;
        }
        // Hook-fallback path: hold until the next SessionStart/Stop hook drains it.
        pendingHookDigest = frame;
      },
      onRevoke: (reason: string) => {
        revoked = true;
        pendingHookDigest = null;
        client = null;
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
    client = new DeliveryMonitorClient(opts);
    client.start();
  };

  return {
    start,
    setBusy: (b: boolean) => {
      busy = b;
      client?.setBusy(b);
    },
    drainPendingForHook: () => {
      const d = pendingHookDigest;
      if (!d) return null;
      pendingHookDigest = null;
      client?.confirm(d.batchId);
      return d;
    },
    isRunning: () => client !== null && !client.isStopped,
    stop,
  };
}
