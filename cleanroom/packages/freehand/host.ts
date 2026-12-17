import { activity } from "./activity.ts";
import { identity } from "./reader.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { Decoder, Event } from "./safe.ts";
import { send, start, receive, object } from "./channel.ts";

function fileStamp(s: Stats): string {
  if (
    !s.isFile() ||
    s.nlink !== 1 ||
    (process.platform !== "win32" &&
      (s.uid !== process.getuid?.() || (s.mode & 0o022) !== 0))
  )
    throw Error("invalid source handle");
  return [s.dev, s.ino, s.birthtimeMs].join(":");
}

const LEAK_RE =
  /\b(?:sk-|ghp_|bearer|password|token|secret|api.?key)|\w\s*=|\$\{?\w+/iu;

export async function host(
  harness: string,
  factory: (session: string) => Decoder,
) {
  const hello = await start();
  const x = await receive();
  if (hello["metadata"] === true) {
    if (typeof x["path"] !== "string") throw Error();
    const sample = activity(x["path"]);
    for (;;) {
      send({ observation: sample() });
      const ok = await receive();
      if (!ok["next"]) return;
      await delay(1000);
    }
  }
  if (hello["bridge"] === true) {
    if (
      typeof hello["session"] !== "string" ||
      typeof x["path"] !== "string" ||
      typeof x["stamp"] !== "string" ||
      typeof x["ticket"] !== "string" ||
      typeof x["grant"] !== "string" ||
      typeof x["version"] !== "string"
    )
      throw Error("invalid bridge request");
    const path = x["path"];
    const approved = x["stamp"];
    const offset =
      typeof x["offset"] === "number" &&
      Number.isSafeInteger(x["offset"]) &&
      x["offset"] >= 0
        ? x["offset"]
        : 0;
    if (identity(path) !== approved) throw Error("source handle changed");
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let rawChunk = "";
    let nextCursor = offset;
    let headerLine: string | undefined;
    let clippedGap = false;
    try {
      const st = fstatSync(fd);
      if (
        fileStamp(st) !== approved ||
        identity(path) !== approved ||
        st.size < offset
      )
        throw Error("source handle fenced");
      // For Pi and Agy when resuming past offset 0, verify line 1 is the bound init/session header.
      if ((harness === "pi" || harness === "agy") && offset > 0) {
        const hbuf = Buffer.alloc(Math.min(8192, st.size));
        const hn = readSync(fd, hbuf, 0, hbuf.length, 0);
        const hlf = hbuf.subarray(0, hn).indexOf(10);
        if (hlf < 0) throw Error(`missing ${harness} session header`);
        headerLine = new TextDecoder("utf8", { fatal: true }).decode(
          hbuf.subarray(0, hlf),
        );
      }
      // Mid-record baseline check: if offset > 0 and byte at offset-1 is not LF,
      // discard the partial tail up to the first LF (emitting a gap) rather than
      // promoting a clipped suffix.
      let midRecord = false;
      if (offset > 0) {
        const prev = Buffer.alloc(1);
        if (readSync(fd, prev, 0, 1, offset - 1) === 1 && prev[0] !== 10)
          midRecord = true;
      }
      const maxRead = Math.min(65536, st.size - offset);
      const buf = Buffer.alloc(maxRead);
      const n = maxRead > 0 ? readSync(fd, buf, 0, maxRead, offset) : 0;
      const stAfter = fstatSync(fd);
      if (fileStamp(stAfter) !== approved || identity(path) !== approved)
        throw Error("source handle changed during read");
      // SPEC.md:1790: LF-complete records ONLY; bounded discard-to-LF for
      // oversized (>64 KiB) records so the reader never stalls indefinitely.
      const slice = buf.subarray(0, n);
      const lastLf = slice.lastIndexOf(10);
      if (lastLf < 0) {
        if (n === 65536) {
          // Oversized record exceeding 64 KiB without LF: discard window + gap.
          nextCursor = offset + n;
          clippedGap = true;
        }
      } else {
        let start = 0;
        if (midRecord) {
          const firstLf = slice.indexOf(10);
          start = firstLf + 1;
          clippedGap = true;
        }
        if (lastLf > start)
          rawChunk = new TextDecoder("utf8", { fatal: true }).decode(
            slice.subarray(start, lastLf),
          );
        nextCursor = offset + lastLf + 1;
      }
    } finally {
      closeSync(fd);
    }
    const decode = factory(hello["session"].slice(harness.length + 1));
    if (headerLine !== undefined) {
      const hObj: unknown = JSON.parse(headerLine);
      if (decode(hObj).length > 0) throw Error("pi session header mismatch");
    }
    const lines = rawChunk
      ? rawChunk.split(/\r?\n/).filter((l) => l.length > 0)
      : [];
    const events: Event[] = [];
    const flags: boolean[] = [];
    let unknown = 0;
    let crash = false;
    let privacyFail = false;
    if (clippedGap) {
      flags.push(true);
      unknown++;
      events.push({ kind: "gap" });
    }
    for (const line of lines) {
      if (Buffer.byteLength(line) > 65536) {
        flags.push(true);
        unknown++;
        if (events.length < 128) events.push({ kind: "gap" });
        continue;
      }
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        flags.push(true);
        unknown++;
        if (events.length < 128) events.push({ kind: "gap" });
        continue;
      }
      try {
        const evs = decode(rec);
        const isUnknown = evs.some(
          (e) => e.kind === "gap" || e.kind === "unavailable",
        );
        flags.push(isUnknown);
        if (isUnknown) unknown++;
        for (const e of evs) {
          if (e.kind === "excerpt" && LEAK_RE.test(e.text)) privacyFail = true;
          if (events.length < 128) events.push(e);
        }
      } catch {
        crash = true;
        flags.push(true);
      }
    }
    const outEvents = privacyFail || crash ? [] : events;
    const stats: Record<string, unknown> = {
      events: outEvents.length,
      bytes: Buffer.byteLength(JSON.stringify(outEvents)),
      records: flags.length,
      unknown,
      flags,
    };
    if (crash) stats["crash"] = true;
    if (privacyFail) stats["privacyFail"] = true;
    send({
      action: "publish",
      args: {
        body: JSON.stringify({
          ticket: x["ticket"],
          grant: x["grant"],
          stamp: approved,
          cursor: offset,
          nextCursor,
          version: x["version"],
          events: outEvents,
          stats,
        }),
      },
      op: hello["nonce"],
    });
    process.stdin.destroy();
    return;
  }
  if (hello["sample"] === true) {
    if (
      typeof hello["session"] !== "string" ||
      !Array.isArray(x["records"]) ||
      x["records"].length > 32 ||
      typeof x["ticket"] !== "string"
    )
      throw Error();
    const decode = factory(hello["session"].slice(harness.length + 1));
    const events = x["records"].flatMap((v: unknown) => decode(v));
    send({
      action: "publish",
      args: { body: JSON.stringify({ ticket: x["ticket"], events }) },
      op: hello["nonce"],
    });
    process.stdin.destroy();
    return;
  }
  if (
    typeof x["native"] !== "string" ||
    harness + ":" + x["native"] !== hello["session"] ||
    !object(x["args"]) ||
    typeof x["action"] !== "string" ||
    !["inbox", "heartbeat", "status", "ack", "send", "signal"].includes(
      x["action"],
    )
  )
    throw Error("unsupported host event");
  send({ action: x["action"], args: x["args"], op: x["op"] ?? hello["nonce"] });
  process.exitCode = 0;
  process.stdin.destroy();
}
