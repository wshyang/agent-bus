import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Socket } from "node:net";
import { check, fail, hash, owner } from "./common.ts";
import { verified, type Binding, type Caller, type Peer } from "./domain.ts";

// Kernel identity at connect time (phase-1 task 3.2, design D3/D9).
// Managed mode: the daemon spawns the checksummed fd3 helper with the
// accepted socket and forwards the kernel-attested connector pid to the
// executor; the client cannot set it. Standalone mode has no socket: the
// in-process writer is the connector and attestation is the start-time
// recompute alone. Caller.verified is the conjunction, never client input:
//   verified = start-time exact match for the registered incarnation
//              AND (standalone OR a live kernel attestation at connect
//              bound to the registered pid or one of its descendants —
//              F1/HIGH2: a copied token presented by an unrelated
//              process is not the registered principal).
// A matching helper checksum proves byte-integrity against SHA256SUMS
// only. It is NOT provenance: it does not prove who built the binary or
// that its behaviour is honest (see helper/README.md).
const helperHome = fileURLToPath(new URL("../helper/", import.meta.url));
export function helperPath() {
  return (
    process.env["AGENT_BUS_ATTEST_HELPER"] ??
    join(helperHome, "prebuilt", `attest-helper-${process.platform}-${process.arch}`)
  );
}
// Verified once per path per process (daemon start + every accept would
// otherwise re-read and re-hash the helper on the connection hot path).
const verifiedHelpers = new Map<string, string>();
export function verifyHelper(path = helperPath()) {
  const hit = verifiedHelpers.get(path);
  if (hit !== undefined) return hit;
  try {
    const sums = readFileSync(join(helperHome, "SHA256SUMS"), "utf8"),
      base = path.split("/").at(-1) ?? "",
      line = sums
        .trim()
        .split("\n")
        .find((l) => l.endsWith("  prebuilt/" + base));
    check(line, "unverified host");
    const m = /^([0-9a-f]{64})  .+$/.exec(line ?? "");
    check(m, "unverified host");
    const digest = m?.[1] ?? "";
    check(hash(readFileSync(path)) === digest, "unverified host");
    verifiedHelpers.set(path, digest);
    return digest;
  } catch {
    return check(false, "unverified host");
  }
}
export function attestSocket(socket: Socket) {
  verifyHelper();
  return new Promise<number>((resolve, reject) => {
    const child = spawn(helperPath(), [], {
        stdio: ["ignore", "pipe", "pipe", socket],
        env: {},
      }),
      stdout = child.stdout;
    check(stdout, "unverified host");
    let out = "";
    // Spawn+exec of the helper must fit the daemon's per-connection
    // deadline (wire.ts); 4s leaves room for hello + service after it.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("unverified host"));
    }, 4000);
    stdout.setEncoding("utf8");
    stdout.on("data", (d: string) => {
      out += d;
      if (out.length > 64) child.kill();
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("unverified host"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const m = /^([1-9]\d{0,7})\n?$/.exec(out);
      if (code === 0 && m) resolve(Number(m[1]));
      else reject(new Error("unverified host"));
    });
  });
}
// Start-time capture at register: refuse unreadable (owner() fail-closed).
export const captureStart = (pid: string) => owner(pid);
export const startMatches = (p: Peer) => verified(p);
// OS parent-pid fact, same trust basis as owner(): any unreadable
// or invalid pid raises (callers fail closed).
export function parentOf(pid: number): number {
  check(Number.isInteger(pid) && pid > 0, "invalid PID");
  try {
    if (process.platform === "darwin") {
      const ppid = execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2000,
      }).trim();
      check(/^\d+$/.test(ppid));
      return Number(ppid);
    }
    if (process.platform === "win32") {
      const ppid = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();
      check(/^\d+$/.test(ppid));
      return Number(ppid);
    }
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8"),
      f = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    check(f[0] !== "Z" && /^\d+$/.test(f[1] ?? ""));
    return Number(f[1]);
  } catch {
    return fail("unverified host");
  }
}
// True iff attestedPid is the registered pid itself or a descendant
// of it (the harness spawns its CLI connectors). Bounded, cycle-safe,
// fail-closed: any OS-fact failure is false.
export function selfOrDescendant(attestedPid: number, registeredPid: string): boolean {
  if (!/^[1-9]\d{0,7}$/.test(registeredPid)) return false;
  const target = Number(registeredPid),
    seen = new Set<number>();
  let cur = attestedPid;
  for (let hop = 0; hop <= 128; hop++) {
    if (cur === target) return true;
    if (cur <= 1 || seen.has(cur)) return false;
    seen.add(cur);
    try {
      cur = parentOf(cur);
    } catch {
      return false;
    }
  }
  return false;
}
const ZERO = /^0{64}$/;
// Legacy rows registered before start-time capture carry an all-zero
// start. Backfill only from a heartbeat/send of that session (01 Q3d),
// only when the OS capture now succeeds; a nonzero mismatched start is
// never rewritten (pid-reuse refusal preserved).
// Fix-A recovery: front doors route these directly (no describe-liveness preflight) because describe would refuse the very caller send/heartbeat can backfill.
export const recoveryActions: readonly string[] = [
  "heartbeat",
  "send",
  "post",
  "reply",
];
export function backfillStart(p: Peer, action: string) {
  if (!ZERO.test(p.start) || !recoveryActions.includes(action)) return false;
  p.start = captureStart(p.pid);
  return true;
}
// Frozen kernel Caller (D3). No extension op can set it: the object is
// frozen here and verified is recomputed from OS facts, not request data.
// verified describes a peer incarnation; an owner principal (no peer row)
// is authenticated by the operator token and reports verified=false.
export function callerOf(
  who: Binding,
  me: Peer | undefined,
  attestedPid: number | undefined,
  mode: "standalone" | "managed",
): Caller {
  const attested =
    mode === "standalone" ||
    (me !== undefined &&
      attestedPid !== undefined &&
      Number.isInteger(attestedPid) &&
      attestedPid > 0 &&
      selfOrDescendant(attestedPid, me.pid));
  return Object.freeze({
    principal: who.principal,
    kind: who.kind,
    project: who.project,
    session: who.session,
    verified: (me !== undefined && startMatches(me)) && attested,
  });
}
