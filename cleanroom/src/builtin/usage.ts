import { check, fail, name, num, type Data } from "../common.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  requiredPeer,
  usageRows,
  type NarrowHandler,
} from "../ext/context.ts";
// Narrowed onto ext/context (task 5.8): report appends through the
// usage section (owner builtin:usage); summary reads the snapshot.
export function usage(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  requiredPeer(ctx);
  switch (k) {
    case "usage.report": {
      const spawn = name.parse(a["spawn"]),
        metric = (n: string) =>
          a[n] ? num(a[n], Number.MAX_SAFE_INTEGER, 0) : null,
        rows = usageRows(ctx);
      if (!rows.some((x) => x.spawn === spawn)) {
        const core = ctx.core;
        check(core, "core ops unavailable");
        core.section("usage").set([
          ...rows,
          {
            spawn,
            fresh: metric("fresh"),
            cacheRead: metric("cacheRead"),
            cacheWrite: metric("cacheWrite"),
            output: metric("output"),
            cost: metric("cost"),
          },
        ]);
      }
      return { spawn };
    }
    case "usage.summary": {
      const rows = usageRows(ctx),
        data: Data = { samples: rows.length };
      for (const n of [
        "fresh",
        "cacheRead",
        "cacheWrite",
        "output",
        "cost",
      ] as const) {
        const values = rows.flatMap((x) => (x[n] === null ? [] : [x[n]]));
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
export const handlers: Record<string, NarrowHandler> = {
  "usage.report": usage,
  "usage.summary": usage,
};
