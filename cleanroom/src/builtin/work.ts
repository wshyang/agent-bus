import { z } from "zod";
import { id, name, check, fail, bounded, type Data } from "../common.ts";
import {
  leader,
  required,
  send,
  queue,
  live,
  findMail,
  resolve,
  human,
  permitted,
  type Privileged,
  type PrivilegedHandler,
} from "../domain.ts";
// Independent-review helper, moved verbatim from src/work.ts.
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
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function work(c: Privileged): Data {
  const { s, cmd, at } = c,
    a = cmd.args,
    k = cmd.action;
  // service.ts's post-required gate, moved with the body; tasks.verify was pre-required.
  if (k !== "tasks.verify") required(c);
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
            !m.recovery &&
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
      m.recovery = false;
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
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  claim: work,
  "release-claim": work,
  fanout: work,
  cancel: work,
  "swarm.init": work,
  "swarm.close": work,
  "tasks.list": work,
  "swarm.status": work,
  "tasks.add": work,
  "tasks.update": work,
  "tasks.verify": work,
};
