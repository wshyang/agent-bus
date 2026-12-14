import { z } from "zod";
import { LEASE_TTL, LEADER_TTL } from "./clock.ts";
import { id, name, check, fail, num, bounded, type Data } from "./common.ts";
import {
  type Context,
  leader,
  required,
  send,
  queue,
  live,
  findMail,
  resolve,
  human,
  permitted,
} from "./domain.ts";
function overlap(a: string, b: string) {
  const x = a.split("*")[0] ?? "",
    y = b.split("*")[0] ?? "";
  return (
    a === b ||
    (a.includes("*") && y.startsWith(x)) ||
    (b.includes("*") && x.startsWith(y))
  );
}
function independent(
  p: { id: string; vendor: string },
  t: { worker: string; vendor: string },
) {
  return (
    t.worker !== p.id &&
    ![t.vendor, p.vendor].includes("unknown") &&
    p.vendor.toLowerCase() !== t.vendor.toLowerCase()
  );
}
export function work(c: Context): Data {
  const { s, cmd, at } = c,
    mono = c.clock.mono,
    a = cmd.args,
    k = cmd.action;
  switch (k) {
    case "claim": {
      const p = required(c);
      check(live(p, at) && !p.paused && !p.nested);
      const order = { urgent: 0, normal: 1, low: 2 };
      const m = s.messages
        .filter((m) => {
          const r = queue.exec(m.to),
            sender = s.peers.find((t) => t.id === m.from);
          const review = s.tasks.find((t) => t.review === m.id);
          return (
            (!review ||
              (review.state === "in_review" && independent(p, review))) &&
            r &&
            sender &&
            permitted(p, sender) &&
            !m.cancelled &&
            !m.ack.length &&
            m.until <= at &&
            r[2] === p.role &&
            (r[1] === "any" || p.id.startsWith(r[1] + ":"))
          );
        })
        .sort((x, y) => order[x.priority] - order[y.priority])[0];
      check(m, "no claim", 1);
      m.claim = p.inc;
      m.until = at + 900000;
      c.pledge(p.id, m.id);
      return {
        id: m.id,
        until: m.until,
        data: { untrustedText: m.body },
        artifact: m.artifact || null,
      };
    }
    case "release-claim": {
      const m = findMail(c);
      check(
        m.claim === required(c).inc &&
          !m.ack.length &&
          !m.cancelled &&
          m.until > at,
      );
      m.claim = "";
      m.until = 0;
      c.consume(required(c).id, m.id);
      return { released: m.id };
    }
    case "fanout": {
      const batch = id(),
        slices = z
          .strictObject({
            to: z.string(),
            body: z.string(),
            artifact: z.string().optional(),
          })
          .array()
          .min(1)
          .max(16)
          .parse(JSON.parse(a["body"] ?? ""));
      return {
        batch,
        ids: slices.map(
          (x) =>
            send(
              c,
              {
                body: x.body,
                to: x.to,
                kind: "task.assign",
                artifact: x.artifact ?? "",
              },
              batch,
            ).id,
        ),
      };
    }
    case "cancel": {
      const p = required(c),
        items = s.messages.filter(
          (m) => m.id === a["id"] || m.batch === a["id"],
        );
      check(
        items.length &&
          items.every(
            (m) =>
              m.from === p.id &&
              m.kind === "task.assign" &&
              !s.tasks.some((t) => t.review === m.id),
          ),
      );
      let total = 0;
      for (const m of items) {
        if (m.cancelled || m.ack.length) continue;
        total++;
        m.cancelled = true;
        for (const t of s.peers)
          if (
            (m.recipients.includes(t.id) || m.claim === t.inc) &&
            live(t, at) &&
            permitted(t, p)
          )
            send(c, { to: t.id, kind: "task.cancel", body: m.id });
      }
      return { cancelled: total };
    }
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
    case "swarm.init":
      leader(c);
      check(!s.run, "already open");
      s.run = name.parse(a["id"]);
      check(!s.tasks.some((t) => t.run === s.run));
      s.verifier = a["verifier"] ?? "";
      check(!s.verifier || queue.test(s.verifier), "queue verifier required");
      s.request = a["request"] ?? "";
      check(
        !s.request ||
          s.artifacts.some(
            (t) => t.id === s.request && t.kind === "context.create",
          ),
      );
      return { run: s.run };
    case "swarm.close":
      leader(c);
      check(
        s.run &&
          s.tasks.every(
            (t) =>
              t.run !== s.run ||
              ["done", "cancelled", "failed"].includes(t.state),
          ),
      );
      s.run = "";
      return { closed: true };
    case "tasks.list":
    case "swarm.status":
      return { run: s.run, tasks: s.tasks.filter((t) => t.run === s.run) };
    case "tasks.add":
    case "tasks.update":
    case "tasks.verify": {
      check(s.run, "no run");
      const items = s.tasks.filter((t) => t.run === s.run),
        ref = name.parse(a["id"]),
        old = items.find((t) => t.id === ref);
      if (k === "tasks.verify") {
        check(
          old &&
            old.state === "in_review" &&
            old.revision &&
            old.revision === a["revision"],
        );
        const m = s.messages.find((m) => m.id === old.review);
        if (c.me) {
          check(
            m &&
              m.claim === c.me.inc &&
              m.until > at &&
              !m.cancelled &&
              independent(c.me, old) &&
              !c.me.paused &&
              !c.me.nested,
          );
          old.reviewer = c.me.id;
        } else {
          human(c);
          old.reviewer = "human";
        }
        if (m) {
          m.cancelled = true;
          const claimant = s.peers.find((p) => p.inc === m.claim);
          if (claimant) c.consume(claimant.id, m.id);
        }
        old.state =
          z.enum(["approve", "reject"]).parse(a["verdict"]) === "approve"
            ? "done"
            : "working";
        if (old.state === "working" && c.me) {
          const worker = resolve(s, old.worker);
          if (live(worker, at) && permitted(worker, c.me))
            send(c, {
              to: old.worker,
              kind: "notice",
              body: "Review rejected " + old.id + " " + old.revision,
            });
        }
        return old;
      }
      const p = leader(c);
      if (k === "tasks.add") {
        check(!old);
        s.tasks.push({
          run: s.run,
          id: ref,
          title: bounded(a["title"] ?? ref, 160),
          worker: p.id,
          vendor: p.vendor,
          state: "pending",
          deps: [],
          request: s.request,
          reviewer: "",
          review: "",
          revision: "",
        });
      }
      const t = s.tasks.find((t) => t.run === s.run && t.id === ref);
      check(t && t.state !== "done" && t.state !== "in_review");
      if (a["depends-on"]) {
        const deps = [...new Set(a["depends-on"].split(","))],
          seen = new Set<string>();
        function visit(n: string) {
          if (seen.has(n)) return;
          seen.add(n);
          const v = items.find((t) => t.id === n);
          check(v && n !== ref, "invalid dependency");
          v.deps.forEach(visit);
        }
        deps.forEach(visit);
        t.deps = deps;
      }
      if (a["state"]) {
        t.state = z
          .enum([
            "working",
            "in_review",
            "waiting_on_peer",
            "blocked",
            "failed",
            "cancelled",
          ])
          .parse(a["state"]);
        if (t.state === "in_review") {
          check(t.worker === p.id);
          t.revision = name.parse(a["revision"]);
          if (s.verifier)
            t.review = send(c, {
              to: s.verifier,
              kind: "task.assign",
              body: "Verify " + t.id + " at " + t.revision,
              artifact: t.request,
            }).id;
        }
      }
      return t;
    }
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
