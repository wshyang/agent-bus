import {
  DeliveryMonitorClient,
  type DigestFrame,
  type WakeFrame,
} from "../../adapters/sdk/monitor.ts";

// Agy delivery monitor shim (Task 6.1):
// Ports the `hooks/bus-hook.py` Stop-hook `decision: "continue"` flow onto
// the cleanroom `extensions.ts monitor` stream. Subagents and listen-off
// sessions start no waiter. Interactive `agy` stays `hold` (headless-only
// evidence); ACK remains an explicit separate action.
export interface AgyStopDecision {
  decision: "continue";
  reason: string;
  batchId: string;
  count: number;
}

export interface AgyShimConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  mode?: "wake" | "digest";
  role?: string;
  subagent?: boolean;
  listenEnabled?: boolean;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onReady?: () => void;
  onWake?: (frame: WakeFrame) => void;
  onRevoke?: (reason: string) => void;
}

export interface AgyShimHandle {
  start(): void;
  waitForStopContinue(timeoutMs?: number): Promise<AgyStopDecision | null>;
  isRunning(): boolean;
  stop(): void;
}

export function formatStopContinue(frame: DigestFrame): AgyStopDecision {
  return {
    decision: "continue",
    reason: frame.framedText,
    batchId: frame.batchId,
    count: frame.messages.length,
  };
}

export function createAgyDeliveryShim(config: AgyShimConfig): AgyShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let revoked = false;
  let pending: DigestFrame | null = null;
  let waiter: ((frame: DigestFrame | null) => void) | null = null;

  const optedOut =
    config.subagent === true ||
    config.role === "subagent" ||
    config.listenEnabled === false ||
    process.env["AGENT_BUS_SUBAGENT"] === "1";

  const stop = () => {
    pending = null;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(null);
    }
    if (!client) return;
    const c = client;
    client = null;
    c.stop();
  };

  const start = () => {
    if (optedOut || revoked || client) return;
    const opts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: config.mode ?? "wake",
      onReady: () => {
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        config.onWake?.(frame);
      },
      onDigest: (frame: DigestFrame) => {
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(frame);
          return;
        }
        pending = frame;
      },
      onRevoke: (reason: string) => {
        revoked = true;
        stop();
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

  const waitForStopContinue = async (
    timeoutMs = 5000,
  ): Promise<AgyStopDecision | null> => {
    if (optedOut || !client || client.isStopped) return null;
    client.setBusy(false);
    let frame: DigestFrame | null = null;
    if (pending) {
      frame = pending;
      pending = null;
    } else {
      frame = await new Promise<DigestFrame | null>((resolve) => {
        const timer = setTimeout(() => {
          if (waiter) {
            waiter = null;
            resolve(null);
          }
        }, timeoutMs);
        timer.unref?.();
        waiter = (f) => {
          clearTimeout(timer);
          resolve(f);
        };
      });
    }
    if (!frame) return null;
    client.confirm(frame.batchId);
    return formatStopContinue(frame);
  };

  return {
    start,
    waitForStopContinue,
    isRunning: () => client !== null && !client.isStopped,
    stop,
  };
}
