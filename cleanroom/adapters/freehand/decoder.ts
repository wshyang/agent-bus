import {
  obj,
  ref,
  guard,
  visible,
  gap,
  issue,
  str,
  type Event,
} from "../sdk/safe.ts";

const TELEMETRY_KINDS = new Set([
  "user",
  "model_call",
  "reasoning",
  "tool_result",
  "api_switch",
  "tool_result_repair",
  "transcript_edit",
  "progress_reminder",
  "image_strip",
  "reasoning_strip",
  "input_transformations",
  "interrupt",
]);

// Append-only decoder for FreeHand's `$FREEHAND_HOME/sessions/<id>/log/journal.jsonl`.
// Each line is `{"ts": <float>, "turn": <int>, "kind": "<kind>", ...}`.
// Never reads rewritten `transcript.json`.
export function freehand(session: string) {
  return guard((x) => {
    if (!ref(session) || !obj(x)) return gap();
    const kind = x["kind"];
    if (!str(kind)) return gap();
    if (kind === "assistant") {
      return str(x["text"]) ? visible(x["text"]) : [];
    }
    if (kind === "turn_end" || kind === "finish") {
      const out: Event[] = str(x["summary"]) ? visible(x["summary"]) : [];
      out.push({ kind: "stopped", reason: "stop", streak: 0 });
      return out;
    }
    if (kind === "tool_call") {
      return [{ kind: "stopped", reason: "toolUse", streak: 0 }];
    }
    if (
      kind === "refusal" ||
      kind === "tool_error" ||
      kind === "transcript_revert"
    ) {
      const detail = str(x["error"])
        ? x["error"]
        : str(x["details"])
          ? x["details"]
          : "";
      return issue(detail);
    }
    if (TELEMETRY_KINDS.has(kind)) return [];
    return gap();
  });
}

export const decoder = freehand;
