import {
  distinct,
  obj,
  ref,
  guard,
  visible,
  gap,
  unavailable,
  issue,
} from "../sdk/safe.ts";

/**
 * Agy headless stream-json decoder (ticket 28, agy CLI 1.5.31).
 * Accepts:
 * 1) Live `agy -p --output-format stream-json` NDJSON shape:
 *    - `{"event":"init","conversation_id":...,"init":{...}}`
 *    - `{"event":"step_update","step_update":{"conversation_id":...,...}}`
 *    - `{"event":"result","result":{"conversation_id":...,"status":"SUCCESS"|"ERROR","response":...,"num_turns":N}}`
 * 2) Synthetic fixture shape:
 *    - `{"type":"init","conversation_id":...}`
 *    - `{"type":"result","conversation_id":...,"turn":N,"status":"success"|"error","response":...}`
 * Interactive protobuf stores are out of scope.
 */
export function agy(session: string) {
  const once = distinct();
  let seq = 0,
    ready = false;
  return guard((x) => {
    if (!obj(x)) return gap();
    // Live agy 1.5.31 stream-json shape (`event` discriminator)
    if (typeof x["event"] === "string") {
      const ev = x["event"];
      if (ev === "init") {
        ready = !ready && ref(session) && x["conversation_id"] === session;
        return ready ? [] : unavailable();
      }
      if (!ready) return unavailable();
      if (ev === "step_update") {
        const su = x["step_update"];
        if (!obj(su) || su["conversation_id"] !== session) return gap();
        return [];
      }
      if (ev === "result") {
        const res = x["result"];
        if (!obj(res) || res["conversation_id"] !== session) return gap();
        const turns = res["num_turns"];
        const key =
          typeof turns === "number" && Number.isSafeInteger(turns) && turns > 0
            ? "live:" + String(turns)
            : "live:final";
        const seen = once(key, x);
        if (seen) return seen;
        const st =
          typeof res["status"] === "string" ? res["status"].toUpperCase() : "";
        if (st === "ERROR") return issue("");
        return st === "SUCCESS" && typeof res["response"] === "string"
          ? visible(res["response"])
          : gap();
      }
      return gap();
    }
    // Synthetic fixture shape (`type` discriminator)
    if (x["type"] === "init") {
      ready = !ready && ref(session) && x["conversation_id"] === session;
      return ready ? [] : unavailable();
    }
    if (!ready) return unavailable();
    if (x["type"] !== "result") return [];
    if (x["conversation_id"] !== session) return gap();
    const i = x["turn"];
    if (typeof i !== "number" || !Number.isSafeInteger(i)) return gap();
    const seen = once(String(i), x);
    if (seen) return seen;
    if (i !== seq + 1) return gap();
    seq++;
    if (x["status"] === "error") return issue("");
    return x["status"] === "success" && typeof x["response"] === "string"
      ? visible(x["response"])
      : gap();
  });
}
export const decoder = agy;
