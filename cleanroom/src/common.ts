import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { z } from "zod";
// Cross-platform testability (see PORTING.md): production stays pinned to
// Linux + Node v24.22.3 unless this env opt-in is set (tests set it).
export const allowUnpinned = () =>
  process.env["AIRLOCK_ALLOW_UNPINNED_RUNTIME"] === "1";
// Windows has no uid/mode bits; elsewhere ownership must match our uid.
export const uidOk = (u: number) =>
  process.platform === "win32" || u === process.getuid?.();
export const modeOk = (m: number) =>
  process.platform === "win32" || !(m & 0o077);
export const key = () => randomBytes(32).toString("hex");
export const id = () => randomBytes(12).toString("hex");
export const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export const bytes = (s: string) => Buffer.byteLength(s);
export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
export const sid = z
  .string()
  .regex(/^(pi|agy|claude|opencode):[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const mode = z.enum(["standalone", "managed"]);
export const marker = z.strictObject({
  // Schema 2 (task 5.6): State gained per-extension ext slices.
  schema: z.literal(2),
  phase: z.enum(["INITIALIZING", "READY"]),
  mode,
  root: name,
  path: z.string(),
  operator: digest,
  peer: z.string().max(256),
});
export type Marker = z.infer<typeof marker>;
export const profile = z.strictObject({
  root: name,
  path: z.string(),
  peer: z.string().max(256),
  token: digest,
  mode,
  wire: z.literal(1),
  runtime: z.string(),
  entry: z.string(),
  privateKey: z.string().optional(),
  kind: z.enum(["owner", "session", "view", "adapter"]),
});
export type Profile = z.infer<typeof profile>;
export const command = z.strictObject({
  action: name,
  op: name,
  args: z.record(name, z.string().max(65536)),
});
export type Command = z.infer<typeof command>;
export const request = z.strictObject({
  root: name,
  token: digest,
  cmd: command,
});
export const result = z.record(z.string(), z.json());
export type Data = z.infer<typeof result>;
export const reply = z.strictObject({
  code: z.int().min(0).max(7),
  data: result,
});
export type Reply = z.infer<typeof reply>;
export class Fault extends Error {
  code: number;
  constructor(msg: string, code = 2) {
    super(msg);
    this.code = code;
  }
}
export function fail(msg: string, code = 2): never {
  throw new Fault(msg, code);
}
export function check(x: unknown, msg = "denied", code = 2): asserts x {
  if (!x) fail(msg, code);
}
// Wire-range guard (slice A2): the reply schema bounds code
// to int 0..7 (above); an extension ctx.fail outside it would
// throw at the daemon worker's reply parse and kill the
// daemon. Normalize at this reply seam to the refusal code 2
// (message preserved) — a bad extension fault fails only its
// own call.
const wireCode = (c: number): number =>
  Number.isInteger(c) && c >= 0 && c <= 7 ? c : 2;
export const error = (e: unknown): Reply =>
  e instanceof Fault
    ? { code: wireCode(e.code), data: { error: e.message } }
    : e instanceof z.ZodError || e instanceof SyntaxError
      ? { code: 2, data: { error: "invalid input or schema" } }
      : { code: 1, data: { error: "local service unavailable" } };
export function file(path: string, limit = 65536) {
  const st = lstatSync(path);
  check(
    st.isFile() &&
      st.nlink === 1 &&
      uidOk(st.uid) &&
      st.size <= limit &&
      realpathSync(path) === path,
    "unsafe file",
  );
  return st;
}
// Scoped open (ticket 35): O_NOFOLLOW refuses a symlink swapped
// in after any pathname checks, and the regular-file / nlink /
// size checks run on fstat of the opened fd, so the bytes read
// are the bytes checked. Callers still do their own containment
// (realpath under an approved root) before calling. When
// `expected` is given (identity captured from a validated
// lstat), the opened fd must be that same file: a replacement
// swapped in between the check and the open is refused and
// nothing is returned.
export function readScoped(
  path: string,
  limit: number,
  expected?: { dev: number; ino: number },
) {
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1, "unsafe file");
    if (expected)
      check(
        st.dev === expected.dev && st.ino === expected.ino,
        "file identity changed",
      );
    check(st.size <= limit, "file exceeds cap");
    const bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, bytes, off, st.size - off, off);
      check(n > 0, "file changed during read");
      off += n;
    }
    return { bytes, stat: st };
  } finally {
    closeSync(fd);
  }
}
// Path-view identity (ticket 34): two spellings name the same
// state iff they resolve to the same dev:inode (stat follows
// symlinks, so /tmp and /private/tmp spellings compare equal
// where they are the same directory). Canonical dev:inode
// comparison, never string equality of caller spellings.
export function samePath(a: string, b: string) {
  try {
    const x = statSync(a),
      y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
export function json(path: string): unknown {
  const st = file(path);
  check(modeOk(st.mode), "private file required");
  return JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(
      // Identity-bound read: a swap between file()'s lstat and
      // the open is refused, not silently read (ticket 34/35).
      readScoped(path, 65536, { dev: st.dev, ino: st.ino }).bytes,
    ),
  );
}
export function save(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
}
export function owner(pid: string) {
  check(/^[1-9]\d{0,7}$/.test(pid), "invalid PID");
  try {
    if (process.platform === "darwin") {
      const ps = (o: string) =>
        execFileSync("/bin/ps", ["-o", o, "-p", pid], {
          encoding: "utf8",
          timeout: 2000,
        }).trim();
      check(ps("state=")[0] !== "Z");
      check(Number(ps("uid=")) === process.getuid?.());
      const start = ps("lstart=");
      check(start);
      return hash("darwin:" + pid + ":" + start);
    }
    if (process.platform === "win32") {
      const ticks = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.Ticks`,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();
      check(/^\d+$/.test(ticks));
      return hash("win32:" + pid + ":" + ticks);
    }
    const p = "/proc/" + pid;
    check(lstatSync(p).uid === process.getuid?.());
    const raw = readFileSync(p + "/stat", "utf8"),
      f = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    check(f[0] !== "Z" && f[19]);
    return hash(
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8") +
        pid +
        ":" +
        f[19],
    );
  } catch {
    return fail("unverified host");
  }
}
// Exclusive directory lock. Linux: flock on the dir fd (unchanged semantics,
// released by close). Elsewhere: atomic mkdir lockdir as a *sibling* of dir
// (so storage's in-root allowlist stays clean), pid file inside, stale
// steal when the recorded holder is dead. Returns the release function.
export function dirLock(dir: string, wait = true): () => void {
  if (process.platform === "linux" && existsSync("/usr/bin/flock")) {
    const fd = openSync(dir, "r"),
      l = spawnSync("/usr/bin/flock", ["-w", wait ? "5" : "0", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
        env: {},
      });
    if (l.status !== 0) {
      closeSync(fd);
      fail("root busy", 1);
    }
    return () => closeSync(fd);
  }
  const lockPath = dir + ".lockdir",
    deadline = Date.now() + (wait ? 5000 : 0);
  for (;;) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (e) {
      if (
        !(e instanceof Error) ||
        !("code" in e) ||
        e.code !== "EEXIST"
      )
        throw e;
    }
    let stale = false;
    try {
      const holder = Number(
        readFileSync(lockPath + "/pid", "utf8").trim(),
      );
      if (holder > 0 && holder !== process.pid) {
        try {
          process.kill(holder, 0);
        } catch {
          stale = true;
        }
      }
    } catch {
      stale = Date.now() - statSync(lockPath).mtimeMs > 2000;
    }
    if (stale) {
      const dead = lockPath + ".stale-" + process.pid;
      try {
        renameSync(lockPath, dead);
        rmSync(dead, { recursive: true, force: true });
      } catch {}
      continue;
    }
    if (Date.now() >= deadline) fail("root busy", 1);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  writeFileSync(lockPath + "/pid", String(process.pid), {
    mode: 0o600,
    flag: "wx",
  });
  return () => {
    try {
      unlinkSync(lockPath + "/pid");
      rmdirSync(lockPath);
    } catch {}
  };
}
export function fault(at: string) {
  if (process.env["AIR_TEST_FAULT"] === at)
    process.kill(process.pid, "SIGKILL");
}
export function bounded(s: string, n: number) {
  check(
    bytes(s) <= n && Buffer.from(s).toString() === s && s.trim(),
    "invalid text or byte limit",
  );
  return s.trim();
}
export function num(v: string | undefined, max: number, min = 1) {
  check(
    // R13 (P6 orig-wins): optional leading "+" accepted, as
    // Python int() argparse values were; whitespace/underscore
    // int() forms deliberately not adopted.
    v && /^\+?\d+$/.test(v) && Number(v) <= max && Number(v) >= min,
    "invalid integer",
  );
  return Number(v);
}
export function projectFrame(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}
