import { LEASE_TTL, LEADER_TTL } from "../clock.ts";
import { bounded, check, fail, type Data } from "../common.ts";
import { live } from "../domain.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  leaseRows,
  leaderPeer,
  peerRows,
  requiredPeer,
  resolvePeer,
  stateScalars,
  type NarrowHandler,
} from "../ext/context.ts";
function overlap(a: string, b: string) {
  const x = a.split("*")[0] ?? "",
    y = b.split("*")[0] ?? "";
  return (
    a === b ||
    (a.includes("*") && y.startsWith(x)) ||
    (b.includes("*") && x.startsWith(y))
  );
}
// Narrowed onto ext/context (task 5.8): lead/epoch/expires/
// checkpoint/leases writes go through their owned sections
// (owner builtin:leader); checks mirror the legacy body over the
// snapshot.
export function leaderBuiltin(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  const mono = ctx.clock.mono,
    at = ctx.clock.now,
    sc = stateScalars(ctx);
  requiredPeer(ctx);
  const core = ctx.core;
  switch (k) {
    case "leader.claim": {
      check(core, "core ops unavailable");
      const p = requiredPeer(ctx);
      check(!p.nested && !p.paused);
      let epoch = sc.epoch;
      if (sc.expires > mono && sc.lead) {
        check(sc.lead === p.inc, "occupied", 5);
        leaderPeer(ctx, a["epoch"]);
      } else {
        core.section("lead").set(p.inc);
        epoch = sc.epoch + 1;
        core.section("epoch").set(epoch);
        core.section("checkpoint").set("");
      }
      const expires = mono + LEADER_TTL;
      core.section("expires").set(expires);
      return { epoch, expires };
    }
    case "leader.status":
      return {
        epoch: sc.epoch,
        holder:
          sc.expires > mono
            ? (peerRows(ctx).find((p) => p.inc === sc.lead)?.id ?? null)
            : null,
        expires: sc.expires,
        checkpoint: sc.checkpoint,
      };
    case "leader.transfer":
    case "leader.release": {
      check(core, "core ops unavailable");
      leaderPeer(ctx, a["epoch"]);
      const target = k === "leader.transfer" ? resolvePeer(ctx, a["to"] ?? "") : null;
      check(!target || (live(target, at) && !target.paused && !target.nested));
      core.section("lead").set(target?.inc ?? "");
      const epoch = sc.epoch + 1;
      core.section("epoch").set(epoch);
      core.section("expires").set(target ? mono + LEADER_TTL : 0);
      return { epoch };
    }
    case "leader.checkpoint": {
      check(core, "core ops unavailable");
      leaderPeer(ctx, a["epoch"]);
      core.section("checkpoint").set(bounded(a["body"] ?? "", 2048));
      return { epoch: sc.epoch };
    }
    case "lease.list":
      return { leases: leaseRows(ctx).filter((x) => x.expires > mono) };
    case "lease.acquire":
    case "lease.check":
    case "lease.renew":
    case "lease.release": {
      const p = requiredPeer(ctx),
        resources = [...new Set((a["resource"] ?? "").split(","))],
        items = leaseRows(ctx).filter((l) => l.expires > mono);
      check(resources.length <= 32 && !p.nested);
      for (const r of resources) {
        check(
          /^[\w*:./-]{1,160}$/.test(r) &&
            !r.includes("..") &&
            !r.startsWith("/"),
          "invalid resource",
        );
        check(
          !items.some((l) => l.holder !== p.inc && overlap(l.resource, r)),
          "lease conflict",
          4,
        );
        const old = items.find((l) => l.holder === p.inc && l.resource === r);
        if (k === "lease.check") continue;
        if (k !== "lease.acquire") check(old, "no lease", 4);
        if (old) old.expires = k === "lease.release" ? 0 : mono + LEASE_TTL;
        else items.push({ resource: r, holder: p.inc, expires: mono + LEASE_TTL });
      }
      if (k !== "lease.check") {
        check(core, "core ops unavailable");
        core.section("leases").set(items.filter((l) => l.expires > mono));
      }
      return { resources };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
  "leader.claim": leaderBuiltin,
  "leader.status": leaderBuiltin,
  "leader.transfer": leaderBuiltin,
  "leader.release": leaderBuiltin,
  "leader.checkpoint": leaderBuiltin,
  "lease.acquire": leaderBuiltin,
  "lease.renew": leaderBuiltin,
  "lease.release": leaderBuiltin,
  "lease.check": leaderBuiltin,
  "lease.list": leaderBuiltin,
};
