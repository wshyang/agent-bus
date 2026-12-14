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
export function agy(session: string) {
  const once = distinct();
  let seq = 0,
    ready = false;
  return guard((x) => {
    if (!obj(x)) return gap();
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
