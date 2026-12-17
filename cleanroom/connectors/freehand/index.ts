import { spawn } from "node:child_process";
import { z } from "zod";
import {
  DeliveryMonitorClient,
  type DigestFrame,
  type WakeFrame,
} from "../../adapters/sdk/monitor.ts";

export const freehandHookEvent = z.looseObject({
  event: z.enum(["on_session_start", "pre_bash", "post_bash", "post_turn"]),
  session: z.string().min(1),
  cwd: z.string().optional(),
  command: z.string().optional(),
  exit_code: z.number().optional(),
  duration_s: z.number().optional(),
});
export type FreehandHookEvent = z.infer<typeof freehandHookEvent>;

export function parseFreehandHookEvent(raw: string): FreehandHookEvent {
  return freehandHookEvent.parse(JSON.parse(raw));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface FreehandInteractiveConfig {
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  ownerPid?: number;
  isTTY?: boolean;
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

export interface FreehandShimHandle {
  start(): void;
  isRunning(): boolean;
  stop(): void;
}

// Interactive FreeHand CLI shim: strictly metadata-only `wake` mode.
// FreeHand's `post_turn` hook is observational (blocking=False) and cannot
// spontaneously inject into an idle terminal session, so interactive CLI
// runs zero-polling `wake` notifications + explicit `inbox`/`ack` pull.
export function createFreehandInteractiveShim(
  config: FreehandInteractiveConfig,
): FreehandShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let revoked = false;

  const optedOut =
    config.isTTY === false ||
    config.subagent === true ||
    config.role === "subagent" ||
    process.env["AGENT_BUS_SUBAGENT"] === "1";

  const stop = () => {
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
      mode: "wake",
      isAlive: () =>
        config.ownerPid !== undefined ? pidAlive(config.ownerPid) : true,
      onReady: () => {
        config.onReady?.();
      },
      onWake: (frame: WakeFrame) => {
        config.onWake?.(frame);
      },
      onRevoke: (reason: string) => {
        revoked = true;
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
    isRunning: () => client !== null && !client.isStopped,
    stop,
  };
}

export interface FreehandWrapperConfig extends FreehandInteractiveConfig {
  freehandBin?: string;
  freehandArgs?: readonly string[];
  cwd?: string;
  stdio?: "inherit" | "pipe";
}

// Operator-registered wrapper (PID W): spawns both `freehand` and
// `bin/extensions.ts monitor --mode wake` as live sibling children of W so
// cleanroom's `selfOrDescendant` ancestry check passes without POSIX ppid=1
// reparenting, and tears down the monitor automatically when `freehand` exits.
export function launchFreehandWithMonitor(
  config: FreehandWrapperConfig,
): {
  shim: FreehandShimHandle;
  done: Promise<number>;
  kill: () => void;
} {
  const shim = createFreehandInteractiveShim({
    ...config,
    ownerPid: config.ownerPid ?? process.pid,
  });
  shim.start();
  const child = spawn(
    config.freehandBin ?? "freehand",
    [...(config.freehandArgs ?? [])],
    {
      cwd: config.cwd,
      env: config.env ?? process.env,
      stdio: config.stdio ?? "inherit",
    },
  );
  const done = new Promise<number>((resolve) => {
    child.once("error", () => {
      shim.stop();
      resolve(1);
    });
    child.once("exit", (code) => {
      shim.stop();
      resolve(code ?? 0);
    });
  });
  return {
    shim,
    done,
    kill: () => {
      shim.stop();
      child.kill("SIGTERM");
    },
  };
}

export type FreehandHeadlessRunner = (
  sessionId: string,
  framedDigest: string,
) => Promise<{ ok: boolean; exitCode: number }>;

export function defaultFreehandRunner(
  freehandBin = "freehand",
  cwd?: string,
): FreehandHeadlessRunner {
  return (sessionId: string, framedDigest: string) =>
    new Promise((resolve) => {
      const child = spawn(
        freehandBin,
        ["-p", "-", "--json", "--resume", sessionId],
        {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      child.stdin.end(framedDigest, "utf8");
      child.once("error", () => resolve({ ok: false, exitCode: 1 }));
      child.once("exit", (code) =>
        resolve({ ok: code === 0, exitCode: code ?? 1 }),
      );
    });
}

export interface FreehandHeadlessConfig {
  sessionId: string;
  extensionsBin: string;
  stagedPackageDir: string;
  packageDigest: string;
  root: string;
  profile: string;
  freehandBin?: string;
  cwd?: string;
  runner?: FreehandHeadlessRunner;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onReady?: () => void;
  onDispatched?: (frame: DigestFrame, ok: boolean) => void;
  onRevoke?: (reason: string) => void;
  onError?: (reason: string) => void;
}

// Headless FreeHand worker: consumes policy-gated `digest` frames and pipes
// daemon-framed untrusted payloads to `freehand -p - --json --resume <id>`.
// Confirms `delivered` only on runner acceptance; never auto-ACKs.
export function createFreehandHeadlessWorker(
  config: FreehandHeadlessConfig,
): FreehandShimHandle {
  let client: DeliveryMonitorClient | null = null;
  let revoked = false;
  const run =
    config.runner ?? defaultFreehandRunner(config.freehandBin, config.cwd);

  const stop = () => {
    if (!client) return;
    const c = client;
    client = null;
    c.stop();
  };

  const start = () => {
    if (revoked || client) return;
    const opts: ConstructorParameters<typeof DeliveryMonitorClient>[0] = {
      extensionsBin: config.extensionsBin,
      stagedPackageDir: config.stagedPackageDir,
      packageDigest: config.packageDigest,
      root: config.root,
      profile: config.profile,
      mode: "digest",
      onReady: () => {
        config.onReady?.();
      },
      onDigest: (frame: DigestFrame) => {
        client?.setBusy(true);
        void run(config.sessionId, frame.framedText)
          .then((res) => {
            if (res.ok) client?.confirm(frame.batchId);
            config.onDispatched?.(frame, res.ok);
          })
          .catch(() => {
            config.onDispatched?.(frame, false);
          })
          .finally(() => {
            client?.setBusy(false);
          });
      },
      onRevoke: (reason: string) => {
        revoked = true;
        client = null;
        config.onRevoke?.(reason);
      },
      onError: (reason: string) => {
        revoked = true;
        client = null;
        config.onError?.(reason);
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
    isRunning: () => client !== null && !client.isStopped,
    stop,
  };
}

const DEFAULT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bbus\.sock\b/,
  /\boperator(?:\.json)?\b/,
  /\.airlock\b/,
  /\bAIRLOCK_TOKEN\b/,
  /\bprivateKey\b/,
];

// Optional `pre_bash` guardrail for FreeHand's unsandboxed `bash` tool:
// blocks commands attempting to inspect supervisor bus credential files.
export function checkFreehandPreBash(
  command: string,
  protectedPaths: readonly string[] = [],
): { allow: true } | { allow: false; reason: string } {
  for (const p of protectedPaths) {
    if (p && command.includes(p)) {
      return {
        allow: false,
        reason: `blocked: access to protected bus credential path (${p})`,
      };
    }
  }
  for (const re of DEFAULT_CREDENTIAL_PATTERNS) {
    if (re.test(command)) {
      return {
        allow: false,
        reason: "blocked: bus credential/socket path is restricted",
      };
    }
  }
  return { allow: true };
}
