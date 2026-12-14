import { hub } from "./hub.ts";
import { mkdirSync, existsSync, appendFileSync, truncateSync } from "node:fs";
import { z } from "zod";
import {
  check,
  error,
  request,
  digest,
  hash,
  owner,
  id,
  bytes,
  fault,
  name,
  sid,
  result,
  file,
  bounded,
  type Reply,
  type Data,
} from "./common.ts";
import { transaction, type Store } from "./storage.ts";
import {
  ack,
  identity,
  decode,
  empty,
  findMail,
  human,
  live,
  read,
  required,
  resolve,
  send,
  verified,
  type Binding,
  type Context,
  type Peer,
} from "./domain.ts";
import { reads, validate } from "./commands.ts";
import { observe } from "./observation.ts";
import { work } from "./work.ts";
import {
  LEASE_TTL,
  LEADER_TTL,
  systemClock,
  type Clock,
} from "./clock.ts";
const scope = (store: Store, token: string, project: string): Binding => {
  if (hash(token) === store.m.operator)
    return {
      principal: "operator",
      project: name.parse(project || "default"),
      kind: "owner",
      session: "",
      inc: "",
      package: "",
      generation: "",
    };
  const v = store.db
    .prepare("SELECT scope FROM binding WHERE token=?")
    .get(hash(token))?.["scope"];
  check(typeof v === "string", "unauthorized");
  const b = identity.parse(JSON.parse(v));
  check(!project || project === b.project);
  return b;
};
function bind(store: Store, b: Binding, token: string) {
  store.db
    .prepare(
      "INSERT INTO binding VALUES(?,?,?) ON CONFLICT(principal) DO UPDATE SET token=excluded.token,scope=excluded.scope",
    )
    .run(digest.parse(token), b.principal, JSON.stringify(b));
}
function provision(store: Store, c: Context): Data {
  human(c);
  const { s, cmd, at, who } = c,
    a = cmd.args,
    k = cmd.action;
  check(a["project"], "project required");
  const view = k === "grant.view" || k === "view.revoke",
    adapter = k === "grant.adapter";
  check((!view && !adapter) || store.m.mode === "managed", "managed only");
  let p: Peer | undefined;
  if (k === "register") {
    const session = sid.parse(a["session"]),
      alias = name.parse(a["alias"]),
      pid = a["pid"] ?? "";
    check(
      !s.peers.some((t) => t.alias === alias || t.id === session),
      "duplicate peer",
    );
    p = {
      id: session,
      grant: "",
      source: "",
      observation: "",
      adapter: "",
      inc: id(),
      alias,
      pid,
      start: owner(pid),
      role: name.parse(a["role"] ?? "dev"),
      vendor: name.parse(a["vendor"] ?? "unknown"),
      seen: at,
      stopped: 0,
      paused: false,
      busy: false,
      listen: false,
      nested: a["nested"] === "true",
      allow: null,
      block: [],
      deny: [],
      trust: [],
      model: "",
      desired: "",
      generation: 0,
    };
    s.peers.push(p);
  } else if (!view) p = resolve(s, a["session"] ?? "");
  const principal = hash(
    JSON.stringify([
      who.project,
      view ? "view" : adapter ? "adapter" : "session",
      p?.inc,
    ]),
  );
  if (k === "revoke" || k === "view.revoke") {
    store.db.prepare("DELETE FROM binding WHERE principal=?").run(principal);
    if (p) {
      p.adapter = "";
      p.observation = "";
      p.source = "";
      p.grant = "";
    }
    if (p)
      store.db
        .prepare("DELETE FROM binding WHERE principal=?")
        .run(hash(JSON.stringify([who.project, "adapter", p.inc])));
    return { revoked: true };
  }
  if (adapter) check(p && live(p, at) && !p.nested);
  const binding: Binding = {
    project: who.project,
    principal,
    kind: view ? "view" : adapter ? "adapter" : "session",
    session: p?.id ?? "",
    inc: p?.inc ?? "",
    package: adapter || view ? digest.parse(a["package"]) : "",
    generation: id(),
  };
  if (adapter && p) {
    p.adapter = binding.generation;
    p.observation = "";
    p.source = "";
    p.grant = "";
  }
  bind(store, binding, a["tokenHash"] ?? "");
  return {
    id: p?.id ?? "view",
    inc: p?.inc ?? null,
    generation: binding.generation,
    principal,
  };
}
function list(c: Context) {
  return c.s.peers
    .filter((p) => !p.nested || p === c.me)
    .map((p) => ({
      id: p.id,
      alias: p.alias,
      inc: p.inc,
      role: p.role,
      busy: p.busy,
      listen: p.listen,
      paused: p.paused,
      live: live(p, c.at),
      seen: p.seen,
      model: p.model,
      desired: p.desired,
      generation: p.generation,
    }));
}
function audit(store: Store, c: Context) {
  return z
    .strictObject({
      seq: z.int(),
      actor: z.string(),
      action: name,
      at: z.int(),
      ref: z.string(),
    })
    .array()
    .parse(
      store.db
        .prepare(
          "SELECT seq,actor,action,at,ref FROM audit WHERE project=? ORDER BY seq DESC LIMIT 50",
        )
        .all(c.who.project),
    );
}
function execute(store: Store, c: Context): Data {
  const { s, cmd, at, who } = c,
    a = cmd.args,
    k = cmd.action;
  switch (k) {
    case "grant.view":
    case "view.revoke":
    case "grant.adapter":
    case "register":
    case "rotate":
    case "revoke":
      return provision(store, c);
    case "content":
    case "demand":
    case "publish":
    case "observe":
    case "projection":
    case "signal":
      return observe(
        c,
        store.m.root,
        k === "projection" ? audit(store, c) : [],
      );
    case "watch":
    case "archive":
      return { events: audit(store, c) };
    case "peers":
      return { peers: list(c) };
    case "status":
    case "monitor":
    case "escalations": {
      const pending = s.messages.filter(
        (m) => !m.cancelled && m.recipients.some((r) => !m.ack.includes(r)),
      );
      return {
        project: who.project,
        peers: list(c),
        run: s.run || null,
        unread: pending.length,
        overdue: pending.filter((m) => at - m.at >= 300000).map((m) => m.id),
        blockers: pending
          .filter((m) => ["blocker", "decision.needed"].includes(m.kind))
          .map((m) => m.id),
        unfilled: s.messages
          .filter(
            (m) =>
              m.to.startsWith("queue:") &&
              !m.cancelled &&
              !m.ack.length &&
              m.until <= at &&
              at - m.at >= 120000,
          )
          .map((m) => m.id),
        delivery: "pull",
        automaticTurns: false,
      };
    }
    case "recover":
    case "prune": {
      const ref = name.parse(a["id"]),
        row = store.db
          .prepare("SELECT result FROM receipt WHERE principal=? AND op=?")
          .get(who.principal, ref);
      check(row, "unknown operation", 1);
      if (k === "prune")
        store.db
          .prepare("UPDATE receipt SET result=NULL WHERE principal=? AND op=?")
          .run(who.principal, ref);
      return {
        committed: true,
        available: k !== "prune" && row["result"] !== null,
      };
    }
    case "trust.project":
      human(c);
      s.trust = z.enum(["on", "off"]).parse(a["state"]) === "on";
      return { trust: s.trust };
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
    case "tasks.verify":
      return work(c);
  }
  const p = required(c);
  switch (k) {
    case "whoami":
      return {
        id: p.id,
        inc: p.inc,
        project: who.project,
        role: p.role,
        alias: p.alias,
        listen: p.listen,
        package: who.package,
        generation: who.generation,
        observation: p.observation,
      };
    case "heartbeat":
      check(who.kind === "adapter", "trusted host only");
      p.seen = at;
      p.busy = z.enum(["idle", "busy"]).parse(a["state"] ?? "idle") === "busy";
      if (s.lead === p.inc && s.expires > c.clock.mono)
        s.expires = c.clock.mono + LEADER_TTL;
      return { seen: at };
    case "deregister":
      p.listen = false;
      p.stopped = at;
      return { stopped: at };
    case "listen":
      check(!p.nested);
      p.listen = z.enum(["on", "off"]).parse(a["state"]) === "on";
      return { listen: p.listen };
    case "quota.pause":
    case "quota.resume":
      p.paused = k === "quota.pause";
      return { paused: p.paused };
    case "send":
    case "post":
    case "reply":
      return send(c, a);
    case "ack":
      return ack(c, findMail(c));
    case "inbox":
    case "board":
    case "thread":
      return read(c);
    case "attest.mint":
      check(who.kind === "adapter");
      s.proofs = s.proofs.filter((x) => x.expires > at);
      s.proofs.push({
        key: digest.parse(a["proofHash"]),
        inc: p.inc,
        expires: at + 10000,
        op: name.parse(a["target"]),
        fingerprint: digest.parse(a["fingerprint"]),
      });
      return { expires: at + 10000 };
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
      return work(c);
  }
}
function flush({ db, m }: Store) {
  const rows = z
    .strictObject({ seq: z.int(), target: sid, ref: name })
    .array()
    .parse(
      db
        .prepare(
          "SELECT seq,target,ref FROM hint WHERE sent=0 ORDER BY seq LIMIT 64",
        )
        .all(),
    );
  if (!rows.length) return;
  const dir = m.path + "/hints";
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  for (const r of rows) {
    const f = dir + "/" + hash(r.target);
    if (existsSync(f) && file(f, 66000).size > 65000) truncateSync(f);
    appendFileSync(f, JSON.stringify({ v: 1, id: r.ref, seq: r.seq }) + "\n", {
      mode: 0o600,
    });
    db.prepare("DELETE FROM hint WHERE seq=?").run(r.seq);
  }
}
export function service(
  store: Store,
  raw: unknown,
  limits = { scope: 5000, total: 50000 },
  clockNow: () => Clock = systemClock,
): Reply {
  try {
    const { token, root, cmd } = request.parse(raw);
    check(root === store.m.root);
    validate(cmd);
    const { db } = store,
      k = cmd.action,
      a = cmd.args,
      write = !reads.has(k) || a["auto-ack"] === "true";
    let changed = false;
    const invoke = (): Data => {
      if (store.m.mode === "managed")
        check(
          !/^(claim|release-claim|fanout|cancel|swarm[.]|tasks[.]|lease[.]|leader[.]|model[.])/.test(
            k,
          ) && !a["to"]?.startsWith("queue:"),
          "managed workflow disabled",
        );
      const who = scope(store, token, a["project"] ?? "");
      if (who.kind === "view") check(k === "projection", "projection only");
      if (who.kind === "adapter")
        check(
          [
            "status",
            "inbox",
            "send",
            "ack",
            "heartbeat",
            "whoami",
            "attest.mint",
            "demand",
            "signal",
            "publish",
          ].includes(k) && !a["auto-ack"],
          "adapter scope",
        );
      const row = db
        .prepare("SELECT body FROM project WHERE name=?")
        .get(who.project);
      const s = row ? decode(z.string().parse(row["body"])) : empty(),
        me = s.peers.find((p) => p.inc === who.inc),
        clock = clockNow(),
        at = clock.now;
      // Pre-2.2 expiries are wall-ms (~1e12); read as mono deadlines they
      // would never expire. Legit mono deadlines are <= mono+TTL, so drop
      // anything beyond that (fail closed, one-time re-claim).
      if (s.expires > clock.mono + LEADER_TTL) s.expires = 0;
      s.leases = s.leases.filter((l) => l.expires <= clock.mono + LEASE_TTL);
      if (who.session)
        check(
          me &&
            me.id === who.session &&
            !me.stopped &&
            verified(me) &&
            (k === "heartbeat" || live(me, at)),
          "stale binding",
        );
      const fingerprint = hash(
        JSON.stringify([
          1,
          root,
          who.project,
          who.inc,
          k,
          Object.entries(a)
            .filter(([key]) => key !== "proof")
            .sort(([l], [r]) => l.localeCompare(r)),
        ]),
      );
      let terminal = false;
      if (write) {
        const prev = db
          .prepare(
            "SELECT fingerprint,result FROM receipt WHERE principal=? AND op=?",
          )
          .get(who.principal, cmd.op);
        if (prev) {
          check(prev["fingerprint"] === fingerprint, "operation conflict");
          return prev["result"] === null
            ? { committed: true, available: false }
            : result.parse(JSON.parse(z.string().parse(prev["result"])));
        }
        terminal =
          k === "ack" &&
          !!db
            .prepare(
              "SELECT 1 FROM pledge WHERE project=? AND item=? AND recipient=?",
            )
            .get(who.project, a["id"] ?? "", who.session);
        if (!terminal) {
          const n = db
            .prepare(
              "SELECT COUNT(*) AS n,COUNT(*) FILTER (WHERE principal=?) AS personal FROM receipt WHERE terminal=0",
            )
            .get(who.principal);
          check(
            z.int().parse(n?.["n"]) < limits.total &&
              z.int().parse(n?.["personal"]) < limits.scope,
            "receipt capacity",
            1,
          );
        }
      }
      const retired =
        [
          "view.revoke",
          "grant.view",
          "grant.adapter",
          "content",
          "revoke",
        ].includes(k) && who.kind === "owner"
          ? s.peers
              .filter(
                (p) =>
                  !a["session"] || [p.id, "@" + p.alias].includes(a["session"]),
              )
              .map((p) => p.grant)
          : [];
      const ctx: Context = {
        s,
        me,
        who,
        cmd,
        at,
        clock,
        hint(target, ref) {
          db.prepare("INSERT INTO hint(target,ref) VALUES(?,?)").run(
            target,
            ref,
          );
        },
        pledge(target, ref) {
          db.prepare("INSERT OR IGNORE INTO pledge VALUES(?,?,?)").run(
            who.project,
            ref,
            target,
          );
        },
        consume(target, ref) {
          db.prepare(
            "DELETE FROM pledge WHERE project=? AND item=? AND recipient=?",
          ).run(who.project, ref, target);
        },
      };
      const output = result.parse(execute(store, ctx)),
        encoded = JSON.stringify(output);
      check(bytes(encoded) < 200000, "response limit");
      if (write) {
        const body = JSON.stringify(s);
        check(bytes(body) <= 8388608, "project capacity", 1);
        check(
          z
            .int()
            .parse(
              db
                .prepare(
                  "SELECT (SELECT count(*) FROM pledge)+(SELECT count(*) FROM receipt WHERE terminal=1) AS total",
                )
                .get()?.["total"],
            ) <=
            50000 - Number(terminal),
          "reserve capacity",
          1,
        );
        if (me) check(verified(me), "host exited");
        db.prepare("INSERT OR REPLACE INTO project VALUES(?,?)").run(
          who.project,
          body,
        );
        db.prepare("INSERT INTO receipt VALUES(?,?,?,?,?)").run(
          who.principal,
          cmd.op,
          fingerprint,
          encoded,
          Number(terminal),
        );
        db.prepare(
          "INSERT INTO audit(project,actor,action,at,ref) VALUES(?,?,?,?,?)",
        ).run(
          who.project,
          who.session || "operator",
          k,
          at,
          typeof output["id"] === "string" ? output["id"] : hash(cmd.op),
        );
        db.exec(
          "DELETE FROM audit WHERE seq<(SELECT MAX(seq)-9999 FROM audit)",
        );
        changed = true;
        for (const key of retired) if (key) hub.revoke(key);
      }
      return output;
    };
    const data = write ? transaction(db, invoke) : invoke();
    if (changed) {
      fault("committed");
      try {
        flush(store);
      } catch {
        /* durable hint remains */
      }
    }
    return { code: 0, data };
  } catch (e) {
    return error(e);
  }
}
