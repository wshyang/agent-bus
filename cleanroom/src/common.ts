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
    pidPath = lockPath + "/pid",
    guardPath = lockPath + ".steal",
    deadline = Date.now() + (wait ? 5000 : 0);
  const readPid = (base: string): number | null => {
    try {
      const n = Number(readFileSync(base + "/pid", "utf8").trim());
      return n > 0 ? n : null;
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
      throw e;
    }
  };
  const staleLock = ():
    | { dev: number; ino: number; pid: number | null }
    | undefined => {
    try {
      const st = lstatSync(lockPath),
        pid = readPid(lockPath);
      if (pid !== null) {
        if (pid === process.pid) return undefined;
        try {
          process.kill(pid, 0);
          return undefined;
        } catch (e) {
          if (
            !(e instanceof Error && "code" in e && e.code === "ESRCH")
          )
            return undefined;
        }
      } else if (Date.now() - st.mtimeMs <= 2000) return undefined;
      return { dev: st.dev, ino: st.ino, pid };
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT")
        return undefined;
      throw e;
    }
  };
  const dropOwnedFile = (
    path: string,
    st: { dev: number; ino: number },
  ) => {
    try {
      const cur = lstatSync(path);
      if (cur.dev !== st.dev || cur.ino !== st.ino) return;
      const gone =
        path + ".drop-" + process.pid + "-" +
        randomBytes(4).toString("hex");
      renameSync(path, gone);
      const moved = lstatSync(gone);
      if (moved.dev === st.dev && moved.ino === st.ino) {
        unlinkSync(gone);
      } else if (!existsSync(path)) {
        renameSync(gone, path);
      }
    } catch {}
  };
  const clearGuard = () => {
    try {
      const st = lstatSync(guardPath),
        gpid = Number(readFileSync(guardPath, "utf8").trim()),
        age = Date.now() - st.mtimeMs;
      let dead = false;
      if (gpid > 0) {
        try {
          process.kill(gpid, 0);
        } catch (e) {
          dead =
            e instanceof Error && "code" in e && e.code === "ESRCH";
        }
      }
      if (age > 2000 && (dead || !(gpid > 0)))
        dropOwnedFile(guardPath, st);
    } catch {}
  };
  const create = (): (() => void) | undefined => {
    const tmp =
      lockPath + ".new-" + process.pid + "-" +
      randomBytes(4).toString("hex");
    mkdirSync(tmp, { mode: 0o700 });
    try {
      writeFileSync(tmp + "/pid", String(process.pid), {
        mode: 0o600,
        flag: "wx",
      });
      const st = statSync(tmp);
      if (existsSync(lockPath)) return undefined;
      try {
        renameSync(tmp, lockPath);
      } catch (e) {
        if (
          e instanceof Error &&
          "code" in e &&
          (e.code === "EEXIST" ||
            e.code === "ENOTEMPTY" ||
            e.code === "ENOTDIR" ||
            e.code === "EISDIR")
        )
          return undefined;
        throw e;
      }
      return () => {
        try {
          const cur = lstatSync(lockPath);
          if (cur.dev !== st.dev || cur.ino !== st.ino) return;
          if (
            Number(readFileSync(pidPath, "utf8").trim()) !== process.pid
          )
            return;
          const gone =
            lockPath + ".release-" + process.pid + "-" +
            randomBytes(4).toString("hex");
          renameSync(lockPath, gone);
          rmSync(gone, { recursive: true, force: true });
        } catch {}
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  for (;;) {
    if (existsSync(guardPath)) {
      clearGuard();
      if (Date.now() >= deadline) fail("root busy", 1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      continue;
    }
    const got = create();
    if (got) return got;
    const stale = staleLock();
    if (stale) {
      // Serialize stealers; after renaming, verify the moved dir is still
      // the exact inode+pid judged dead. If not, restore it immediately.
      let fd: number | undefined,
        guardSt: { dev: number; ino: number } | undefined;
      try {
        fd = openSync(guardPath, "wx", 0o600);
        const gst = fstatSync(fd);
        guardSt = { dev: Number(gst.dev), ino: Number(gst.ino) };
        writeFileSync(fd, String(process.pid));
      } catch (e) {
        if (fd !== undefined) {
          closeSync(fd);
          fd = undefined;
          if (guardSt) dropOwnedFile(guardPath, guardSt);
        }
        if (
          !(e instanceof Error && "code" in e && e.code === "EEXIST")
        )
          throw e;
        clearGuard();
      }
      if (fd !== undefined) {
        try {
          closeSync(fd);
          const again = staleLock();
          if (
            again &&
            again.dev === stale.dev &&
            again.ino === stale.ino &&
            again.pid === stale.pid
          ) {
            const moved =
              lockPath + ".stale-" + process.pid + "-" +
              randomBytes(4).toString("hex");
            let renamed = false;
            try {
              renameSync(lockPath, moved);
              renamed = true;
            } catch (e) {
              if (
                !(e instanceof Error && "code" in e && e.code === "ENOENT")
              )
                throw e;
            }
            if (renamed) {
              let same = false;
              try {
                const m = lstatSync(moved),
                  mp = readPid(moved);
                same =
                  m.dev === again.dev &&
                  m.ino === again.ino &&
                  mp === again.pid;
              } catch {}
              if (same) {
                rmSync(moved, { recursive: true, force: true });
                const retry = create();
                if (retry) return retry;
              } else {
                // We moved a live or replaced lock; put it back only if the
                // lock path is still free, otherwise this is a real bug.
                if (!existsSync(lockPath)) {
                  try {
                    renameSync(moved, lockPath);
                  } catch (e) {
                    if (existsSync(lockPath))
                      fail("lock steal conflict", 1);
                    throw e;
                  }
                } else fail("lock steal conflict", 1);
              }
            }
          }
        } finally {
          if (guardSt) dropOwnedFile(guardPath, guardSt);
        }
      }
      if (Date.now() >= deadline) fail("root busy", 1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      continue;
    }
    if (Date.now() >= deadline) fail("root busy", 1);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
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
