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

/**
 * Opencode decoder (task 6.5, ticket 27 + ticket 40 Option A).
 * Accepts:
 * 1) Persisted SQLite/JSONL record shape (`session_message` / `session_v2`):
 *    `{id, session_id, type, seq, data{content:[{type:"text",text} | ...]}}`.
 * 2) Live `opencode v2.5.1 --format json` event-stream shape (ticket 27):
 *    `{type: "step_start"|"text"|"step_finish"|"retry"|"error", sessionID, part?: {...}}`.
 * Reasoning parts are dropped. Unknown record types for this session gap()
 * so drift counters see them.
 */
export function opencode(session: string) {
  const once = distinct();
  let seq: number | null = null;
  let retryStreak = 0;
  return guard((x) => {
    if (!obj(x)) return gap();
    const t = x["type"];
    if (typeof t !== "string") {
      // Session header record (id/slug/directory/...): no event.
      return ref(x["id"]) && typeof x["directory"] === "string" ? [] : gap();
    }
    // Live opencode v2.5.1 JSON event stream (ticket 27): carries `sessionID`.
    // Never trust outer sessionID over nested part.sessionID: fail closed
    // with gap() on mismatch or missing messageID/finalized timestamp.
    if (typeof x["sessionID"] === "string" && x["session_id"] === undefined) {
      const liveSid = x["sessionID"];
      if (!ref(liveSid)) return gap();
      if (liveSid !== session) return [];
      const part = x["part"];
      if (part !== undefined) {
        if (
          !obj(part) ||
          !ref(part["sessionID"]) ||
          part["sessionID"] !== session ||
          !ref(part["messageID"])
        )
          return gap();
      }
      if (t === "step_start") return obj(part) ? [] : gap();
      if (t === "step_finish") {
        if (!obj(part)) return gap();
        retryStreak = 0;
        const reason = part["reason"];
        if (reason === "stop" || reason === "length" || reason === "toolUse")
          return [{ kind: "stopped", reason, streak: 0 }];
        return [];
      }
      if (t === "retry") {
        const attempt =
          typeof x["attempt"] === "number" &&
          Number.isInteger(x["attempt"]) &&
          x["attempt"] > 0
            ? x["attempt"]
            : ++retryStreak;
        retryStreak = attempt;
        return [{ kind: "retry", streak: attempt }];
      }
      if (t === "error") {
        const err = x["error"];
        const msg = obj(err)
          ? [err["message"], err["type"]].find(str) ?? ""
          : "";
        return issue(msg);
      }
      if (t === "text") {
        if (
          !obj(part) ||
          !ref(part["id"]) ||
          part["type"] !== "text" ||
          !obj(part["time"]) ||
          typeof part["time"]["end"] !== "number"
        )
          return gap();
        const seen = once(part["id"], x);
        if (seen) return seen;
        return visible(part["text"]);
      }
      return gap();
    }
    const sid = x["session_id"];
    if (!ref(sid)) return gap();
    if (sid !== session) return [];
    const id = x["id"];
    if (!ref(id)) return gap();
    const s = x["seq"];
    if (typeof s !== "number" || !Number.isInteger(s) || s < 1) return gap();
    const seen = once(id, x);
    if (seen) return seen;
    const unknown = t !== "assistant" && t !== "idle" && t !== "compaction";
    // Before any known frame anchors the base, an unknown frame's
    // seq is not trusted to set it (part.updated frames interleave
    // off-stream): gap without consuming (task 6.5 semantics).
    if (unknown && seq === null) return gap();
    const out: Event[] = [];
    if (seq !== null && s !== seq + 1) out.push(...gap());
    seq = s;
    // Once anchored, unknown types consume their seq slot: the
    // frame is a member of this session's global stream, so
    // leaving seq behind double-gaps the next known record. Its
    // own gap stays distinct from any jump gap already in out.
    if (unknown) return [...out, ...gap()];
    if (t !== "assistant") return out;
    const data = x["data"];
    if (!obj(data)) return [...out, ...gap()];
    const content = data["content"];
    if (!Array.isArray(content)) return [...out, ...gap()];
    const text = content
      .flatMap((b) =>
        obj(b) && b["type"] === "text" && str(b["text"]) ? [b["text"]] : [],
      )
      .join("\n");
    return [...out, ...visible(text)];
  });
}
export const decoder = opencode;
