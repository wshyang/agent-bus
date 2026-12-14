import { bounded, check, fail, hash, type Data } from "../common.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  artifactRows,
  type NarrowHandler,
} from "../ext/context.ts";
// Narrowed onto ext/context (task 5.8): artifacts append through
// the artifacts section (owner builtin:context); show/list read the
// snapshot. No session gate, as legacy.
export function context(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  switch (k) {
    case "context.create":
    case "stage-artifact": {
      const body = bounded(a["body"] ?? "", 8192),
        ref = hash(k + "\n" + body),
        rows = artifactRows(ctx);
      if (!rows.some((x) => x.id === ref)) {
        const core = ctx.core;
        check(core, "core ops unavailable");
        core.section("artifacts").set([
          ...rows,
          {
            id: ref,
            kind: k,
            body,
            author: ctx.caller.session || "operator",
          },
        ]);
      }
      return { id: ref };
    }
    case "context.show": {
      const x = artifactRows(ctx).find((t) => t.id === a["id"]);
      check(x && hash(x.kind + "\n" + x.body) === x.id);
      return { ...x };
    }
    case "context.list":
      return { items: artifactRows(ctx).map((x) => x.id) };
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
  "stage-artifact": context,
  "context.create": context,
  "context.show": context,
  "context.list": context,
};
