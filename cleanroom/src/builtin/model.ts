import { check, fail, name, type Data } from "../common.ts";
import { live } from "../domain.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  humanOp,
  requiredPeer,
  resolvePeer,
  type NarrowHandler,
} from "../ext/context.ts";
// Narrowed onto ext/context (task 5.8): desired-model writes go
// through core.peers.setModel; target validation mirrors the legacy
// body over the snapshot row.
export function model(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  switch (k) {
    case "model.set": {
      humanOp(ctx);
      const p = resolvePeer(ctx, a["session"] ?? "");
      check(
        p.id.startsWith("pi:") && live(p, ctx.clock.now) && !p.nested,
        "unsupported model target",
      );
      const core = ctx.core;
      check(core, "core ops unavailable");
      return { generation: core.peers.setModel(p.id, name.parse(a["model"])) };
    }
    case "model.applied":
    case "model.failed":
    case "model.cleared":
      // No handler today (ticket 19 is phase 2+): old path was service's
      // required() gate, then work()'s default fail. Preserved verbatim.
      requiredPeer(ctx);
      return fail("unsupported profile");
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
  "model.set": model,
  "model.applied": model,
  "model.failed": model,
  "model.cleared": model,
};
