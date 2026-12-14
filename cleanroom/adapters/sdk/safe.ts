import { createHash } from "node:crypto";
export type Event =
  | { kind: "excerpt"; text: string }
  | {
      kind: "error";
      category: "rate" | "quota" | "network" | "service" | "reported";
    }
  | { kind: "gap" | "unavailable" }
  | { kind: "retry"; streak: number }
  | { kind: "stopped"; reason: "stop" | "length" | "toolUse"; streak: 0 };
export type Decoder = (x: unknown) => Event[];
export function obj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
export function str(x: unknown): x is string {
  return typeof x === "string" && x.trim().length > 0;
}
export function ref(x: unknown): x is string {
  return str(x) && /^[\w.:-]{1,128}$/.test(x);
}
export const gap = (): Event[] => [{ kind: "gap" }];
export const unavailable = (): Event[] => [{ kind: "unavailable" }];
export function issue(s: string): Event[] {
  return [
    {
      kind: "error",
      category: /429|rate.?limit/i.test(s)
        ? "rate"
        : /billing|quota/i.test(s)
          ? "quota"
          : /network|timeout/i.test(s)
            ? "network"
            : /5\d\d|overload/i.test(s)
              ? "service"
              : "reported",
    },
  ];
}
export function excerpt(s: string) {
  if (
    /<|>|[\\/]|\b(?:sk-|ghp_|bearer|password|token|secret|api.?key)|\w\s*=|\$\{?\w+|[\p{Cf}]|[\x00-\x08\x0b-\x1f]/iu.test(
      s,
    )
  )
    return "[redacted]";
  let n = 0,
    out = "";
  for (const c of s.trim()) {
    n += Buffer.byteLength(c);
    if (n > 2048) break;
    out += c;
  }
  return out;
}
export function visible(x: unknown): Event[] {
  return str(x) ? [{ kind: "excerpt", text: excerpt(x) }] : [];
}
export function distinct() {
  const seen = new Map<string, string>();
  return (key: string, x: unknown): Event[] | null => {
    const v = createHash("sha256").update(JSON.stringify(x)).digest("hex");
    if (seen.has(key)) return seen.get(key) === v ? [] : gap();
    if (seen.size >= 2048) return gap();
    seen.set(key, v);
    return null;
  };
}
export function guard(fn: Decoder): Decoder {
  return (x) => {
    try {
      return Buffer.byteLength(JSON.stringify(x)) <= 65536 ? fn(x) : gap();
    } catch {
      return gap();
    }
  };
}
