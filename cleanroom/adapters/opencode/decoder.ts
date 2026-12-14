import { distinct, obj, ref, guard, visible, gap } from "../sdk/safe.ts";
export function opencode(session: string) {
  const once = distinct();
  let seq = 0;
  return guard((x) => {
    if (!obj(x)) return gap();
    if (x["type"] !== "session.text.ended") return [];
    const segment = x["segmentID"],
      msg = x["messageID"];
    if (
      !ref(session) ||
      x["sessionID"] !== session ||
      !ref(segment) ||
      !ref(msg)
    )
      return gap();
    const seen = once(JSON.stringify([segment, msg]), x);
    if (seen) return seen;
    if (x["seq"] !== seq + 1) return gap();
    seq++;
    if (x["role"] !== "assistant" || x["visible"] !== true) return [];
    return typeof x["text"] === "string" ? visible(x["text"]) : gap();
  });
}
export const decoder = opencode;
