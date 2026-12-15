import {
  distinct,
  obj,
  ref,
  guard,
  visible,
  gap,
  str,
  type Event,
} from "../sdk/safe.ts";

/**
 * Opencode file-record decoder (ticket 40 pin Option A, task 6.5).
 * Input is the persisted JSONL record shape captured under
 * .scratch/cleanroom-parity/assets/fixtures/opencode/: envelope
 * {id, session_id, type, seq, data{content:[{type:"text",text} |
 * {type:"reasoning",native,...}]}}. The live event-bus shape
 * (session.text.ended, ticket 27) is NOT decoded here.
 * Reasoning parts are dropped (owner pin). Unknown record types for
 * this session gap() so drift counters see them; session headers
 * carry no events. seq is the global per-session stream sequence:
 * the first record sets the base, a jump emits one gap and resyncs.
 */
export function opencode(session: string) {
  const once = distinct();
  let seq: number | null = null;
  return guard((x) => {
    if (!obj(x)) return gap();
    const t = x["type"];
    if (typeof t !== "string") {
      // Session header record (id/slug/directory/...): no event.
      return ref(x["id"]) && typeof x["directory"] === "string" ? [] : gap();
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
