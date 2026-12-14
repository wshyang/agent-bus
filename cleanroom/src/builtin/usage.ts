import { name, num, fail, type Data } from "../common.ts";
import { required, type Privileged, type PrivilegedHandler } from "../domain.ts";
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function usage(c: Privileged): Data {
  const { s, cmd } = c,
    a = cmd.args,
    k = cmd.action;
  // service.ts's post-required gate, moved with the body.
  required(c);
  switch (k) {
    case "usage.report": {
      const spawn = name.parse(a["spawn"]),
        metric = (n: string) =>
          a[n] ? num(a[n], Number.MAX_SAFE_INTEGER, 0) : null;
      if (!s.usage.some((x) => x.spawn === spawn))
        s.usage.push({
          spawn,
          fresh: metric("fresh"),
          cacheRead: metric("cacheRead"),
          cacheWrite: metric("cacheWrite"),
          output: metric("output"),
          cost: metric("cost"),
        });
      return { spawn };
    }
    case "usage.summary": {
      const data: Data = { samples: s.usage.length };
      for (const n of [
        "fresh",
        "cacheRead",
        "cacheWrite",
        "output",
        "cost",
      ] as const) {
        const values = s.usage.flatMap((x) => (x[n] === null ? [] : [x[n]]));
        data[n] = {
          total: values.length ? values.reduce((l, r) => l + r) : null,
          known: values.length,
        };
      }
      return data;
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  "usage.report": usage,
  "usage.summary": usage,
};
