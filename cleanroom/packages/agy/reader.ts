import {
  openSync,
  constants,
  lstatSync,
  realpathSync,
  fstatSync,
  readSync,
  closeSync,
  type Stats,
} from "node:fs";
import { gap, unavailable, obj, type Event, type Decoder } from "./safe.ts";
const limit = 65536;
export class Framer {
  data = Buffer.alloc(0);
  dropping = false;
  decode: Decoder;
  constructor(decode: Decoder) {
    this.decode = decode;
  }
  feed(b: Buffer) {
    const out: Event[] = [];
    if (b.length > limit) {
      this.data = Buffer.alloc(0);
      this.dropping = true;
      return gap();
    }
    let i = 0;
    while (i < b.length) {
      const lf = b.indexOf(10, i),
        end = lf < 0 ? b.length : lf,
        v = b.subarray(i, end);
      if (!this.dropping) {
        if (v.length + this.data.length > limit) {
          this.data = Buffer.alloc(0);
          this.dropping = true;
          out.push(...gap());
        } else this.data = Buffer.concat([this.data, v]);
      }
      if (lf < 0) break;
      if (!this.dropping) {
        try {
          const text = new TextDecoder("utf8", { fatal: true }).decode(
            this.data,
          );
          if (
            this.data.length >= limit ||
            text.replace(/\r$/, "").includes("\r")
          )
            throw Error();
          const events = this.decode(JSON.parse(text));
          if (out.length < 128) out.push(...events);
          else if (out.length === 128) out.push(...gap());
        } catch {
          if (out.length < 129) out.push(...gap());
        }
      }
      this.data = Buffer.alloc(0);
      this.dropping = false;
      i = end + 1;
    }
    return out;
  }
}
function stamp(s: Stats) {
  if (
    !s.isFile() ||
    s.nlink !== 1 ||
    (process.platform !== "win32" &&
      (s.uid !== process.getuid?.() || (s.mode & 0o022) !== 0))
  )
    throw Error();
  return [s.dev, s.ino, s.birthtimeMs].join(":");
}
export function identity(path: string) {
  if (realpathSync(path) !== path) throw Error();
  return stamp(lstatSync(path));
}
export function tail(
  path: string,
  approved: string,
  allowed: () => boolean,
  decoder: Decoder,
) {
  let last = -Infinity,
    pos = -1,
    dead = false;
  const f = new Framer(decoder);
  return (now: number): Event[] => {
    if (!allowed()) {
      if (pos !== -1) dead = true;
      f.data = Buffer.alloc(0);
      return unavailable();
    }
    if (dead || !Number.isFinite(now)) return unavailable();
    if (now - last < 1000) return [];
    last = now;
    try {
      if (identity(path) !== approved) throw Error();
      const fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        function verify() {
          const s = fstatSync(fd);
          if (
            !allowed() ||
            stamp(s) !== approved ||
            identity(path) !== approved ||
            s.size < pos
          )
            throw Error();
          return s.size;
        }
        const size = verify(),
          b = Buffer.alloc(limit);
        if (pos < 0) {
          const count = readSync(fd, b, 0, Math.min(limit - 1, size), 0),
            lf = b.subarray(0, count).indexOf(10);
          if (lf < 0) throw Error();
          const header: unknown = JSON.parse(
            new TextDecoder("utf8", { fatal: true }).decode(b.subarray(0, lf)),
          );
          if (
            !obj(header) ||
            header["type"] !== "session" ||
            decoder(header).length
          )
            throw Error();
          pos = size;
          if (count === size) f.dropping = b[count - 1] !== 10;
          else {
            verify();
            if (readSync(fd, b, 0, 1, size - 1) !== 1) throw Error();
            f.dropping = b[0] !== 10;
          }
          verify();
          return [];
        }
        const n = readSync(fd, b, 0, Math.min(size - pos, limit), pos);
        pos += n;
        verify();
        return f.feed(b.subarray(0, n));
      } finally {
        closeSync(fd);
      }
    } catch {
      dead = true;
      f.data = Buffer.alloc(0);
      return gap();
    }
  };
}
