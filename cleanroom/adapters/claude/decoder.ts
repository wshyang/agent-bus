import {
  distinct,
  obj,
  ref,
  guard,
  visible,
  gap,
  issue,
  str,
  type Event,
} from "../sdk/safe.ts";
export function diagnose(x: unknown): Event[] {
  if (!obj(x)) return [];
  if (x["isApiErrorMessage"] === true) {
    const m = x["message"];
    return issue([obj(m) ? m["content"] : null, x["content"]].find(str) ?? "");
  }
  const sub = x["subtype"];
  if (
    x["type"] === "system" &&
    str(sub) &&
    [
      "api_error",
      "error",
      "system_error",
      "network_error",
      "rate_limit_error",
    ].includes(sub)
  )
    return issue([x["error"], x["message"], sub].find(str) ?? "");
  return [];
}
export function claude(session: string) {
  const pending = new Map<string, { text: string; index: number }>(),
    done = new Set<string>(),
    once = distinct();
  return guard((x) => {
    if (!obj(x)) return gap();
    const type = x["hook_event_name"];
    if (type !== "MessageDisplay" && type !== "StopFailure") return [];
    if (!ref(session) || x["session_id"] !== session) return gap();
    if (type === "StopFailure") return issue("");
    // Ticket 26 live capture (Claude Code 2.1.348): real MessageDisplay
    // payloads carry `delta` (string) + `final` (boolean), whereas the
    // synthetic fixture shape uses `text` (string) + `last` (boolean).
    // Require a matching pair so malformed mixed shapes still gap().
    const hasLive =
      typeof x["delta"] === "string" && typeof x["final"] === "boolean";
    const hasSynth =
      typeof x["text"] === "string" && typeof x["last"] === "boolean";
    const turn = x["turn_id"],
      msg = x["message_id"],
      i = x["index"],
      s = hasLive ? x["delta"] : hasSynth ? x["text"] : undefined,
      isFinal = hasLive ? x["final"] : hasSynth ? x["last"] : undefined;
    if (
      !ref(turn) ||
      !ref(msg) ||
      typeof s !== "string" ||
      typeof i !== "number" ||
      !Number.isInteger(i) ||
      typeof isFinal !== "boolean"
    )
      return gap();
    const k = JSON.stringify([turn, msg]),
      old = once(k + "#" + i, x);
    if (old && !old.length) return [];
    const value = pending.get(k) ?? { text: "", index: 0 };
    if (
      old ||
      done.has(k) ||
      i !== value.index ||
      i >= 64 ||
      (!pending.has(k) && pending.size >= 8) ||
      Buffer.byteLength(s + value.text) > 8192
    ) {
      pending.delete(k);
      if (done.size < 2048) done.add(k);
      return gap();
    }
    value.index++;
    value.text += s;
    if (!isFinal) {
      pending.set(k, value);
      return [];
    }
    pending.delete(k);
    done.add(k);
    return visible(value.text);
  });
}
export const decoder = claude;
