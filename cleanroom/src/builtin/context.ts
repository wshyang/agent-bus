import { bounded, check, fail, hash, type Data } from "../common.ts";
import type { Privileged, PrivilegedHandler } from "../domain.ts";
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function context(c: Privileged): Data {
  const { s, cmd, who } = c,
    a = cmd.args,
    k = cmd.action;
  switch (k) {
    case "context.create":
    case "stage-artifact": {
      const body = bounded(a["body"] ?? "", 8192),
        ref = hash(k + "\n" + body);
      if (!s.artifacts.some((x) => x.id === ref))
        s.artifacts.push({
          id: ref,
          kind: k,
          body,
          author: who.session || "operator",
        });
      return { id: ref };
    }
    case "context.show": {
      const x = s.artifacts.find((t) => t.id === a["id"]);
      check(x && hash(x.kind + "\n" + x.body) === x.id);
      return x;
    }
    case "context.list":
      return { items: s.artifacts.map((x) => x.id) };
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  "stage-artifact": context,
  "context.create": context,
  "context.show": context,
  "context.list": context,
};
