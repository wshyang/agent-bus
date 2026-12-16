import { activity } from "./activity.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { Decoder } from "./safe.ts";
import { send, start, receive, object } from "./channel.ts";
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
  if (hello["sample"] === true) {
    if (
      typeof hello["session"] !== "string" ||
      !Array.isArray(x["records"]) ||
      x["records"].length > 64 ||
      typeof x["ticket"] !== "string"
    )
      throw Error();
    const decode = factory(hello["session"].slice(harness.length + 1));
    if (x["real"] === true) {
      const events = [];
      const flags: boolean[] = [];
      let unknown = 0;
      let crash = false;
      let privacyFail = false;
      const leakRe =
        /\b(?:sk-|ghp_|bearer|password|token|secret|api.?key)|\w\s*=|\$\{?\w+/iu;
      for (const v of x["records"]) {
        try {
          const evs = decode(v);
          const isUnknown = evs.some(
            (e) => e.kind === "gap" || e.kind === "unavailable",
          );
          flags.push(isUnknown);
          if (isUnknown) unknown++;
          for (const e of evs) {
            if (e.kind === "excerpt" && leakRe.test(e.text)) privacyFail = true;
            events.push(e);
          }
        } catch {
          crash = true;
          flags.push(true);
        }
      }
      // Never forward suspect excerpts across supervisor IPC on privacy
      // failure or crash: emit a content-free failure report instead.
      const outEvents = privacyFail || crash ? [] : events;
      const stats: Record<string, unknown> = {
        events: outEvents.length,
        bytes: Buffer.byteLength(JSON.stringify(outEvents)),
        records: x["records"].length,
        unknown,
        flags,
      };
      if (crash) stats["crash"] = true;
      if (privacyFail) stats["privacyFail"] = true;
      const body: Record<string, unknown> = {
        ticket: x["ticket"],
        events: outEvents,
        stats,
      };
      if (typeof x["version"] === "string") body["version"] = x["version"];
      send({
        action: "publish",
        args: { body: JSON.stringify(body) },
        op: hello["nonce"],
      });
      process.stdin.destroy();
      return;
    }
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
