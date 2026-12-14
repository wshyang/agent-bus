import { check, fail, name, type Data } from "../common.ts";
import {
  human,
  live,
  required,
  resolve,
  type Privileged,
  type PrivilegedHandler,
} from "../domain.ts";
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function model(c: Privileged): Data {
  const { s, cmd, at } = c,
    a = cmd.args,
    k = cmd.action;
  switch (k) {
    case "model.set": {
      human(c);
      const p = resolve(s, a["session"] ?? "");
      check(
        p.id.startsWith("pi:") && live(p, at) && !p.nested,
        "unsupported model target",
      );
      p.desired = name.parse(a["model"]);
      return { generation: ++p.generation };
    }
    case "model.applied":
    case "model.failed":
    case "model.cleared":
      // No handler today (ticket 19 is phase 2+): old path was service's
      // required() gate, then work()'s default fail. Preserved verbatim.
      required(c);
      return fail("unsupported profile");
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  "model.set": model,
  "model.applied": model,
  "model.failed": model,
  "model.cleared": model,
};
