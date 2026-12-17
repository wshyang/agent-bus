import { DeliveryMonitorClient, type DigestFrame, type WakeFrame } from "../../adapters/sdk/monitor.ts";

export interface PiUI {
  notify?(message: string, level?: "info" | "warning" | "error"): void;
}

export interface PiSessionManager {
  getSessionId?(): string;
}

export interface PiExtensionContext {
  hasUI?: boolean;
  ui?: PiUI;
  sessionManager?: PiSessionManager;
}

export interface PiMessagePayload {
  customType: string;
  content: string;
  display: boolean;
  details: Record<string, unknown>;
}

export interface PiSendOptions {
  triggerTurn: boolean;
  deliverAs: "followUp" | "steer";
}

export interface PiExtensionAPI {
  on(
    event: string,
    handler: (event: unknown, ctx?: PiExtensionContext) => void | Promise<void>,
  ): void;
  registerCommand(
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx?: PiExtensionContext) => void | Promise<void>;
    },
  ): void;
  sendMessage(payload: PiMessagePayload, options: PiSendOptions): void;
}

export interface PiShimConfig {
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
  setListen?: (state: "on" | "off") => void | Promise<void>;
  onReady?: () => void;
  onRevoke?: (reason: string) => void;
}

export interface PiShimHandle {
  isRunning(): boolean;
  stop(): void;
}

function sanitizePreview(text: string, max: number): string {
  const cleaned = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function createPiDeliveryShim(
  pi: PiExtensionAPI,
  config: PiShimConfig,
): PiShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let lastCtx: PiExtensionContext | undefined;
  let optedOut = false;
  let revoked = false;
  let compacting = false;
  let inTurn = false;

  const syncBusy = () => {
    client?.setBusy(inTurn || compacting);
  };

  const startMonitor = (ctx?: PiExtensionContext) => {
    if (ctx) lastCtx = ctx;
    if (client || revoked) return;
    const isSubagent =
      config.subagent === true ||
      config.role === "subagent" ||
      process.env["AGENT_BUS_SUBAGENT"] === "1";
    const hasUI = lastCtx?.hasUI ?? false;
    if (isSubagent || !hasUI) {
      optedOut = true;
      return;
    }
    const mode = config.mode ?? "wake";
    const monitorOpts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode,
      onReady: () => {
        syncBusy();
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        const senders = sanitizePreview(frame.senders.join(", "), 80);
        const prio = frame.priorities.join("/");
        lastCtx?.ui?.notify?.(
          `agent-bus: ${frame.count} unread (${prio}) from ${senders} — run inbox to read`,
          "info",
        );
      },
      onDigest: (frame: DigestFrame) => {
        // L3 urgent interrupt steers mid-turn; idle/non-interrupt mail stays followUp.
        // Confirm only after sendMessage succeeds; ACK remains an explicit separate action.
        const deliverAs =
          frame.interrupt === true && inTurn ? "steer" : "followUp";
        try {
          pi.sendMessage(
            {
              customType: "agent-bus",
              content: frame.framedText,
              display: true,
              details: {
                batchId: frame.batchId,
                count: frame.messages.length,
                truncated: frame.truncated,
                remaining: frame.remaining,
              },
            },
            { triggerTurn: true, deliverAs },
          );
          client?.confirm(frame.batchId);
        } catch {
          // Leave batch unconfirmed so daemon does not commit delivered marks.
        }
      },
      onRevoke: (reason: string) => {
        revoked = true;
        client = null;
        lastCtx?.ui?.notify?.(`agent-bus monitor revoked: ${reason}`, "warning");
        config.onRevoke?.(reason);
      },
    };
    if (config.nodePath !== undefined) monitorOpts.nodePath = config.nodePath;
    if (config.env !== undefined) monitorOpts.env = config.env;
    if (config.initialBackoffMs !== undefined) {
      monitorOpts.initialBackoffMs = config.initialBackoffMs;
    }
    if (config.maxBackoffMs !== undefined) {
      monitorOpts.maxBackoffMs = config.maxBackoffMs;
    }
    client = new DeliveryMonitorClient(monitorOpts);
    client.start();
  };

  const stopMonitor = () => {
    if (!client) return;
    const c = client;
    client = null;
    c.stop();
  };

  pi.on("session_start", (_ev, ctx) => {
    startMonitor(ctx);
  });

  pi.on("agent_start", () => {
    inTurn = true;
    syncBusy();
  });

  pi.on("turn_start", () => {
    inTurn = true;
    syncBusy();
  });

  pi.on("agent_end", () => {
    inTurn = false;
    syncBusy();
  });

  pi.on("turn_end", () => {
    inTurn = false;
    syncBusy();
  });

  pi.on("session_before_compact", () => {
    compacting = true;
    syncBusy();
  });

  pi.on("session_compact", () => {
    compacting = false;
    syncBusy();
  });

  pi.on("session_shutdown", () => {
    stopMonitor();
  });

  pi.registerCommand("bus-listen", {
    description: "Toggle cleanroom agent-bus delivery listening (on|off)",
    handler: async (args, ctx) => {
      if (ctx) lastCtx = ctx;
      const arg = args.trim().toLowerCase();
      if (arg !== "on" && arg !== "off") {
        lastCtx?.ui?.notify?.("Usage: /bus-listen on|off", "warning");
        return;
      }
      await config.setListen?.(arg);
      if (arg === "on" && !optedOut && !revoked && !client) {
        startMonitor(lastCtx);
      }
      lastCtx?.ui?.notify?.(`agent-bus listen=${arg}`, "info");
    },
  });

  return {
    isRunning: () => client !== null && !client.isStopped,
    stop: stopMonitor,
  };
}
