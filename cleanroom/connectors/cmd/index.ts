import { DeliveryMonitorClient, type WakeFrame } from "../../adapters/sdk/monitor.ts";

export interface CmdUI {
  setBadge?(count: number): void;
  notify?(message: string, level?: "info" | "warning"): void;
}

export interface CmdModAPI {
  onSessionStart(handler: (info: { sessionId?: string }) => void): void;
  onSessionEnd(handler: () => void): void;
  ui?: CmdUI;
}

export interface CmdWakeShimConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onReady?: () => void;
  onWake?: (frame: WakeFrame) => void;
  onRevoke?: (reason: string) => void;
}

export interface CmdWakeShimHandle {
  isRunning(): boolean;
  unreadCount(): number;
  clearBadge(): void;
  stop(): void;
}

function sanitize(text: string, max: number): string {
  const clean = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

// Command Code v1.5 notify-only shim: strictly metadata-only `wake` mode.
// Zero background body reads, zero model input, zero model turns.
// Explicit status/inbox/ack/heartbeat remain on the existing 4-op ceiling.
// Framed idle `digest` injection (v2) is separately gated on the 1.98.0 Mod
// canary and owner injection-policy amendment (add-commandcode-harness).
export function createCmdWakeShim(
  mod: CmdModAPI,
  config: CmdWakeShimConfig,
): CmdWakeShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let lease = 0;
  let unread = 0;
  let revoked = false;

  const stop = () => {
    lease += 1;
    if (!client) return;
    const old = client;
    client = null;
    old.stop();
  };

  const start = () => {
    // Fence reload/re-start: stop and drain any prior instance first.
    stop();
    if (revoked) return;
    const myLease = lease;
    const opts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: "wake",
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
    client = new DeliveryMonitorClient(opts);
    client.start();
  };

  mod.onSessionStart(() => {
    start();
  });

  mod.onSessionEnd(() => {
    stop();
  });

  return {
    isRunning: () => client !== null && !client.isStopped,
    unreadCount: () => unread,
    clearBadge: () => {
      unread = 0;
      mod.ui?.setBadge?.(0);
    },
    stop,
  };
}
