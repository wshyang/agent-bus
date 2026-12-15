import { z } from "zod";
import { id, name, check, fail, bounded, type Data } from "../common.ts";
import { live, permitted, queue } from "../domain.ts";
import type { CommandContext } from "../ext/api.ts";
import { CLAIM_TTL } from "../clock.ts";
import {
  artifactRows,
  humanOp,
  leaderPeer,
  mailRows,
  peerRows,
  requiredPeer,
  resolvePeer,
  stateScalars,
  taskRows,
  type NarrowHandler,
  type TaskRow,
} from "../ext/context.ts";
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
// Narrowed onto ext/context (task 5.8): claim/release/cancel go
// through core.claims, sends through MailOps, run/task mutations
// through the owned sections; every legacy check is replayed over
// the snapshot rows before its op runs.
export function work(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  const at = ctx.clock.now;
  const mono = ctx.clock.mono;
  // Legacy post-required gate, moved with the bodies; tasks.verify
  // was pre-required (its session check happens inside the case).
  if (k !== "tasks.verify") requiredPeer(ctx);
  const core = ctx.core,
    mail = ctx.mail;
  switch (k) {
    case "claim": {
      check(core, "core ops unavailable");
      const p = requiredPeer(ctx);
      check(live(p, at) && !p.paused && !p.nested);
      const peers = peerRows(ctx),
        tasks = taskRows(ctx),
        order = { urgent: 0, normal: 1, low: 2 };
      const m = mailRows(ctx)
        .filter((m) => {
          const r = queue.exec(m.to),
            sender = peers.find((t) => t.id === m.from);
          const review = tasks.find((t) => t.review === m.id);
          return (
            (!review ||
              (review.state === "in_review" && independent(p, review))) &&
            r &&
            sender &&
            permitted(p, sender) &&
            !m.cancelled &&
            !m.recovery &&
            !m.ack.length &&
            m.until <= mono &&
            r[2] === p.role &&
            (r[1] === "any" || p.id.startsWith(r[1] + ":"))
          );
        })
        .sort((x, y) => order[x.priority] - order[y.priority])[0];
      check(m, "no claim", 1);
      const until = mono + CLAIM_TTL;
      core.claims.claim(m.id, until);
      return {
        id: m.id,
        until,
        data: { untrustedText: m.body },
        artifact: m.artifact || null,
      };
    }
    case "release-claim": {
      check(core, "core ops unavailable");
      const m = mailRows(ctx).find((x) => x.id === a["id"]);
      if (!m) return fail("unknown mail");
      // until===0 marks a claim sanitized at load (pre-mono wall
      // expiry dropped fail-closed); holder release stays available
      // so recovery mail can clear, while naturally expired mono
      // claims (0 < until <= mono) remain non-releasable (2.2).
      check(
        m.claim === requiredPeer(ctx).inc &&
          !m.ack.length &&
          !m.cancelled &&
          (m.until > mono || m.until === 0),
      );
      core.claims.release(m.id);
      return { released: m.id };
    }
    case "fanout": {
      check(mail, "mail ops unavailable");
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
      // Pre-validate every slice before the first send so a
      // managed queue: slice refuses the batch atomically, never
      // after a valid slice was already sent.
      if (ctx.mode === "managed")
        for (const x of slices)
          check(!x.to.startsWith("queue:"), "managed workflow disabled");
      return {
        batch,
        ids: slices.map(
          (x) =>
            mail.send({
              body: x.body,
              to: x.to,
              kind: "task.assign",
              artifact: x.artifact ?? "",
              batch,
            }).id,
        ),
      };
    }
    case "cancel": {
      check(core, "core ops unavailable");
      check(mail, "mail ops unavailable");
      const p = requiredPeer(ctx),
        peers = peerRows(ctx),
        tasks = taskRows(ctx),
        items = mailRows(ctx).filter(
          (m) => m.id === a["id"] || m.batch === a["id"],
        );
      check(
        items.length &&
          items.every(
            (m) =>
              m.from === p.id &&
              m.kind === "task.assign" &&
              !tasks.some((t) => t.review === m.id),
          ),
      );
      let total = 0;
      for (const m of items) {
        if (m.cancelled || m.ack.length) continue;
        total++;
        core.claims.setCancelled(m.id);
        for (const t of peers)
          if (
            (m.recipients.includes(t.id) || m.claim === t.inc) &&
            live(t, at) &&
            permitted(t, p)
          )
            mail.send({ to: t.id, kind: "task.cancel", body: m.id });
      }
      return { cancelled: total };
    }
    case "swarm.init": {
      check(core, "core ops unavailable");
      leaderPeer(ctx, a["epoch"]);
      const sc = stateScalars(ctx);
      check(!sc.run, "already open");
      const run = name.parse(a["id"]);
      check(!taskRows(ctx).some((t) => t.run === run));
      const verifier = a["verifier"] ?? "";
      check(!verifier || queue.test(verifier), "queue verifier required");
      // Managed queue fence (domain send) refuses queue: recipients,
      // so a queue verifier could never receive review mail there —
      // reject the unusable config at open instead of at transition.
      check(
        !(ctx.mode === "managed" && verifier.startsWith("queue:")),
        "queue verifier unusable in managed mode",
      );
      const request = a["request"] ?? "";
      check(
        !request ||
          artifactRows(ctx).some(
            (t) => t.id === request && t.kind === "context.create",
          ),
      );
      core.section("run").set(run);
      core.section("verifier").set(verifier);
      core.section("request").set(request);
      return { run };
    }
    case "swarm.close": {
      check(core, "core ops unavailable");
      leaderPeer(ctx, a["epoch"]);
      const sc = stateScalars(ctx);
      check(
        sc.run &&
          taskRows(ctx).every(
            (t) =>
              t.run !== sc.run ||
              ["done", "cancelled", "failed"].includes(t.state),
          ),
      );
      core.section("run").set("");
      return { closed: true };
    }
    case "tasks.list":
    case "swarm.status": {
      const sc = stateScalars(ctx);
      return {
        run: sc.run,
        tasks: taskRows(ctx).filter((t) => t.run === sc.run),
      };
    }
    case "tasks.add":
    case "tasks.update":
    case "tasks.verify": {
      check(core, "core ops unavailable");
      const sc = stateScalars(ctx);
      check(sc.run, "no run");
      const tasks = taskRows(ctx),
        items = tasks.filter((t) => t.run === sc.run),
        ref = name.parse(a["id"]),
        old = items.find((t) => t.id === ref);
      if (k === "tasks.verify") {
        check(
          old &&
            old.state === "in_review" &&
            old.revision &&
            old.revision === a["revision"],
        );
        const m = mailRows(ctx).find((x) => x.id === old.review);
        const me = peerRows(ctx).find((p) => p.id === ctx.caller.session);
        if (me) {
          check(
            m &&
              m.claim === me.inc &&
              m.until > mono &&
              !m.cancelled &&
              !m.recovery &&
              independent(me, old) &&
              !me.paused &&
              !me.nested,
          );
          old.reviewer = me.id;
        } else {
          humanOp(ctx);
          old.reviewer = "human";
        }
        if (m) {
          core.claims.setCancelled(m.id);
          const claimant = peerRows(ctx).find((p) => p.inc === m.claim);
          if (claimant) core.claims.consume(claimant.id, m.id);
        }
        old.state =
          z.enum(["approve", "reject"]).parse(a["verdict"]) === "approve"
            ? "done"
            : "working";
        if (old.state === "working" && me) {
          const worker = resolvePeer(ctx, old.worker);
          if (live(worker, at) && permitted(worker, me)) {
            check(mail, "mail ops unavailable");
            mail.send({
              to: old.worker,
              kind: "notice",
              body: "Review rejected " + old.id + " " + old.revision,
            });
          }
        }
        core.section("tasks").set(tasks);
        return { ...old };
      }
      const p = leaderPeer(ctx, a["epoch"]);
      if (k === "tasks.add") {
        check(!old);
        tasks.push({
          run: sc.run,
          id: ref,
          title: bounded(a["title"] ?? ref, 160),
          worker: p.id,
          vendor: p.vendor,
          state: "pending",
          deps: [],
          request: sc.request,
          reviewer: "",
          review: "",
          revision: "",
        });
      }
      const t: TaskRow | undefined = tasks.find(
        (x) => x.run === sc.run && x.id === ref,
      );
      check(t && t.state !== "done" && t.state !== "in_review");
      if (a["depends-on"]) {
        const deps = [...new Set(a["depends-on"].split(","))],
          seen = new Set<string>();
        function visit(n: string) {
          if (seen.has(n)) return;
          seen.add(n);
          const v = items.find((x) => x.id === n);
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
          if (sc.verifier) {
            check(mail, "mail ops unavailable");
            t.review = mail.send({
              to: sc.verifier,
              kind: "task.assign",
              body: "Verify " + t.id + " at " + t.revision,
              artifact: t.request,
            }).id;
          }
        }
      }
      core.section("tasks").set(tasks);
      return { ...t };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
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
