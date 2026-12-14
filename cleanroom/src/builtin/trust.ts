import { check, fail, sid, type Data } from "../common.ts";
import {
  live,
  required,
  resolve,
  type Privileged,
  type PrivilegedHandler,
} from "../domain.ts";
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function trust(c: Privileged): Data {
  const { s, cmd, at } = c,
    a = cmd.args,
    k = cmd.action,
    p = required(c);
  switch (k) {
    case "block.add":
    case "block.remove":
    case "block.list":
    case "allowlist.list":
    case "allowlist.add":
    case "allowlist.set":
    case "allowlist.remove":
    case "allowlist.off":
    case "trust.add":
    case "trust.deny":
    case "trust.revoke":
    case "trust.list": {
      if (k === "allowlist.off") p.allow = null;
      else if (!k.endsWith(".list")) {
        const sender = sid.parse(a["sender"]);
        if (k.startsWith("block"))
          p.block =
            k === "block.add"
              ? [...new Set([...p.block, sender])]
              : p.block.filter((x) => x !== sender);
        else if (k.startsWith("allowlist"))
          p.allow =
            k === "allowlist.set"
              ? [sender]
              : k === "allowlist.add"
                ? [...new Set([...(p.allow ?? []), sender])]
                : (p.allow ?? []).filter((x) => x !== sender);
        else {
          const t = resolve(s, sender);
          p.trust = p.trust.filter((x) => x !== t.inc);
          p.deny = p.deny.filter((x) => x !== sender);
          if (k === "trust.add") {
            check(live(t, at));
            p.trust.push(t.inc);
          }
          if (k === "trust.deny") p.deny.push(sender);
        }
      }
      return {
        block: p.block,
        allow: p.allow,
        trust: p.trust,
        deny: p.deny,
        project: s.trust,
      };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  "block.add": trust,
  "block.remove": trust,
  "block.list": trust,
  "allowlist.list": trust,
  "allowlist.add": trust,
  "allowlist.set": trust,
  "allowlist.remove": trust,
  "allowlist.off": trust,
  "trust.add": trust,
  "trust.deny": trust,
  "trust.revoke": trust,
  "trust.list": trust,
};
