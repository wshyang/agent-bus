import {
  distinct,
  obj,
  ref,
  guard,
  visible,
  unavailable,
  gap,
  issue,
  str,
  type Event,
} from "../sdk/safe.ts";
export function pi(session: string) {
  let ready = false,
    retry = 0;
  const once = distinct();
  return guard((x) => {
    if (!obj(x)) return gap();
    if (x["type"] === "session") {
      const previous = ready;
      ready =
        ref(session) && x["version"] === 3 && x["id"] === session && !previous;
      return ready
        ? []
        : previous && x["version"] === 3
          ? gap()
          : unavailable();
    }
    if (!ready) return unavailable();
    const entry = x["id"];
    if (x["customType"] === "pi-retry:retry") {
      if (!ref(entry)) return gap();
      return once(entry, x) ?? [{ kind: "retry", streak: ++retry }];
    }
    if (x["type"] !== "message") return [];
    const m = x["message"];
    if (!ref(entry) || !obj(m)) return gap();
    if (m["role"] !== "assistant") return [];
    const replay = once(entry, x);
    if (replay) return replay;
    const why = m["stopReason"];
    if (why === "error")
      return issue(str(m["errorMessage"]) ? m["errorMessage"] : "");
    if (
      why !== undefined &&
      why !== "stop" &&
      why !== "length" &&
      why !== "toolUse"
    )
      return gap();
    const blocks: unknown[] = Array.isArray(m["content"]) ? m["content"] : [];
    const out: Event[] = visible(
      blocks
        .flatMap((b) =>
          obj(b) && b["type"] === "text" && str(b["text"]) ? [b["text"]] : [],
        )
        .join("\n"),
    );
    if (why) {
      retry = 0;
      out.push({ kind: "stopped", reason: why, streak: 0 });
    }
    return out;
  });
}
export const decoder = pi;
