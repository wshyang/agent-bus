import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";

const serverFrame = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ready"),
    session: z.string(),
    project: z.string(),
    mode: z.enum(["wake", "digest"]),
    generation: z.string(),
  }),
  z.strictObject({
    type: z.literal("wake"),
    count: z.int().positive(),
    priorities: z.array(z.enum(["urgent", "normal"])),
    senders: z.array(z.string()),
    subjects: z.array(z.string()),
    unreadIds: z.array(z.string()),
    ts: z.int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("digest"),
    batchId: z.string(),
    messages: z.array(z.record(z.string(), z.json())),
    framedText: z.string(),
    truncated: z.boolean(),
    remaining: z.int().nonnegative(),
    interrupt: z.boolean().optional(),
    ts: z.int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("ping"),
    seq: z.int().positive(),
    ts: z.int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("revoke"),
    reason: z.string(),
  }),
  z.strictObject({
    type: z.literal("eof"),
    reason: z.string(),
  }),
]);

export type MonitorFrame = z.infer<typeof serverFrame>;
export type WakeFrame = Extract<MonitorFrame, { type: "wake" }>;
export type DigestFrame = Extract<MonitorFrame, { type: "digest" }>;
export type ReadyFrame = Extract<MonitorFrame, { type: "ready" }>;

export interface MonitorClientOptions {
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
  isAlive?: () => boolean;
  onReady?: (frame: ReadyFrame) => void;
  onWake?: (frame: WakeFrame) => void;
  onDigest?: (frame: DigestFrame) => void;
  onRevoke?: (reason: string) => void;
  onEof?: (reason: string) => void;
  onError?: (reason: string) => void;
}

export class DeliveryMonitorClient {
  private readonly opts: MonitorClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private revoked = false;
  private busy = false;
  private backoffMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private connectCount = 0;

  constructor(opts: MonitorClientOptions) {
    this.opts = opts;
    this.initialBackoffMs = opts.initialBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.backoffMs = this.initialBackoffMs;
  }

  get connects(): number {
    return this.connectCount;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  start(): void {
    if (this.stopped || this.revoked || this.child) return;
    this.spawnHelper();
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    this.send({ type: "state", busy });
  }

  confirm(batchId: string): void {
    this.send({ type: "confirm", batchId });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.child) {
      this.send({ type: "close" });
      const proc = this.child;
      this.child = null;
      try {
        proc.stdin.end();
      } catch {
        /* ignore */
      }
      proc.kill("SIGTERM");
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (
      !this.child ||
      this.child.killed ||
      this.child.stdin.destroyed ||
      this.child.stdin.writableEnded
    ) {
      return;
    }
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n", () => undefined);
    } catch {
      /* ignore write errors */
    }
  }

  private spawnHelper(): void {
    if (this.stopped || this.revoked) return;
    this.connectCount += 1;
    const argv = [
      this.opts.extensionsBin,
      "monitor",
      this.opts.stagedPackageDir,
      this.opts.packageDigest,
      this.opts.root,
      this.opts.profile,
      this.opts.mode ?? "wake",
    ];
    const child = spawn(this.opts.nodePath ?? process.execPath, argv, {
      env: this.opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => undefined);
    this.child = child;
    let stdoutBuf = "";
    let stderrBuf = "";
    let sawRevoke = false;
    let sawReady = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      let nl = stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf("\n");
        if (!line) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = serverFrame.safeParse(raw);
        if (!parsed.success) continue;
        const frame = parsed.data;
        if (frame.type === "ready") {
          sawReady = true;
          this.backoffMs = this.initialBackoffMs;
          this.send({ type: "state", busy: this.busy });
          this.opts.onReady?.(frame);
        } else if (frame.type === "wake") {
          this.opts.onWake?.(frame);
        } else if (frame.type === "digest") {
          this.opts.onDigest?.(frame);
        } else if (frame.type === "ping") {
          if (this.opts.isAlive ? this.opts.isAlive() : true) {
            this.send({ type: "pong", seq: frame.seq });
          }
        } else if (frame.type === "revoke") {
          sawRevoke = true;
          this.revoked = true;
          this.stopped = true;
          this.opts.onRevoke?.(frame.reason);
        } else if (frame.type === "eof") {
          this.opts.onEof?.(frame.reason);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
    });

    child.once("exit", (code) => {
      if (this.child === child) this.child = null;
      if (sawRevoke || this.revoked || this.stopped) return;
      // Exit code 2 before ready = deterministic auth/policy refusal (no reconnect).
      if (!sawReady && code === 2) {
        this.revoked = true;
        this.stopped = true;
        const msg = stderrBuf.trim() || "monitor refused";
        this.opts.onError?.(msg);
        return;
      }
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.spawnHelper();
      }, delay);
      this.reconnectTimer.unref?.();
    });
  }
}
