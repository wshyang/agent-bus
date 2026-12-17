import {
  DeliveryMonitorClient,
  type DigestFrame,
  type WakeFrame,
} from "../../adapters/sdk/monitor.ts";

export interface OpenCodeSessionClient {
  promptAsync(req: {
    path: { id: string };
    body: { parts: Array<{ type: "text"; text: string }> };
  }): Promise<void> | void;
}

export interface OpenCodeHost {
  sessionId: string;
  session: OpenCodeSessionClient;
  notify?(message: string): void;
}

export interface OpenCodeEvent {
  type:
    | "session.idle"
    | "session.status"
    | "session.compacted"
    | "session.deleted";
  properties?: {
    sessionID?: string;
    status?: { type?: string };
  };
}

export interface OpenCodeShimConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  mode?: "wake" | "digest";
  role?: string;
  subagent?: boolean;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onReady?: () => void;
  onWake?: (frame: WakeFrame) => void;
  onRevoke?: (reason: string) => void;
}

export interface OpenCodeShimHandle {
  start(): void;
  onEvent(event: OpenCodeEvent): void;
  isRunning(): boolean;
  stop(): void;
}

export function createOpenCodeDeliveryShim(
  host: OpenCodeHost,
  config: OpenCodeShimConfig,
): OpenCodeShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let revoked = false;
  let busy = false;

  const isSubagent =
    config.subagent === true ||
    config.role === "subagent" ||
    process.env["AGENT_BUS_SUBAGENT"] === "1";

  const start = () => {
    if (isSubagent || revoked || client) return;
    const opts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: config.mode ?? "wake",
      onReady: () => {
        client?.setBusy(busy);
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        host.notify?.(
          `agent-bus: ${frame.count} unread (${frame.priorities.join("/")}) from ${frame.senders.join(", ")}`,
        );
        config.onWake?.(frame);
      },
      onDigest: (frame: DigestFrame) => {
        void Promise.resolve(
          host.session.promptAsync({
            path: { id: host.sessionId },
            body: { parts: [{ type: "text", text: frame.framedText }] },
          }),
        )
          .then(() => {
            client?.confirm(frame.batchId);
          })
          .catch(() => {
            // Leave unconfirmed on promptAsync failure so daemon re-offers.
          });
      },
      onRevoke: (reason: string) => {
        revoked = true;
        client = null;
        host.notify?.(`agent-bus monitor revoked: ${reason}`);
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

  const stop = () => {
    if (!client) return;
    const c = client;
    client = null;
    c.stop();
  };

  const onEvent = (event: OpenCodeEvent) => {
    const sid = event.properties?.sessionID;
    if (sid && sid !== host.sessionId) return;
    if (event.type === "session.deleted") {
      stop();
      return;
    }
    if (event.type === "session.idle" || event.type === "session.compacted") {
      busy = false;
      client?.setBusy(false);
      return;
    }
    if (event.type === "session.status") {
      const st = event.properties?.status?.type;
      if (st === "busy" || st === "running") {
        busy = true;
        client?.setBusy(true);
      } else if (st === "idle") {
        busy = false;
        client?.setBusy(false);
      }
    }
  };

  return {
    start,
    onEvent,
    isRunning: () => client !== null && !client.isStopped,
    stop,
  };
}
