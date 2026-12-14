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
