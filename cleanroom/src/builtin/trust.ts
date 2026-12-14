import { check, fail, sid, type Data } from "../common.ts";
import { live } from "../domain.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  requiredPeer,
  resolvePeer,
  stateScalars,
  type NarrowHandler,
} from "../ext/context.ts";
// Narrowed onto ext/context (task 5.8): list mutations on the
// caller's own peer row go through core.peers.setLists; reads and
// returns mirror the legacy body over the snapshot row.
export function trust(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  const me = requiredPeer(ctx),
    at = ctx.clock.now;
  let block = me.block,
    allow = me.allow,
    trustList = me.trust,
    deny = me.deny,
    changed = false;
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
      if (k === "allowlist.off") {
        allow = null;
        changed = true;
      } else if (!k.endsWith(".list")) {
        const sender = sid.parse(a["sender"]);
        if (k.startsWith("block")) {
          block =
            k === "block.add"
              ? [...new Set([...block, sender])]
              : block.filter((x) => x !== sender);
        } else if (k.startsWith("allowlist")) {
          allow =
            k === "allowlist.set"
              ? [sender]
              : k === "allowlist.add"
                ? [...new Set([...(allow ?? []), sender])]
                : (allow ?? []).filter((x) => x !== sender);
        } else {
          const t = resolvePeer(ctx, sender);
          trustList = trustList.filter((x) => x !== t.inc);
          deny = deny.filter((x) => x !== sender);
          if (k === "trust.add") {
            check(live(t, at));
            trustList.push(t.inc);
          }
          if (k === "trust.deny") deny.push(sender);
        }
        changed = true;
      }
      if (changed) {
        const core = ctx.core;
        check(core, "core ops unavailable");
        core.peers.setLists(me.id, { block, allow, trust: trustList, deny });
      }
      return {
        block,
        allow,
        trust: trustList,
        deny,
        project: stateScalars(ctx).trust,
      };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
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
