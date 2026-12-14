import { LEASE_TTL, LEADER_TTL } from "../clock.ts";
import { bounded, check, fail, type Data } from "../common.ts";
import {
  leader,
  required,
  resolve,
  live,
  type Privileged,
  type PrivilegedHandler,
} from "../domain.ts";
function overlap(a: string, b: string) {
  const x = a.split("*")[0] ?? "",
    y = b.split("*")[0] ?? "";
  return (
    a === b ||
    (a.includes("*") && y.startsWith(x)) ||
    (b.includes("*") && x.startsWith(y))
  );
}
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function leaderBuiltin(c: Privileged): Data {
  const { s, cmd, at } = c,
    mono = c.clock.mono,
    a = cmd.args,
    k = cmd.action;
  // service.ts's post-required gate, moved with the body.
  required(c);
  switch (k) {
    case "leader.claim": {
      const p = required(c);
      check(!p.nested && !p.paused);
      if (s.expires > mono && s.lead) {
        check(s.lead === p.inc, "occupied", 5);
        leader(c);
      } else {
        s.lead = p.inc;
        s.epoch++;
        s.checkpoint = "";
      }
      s.expires = mono + LEADER_TTL;
      return { epoch: s.epoch, expires: s.expires };
    }
    case "leader.status":
      return {
        epoch: s.epoch,
        holder:
          s.expires > mono
            ? (s.peers.find((p) => p.inc === s.lead)?.id ?? null)
            : null,
        expires: s.expires,
        checkpoint: s.checkpoint,
      };
    case "leader.transfer":
    case "leader.release": {
      leader(c);
      const target = k === "leader.transfer" ? resolve(s, a["to"] ?? "") : null;
      check(!target || (live(target, at) && !target.paused && !target.nested));
      s.lead = target?.inc ?? "";
      s.epoch++;
      s.expires = target ? mono + LEADER_TTL : 0;
      return { epoch: s.epoch };
    }
    case "leader.checkpoint":
      leader(c);
      s.checkpoint = bounded(a["body"] ?? "", 2048);
      return { epoch: s.epoch };
    case "lease.list":
      return { leases: s.leases.filter((x) => x.expires > mono) };
    case "lease.acquire":
    case "lease.check":
    case "lease.renew":
    case "lease.release": {
      const p = required(c),
        resources = [...new Set((a["resource"] ?? "").split(","))],
        items = s.leases.filter((l) => l.expires > mono);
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
      if (k !== "lease.check") s.leases = items.filter((l) => l.expires > mono);
      return { resources };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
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
