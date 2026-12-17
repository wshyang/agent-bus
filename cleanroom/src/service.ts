import { hub } from "./hub.ts";
import {
  type DeliveryMode,
  type MonitorBinding,
  type MonitorMailItem,
  type SnapshotResult,
} from "./delivery.ts";
import { catalogueFor } from "./describe.ts";
import {
  mkdirSync,
  existsSync,
  appendFileSync,
  renameSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  check,
  error,
  request,
  digest,
  hash,
  id,
  bytes,
  num,
  owner,
  fault,
  name,
  sid,
  result,
  file,
  fail,
  type Reply,
  type Data,
} from "./common.ts";
import { transaction, type Store } from "./storage.ts";
import {
  discardPendingPublishes,
  finalizePendingPublishes,
  reclaimStalePacks,
  transferPendingPublishes,
} from "./pack.ts";
import {
  identity,
  decode,
  daemonRestart,
  pruneDeadTrust,
  empty,
  human,
  live,
  required,
  resolve,
  verified,
  waitMail,
  type Binding,
  type Context,
  type Peer,
} from "./domain.ts";
import { backfillStart, callerOf, captureStart } from "./identity.ts";
import { validate } from "./commands.ts";
import {
  deliverCommitted,
  runGates,
  type CommittedEvent,
} from "./ext/events.ts";
import { registry } from "./registry.ts";
import { commitObservation, discardObservation, observe } from "./observation.ts";
import { loadReport } from "./ext/load.ts";
import { deleteGrantBinding, harnessStatusSummary } from "./harness.ts";
import { artifactRow, buildContext, BUILTIN_CAPABILITIES } from "./ext/context.ts";
import { resolveFork } from "./builtin/context.ts";
import {
  CLAIM_TTL,
  LEASE_TTL,
  LEADER_TTL,
  PROOF_TTL,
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
      start: captureStart(pid),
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
      model: z.string().max(128).parse(a["model"] ?? ""),
      desired: "",
      generation: 0,
      hold: false,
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
      if (p.grant) deleteGrantBinding(s, p.grant);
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
    if (p.grant) deleteGrantBinding(s, p.grant);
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
function recordOf(v: unknown): Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};
}
function execute(store: Store, c: Context): Data {
  // Builtin actions (tasks 1.4/5.8): narrowed handler attached to
  // the registry def, receiving the ext/context CommandContext
  // built below. Each builtin handler carries its own
  // session-required gate where the old switch had one
  // (context/model.set/tasks.verify had none).
  // Gate (design D4): command.before runs after the fence, scope
  // and binding checks in service() and before the handler; a
  // denial or faulty gate refuses fail-closed (rollback, no receipt).
  const gate = runGates("command.before", { action: c.cmd.action });
  if (!gate.allow) fail(gate.reason);
  const def = registry.get(c.cmd.action);
  // Narrowed builtin handlers (task 5.8): build the ext/context
  // CommandContext for the builtin owner and dispatch onto it. A
  // rejected op faults the whole transaction (design D3), even if
  // the handler caught it and returned normally.
  if (def?.narrow) {
    const built = buildContext(c, {
      owner: def.owner,
      mode: store.m.mode,
      root: store.rootDir,
      capabilities: BUILTIN_CAPABILITIES[def.owner] ?? [],
      // Single-access (HIGH B): consume the classification threaded
      // on ctx.access by service(); never recompute access here.
      write: c.access?.canWrite ?? false,
    });
    c.emitted = built.emitted;
    let out: Data;
    try {
      out = def.narrow(built.context, c.cmd.args, c.cmd.action);
    } finally {
      // Tier2#6: hand staged pack publications to the service
      // context so invoke() finalizes (post-commit rename) or
      // discards (rollback) them at the commit seam.
      transferPendingPublishes(built.context, c);
      // Lifetime (sol-HIGH): close the builtin op context with
      // the invocation, success or failure alike (see load.ts).
      built.close();
    }
    if (built.failed !== null) fail(built.failed);
    return out;
  }
  if (def?.handler) return def.handler(c, c.cmd.args);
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
        true,
      );
    case "watch":
    case "archive":
      return { events: audit(store, c) };
    case "peers":
      return { peers: list(c) };
    case "describe": {
      // Kernel read (task 5.5): scope-filtered catalogue so managed
      // front doors can map external argv without loading extensions.
      // `builtins` carries the writer's enabled builtin names so the
      // front-door dump gate can honour command-less builtin:views
      // in managed mode; without a settled load report (direct
      // service() callers) fall back to def owners, fail-closed.
      const report = loadReport();
      const builtins = report
        ? report.entries
            .filter((e) => e.kind === "builtin" && e.state === "loaded")
            .map((e) => e.name)
        : [
            ...new Set(
              registry
                .all()
                .filter((d) => d.owner.startsWith("builtin:"))
                .map((d) => d.owner),
            ),
          ];
      return {
        actions: catalogueFor(who.kind).map((d) => ({
          action: d.action,
          positional: d.positional,
          flags: d.flags,
          access: d.access,
          ...(d.tool ? { tool: d.tool } : {}),
        })),
        builtins,
      };
    }
    case "extensions.status": {
      // Kernel read (task 5.4): the writer process's own load report.
      // Scope permits session by catalogue default (as trust.project),
      // so the owner gate lives here; never on MCP (no mcp flag).
      human(c);
      const report = loadReport();
      return {
        extensions: (report?.entries ?? []).map((e) => ({
          name: e.name,
          kind: e.kind,
          state: e.state,
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
          ...(e.apiVersion !== undefined ? { apiVersion: e.apiVersion } : {}),
          ...(e.digest !== undefined ? { digest: e.digest } : {}),
          capabilities: [...e.capabilities],
        })),
        commands: report?.commands ?? registry.all().length,
      };
    }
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
              m.until <= c.clock.mono &&
              at - m.at >= 120000,
          )
          .map((m) => m.id),
        delivery: "pull",
        automaticTurns: false,
        harnesses: harnessStatusSummary(s),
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
  }
  const p = required(c);
  switch (k) {
    case "wait": {
      // Tier2 slice B: confirm-mode (trusted internal argument only:
      // standalone serviceWait loop exit, or managed wire commit after
      // response handoff — never request args) marks exactly these ids
      // delivered for the caller and persists via the wait tail below.
      // Plain snapshots never persist marks: waitMail marks in-memory
      // only (discarded with s), and the output is truncated to the
      // wire-frame budget so a huge backlog cannot trip the service
      // response limit here or the client frame limit (65536,
      // wire.ts lines) downstream.
      if (c.confirmWait !== undefined) {
        p.seen = at;
        for (const id of c.confirmWait) {
          const m = c.s.messages.find((x) => x.id === id);
          if (
            m &&
            !m.cancelled &&
            m.recipients.includes(p.id) &&
            !m.ack.includes(p.id) &&
            !m.delivered.includes(p.id)
          )
            m.delivered.push(p.id);
        }
        return { messages: [] };
      }
      const out = waitMail(c),
        list = z.array(result).parse(out["messages"]);
      let size = 0;
      const kept: Data[] = [];
      for (const m of list) {
        const b = bytes(JSON.stringify(m));
        if (kept.length && size + b > WAIT_BATCH_BYTES) break;
        kept.push(m);
        size += b;
      }
      return { ...out, messages: kept };
    }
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
        verified: c.caller.verified,
      };
    case "heartbeat":
      check(
        who.kind === "adapter" || who.kind === "session",
        "trusted host only",
      );
      p.stopped = 0;
      p.seen = at;
      // I27: orig --status online|idle|busy; online records not-busy
      // (no distinct status field — busy bool is the cleanroom state).
      // Paused is deliberately untouched (I28: hb never lifts pause).
      p.busy =
        z.enum(["idle", "busy", "online"]).parse(a["state"] ?? "idle") ===
        "busy";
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
    case "attest.mint":
      check(who.kind === "adapter");
      s.proofs = s.proofs.filter((x) => x.expires > c.clock.mono);
      s.proofs.push({
        key: digest.parse(a["proofHash"]),
        inc: p.inc,
        expires: c.clock.mono + PROOF_TTL,
        op: name.parse(a["target"]),
        fingerprint: digest.parse(a["fingerprint"]),
      });
      return { expires: c.clock.mono + PROOF_TTL };
    case "delivery.monitor":
      return fail("managed stream required");
    default:
      return fail("unsupported profile");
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
    // Ticket 14: rotate at 65000 bytes keeping one previous file,
    // instead of truncating (which could drop unobserved hints).
    if (existsSync(f) && file(f, 66000).size > 65000)
      renameSync(f, f + ".prev");
    appendFileSync(f, JSON.stringify({ v: 1, id: r.ref, seq: r.seq }) + "\n", {
      mode: 0o600,
    });
    db.prepare("DELETE FROM hint WHERE seq=?").run(r.seq);
  }
}
// Tier2 slice B: internal-only confirm channel (standalone serviceWait
// loop exit; managed wire commit after response handoff). Never derived
// from request args: a crafted wait request carrying a "confirm" arg is
// just a plain snapshot and persists nothing.
export type ServiceInternal = {
  confirmWait?: readonly string[];
  onDeliveryCommit?: (project: string) => void;
};
export function service(
  store: Store,
  raw: unknown,
  limits = { scope: 5000, total: 50000 },
  clockNow: () => Clock = systemClock,
  attestedPid?: number,
  daemonGen = "",
  internal?: ServiceInternal,
): Reply {
  // Task 2.4 (shape i'): set inside invoke at the verified-session
  // seen-touch; consumed by the catch below to re-persist the touch
  // after a failed write's transaction rolls it back.
  let write = false,
    waitConfirm = false;
  const pendingTouch: {
    current: { project: string; inc: string; at: number } | null;
  } = { current: null };
  // Tier2#6: set inside invoke to the dispatch context carrying
  // staged pack publications; consumed post-commit (finalize) and
  // in the catch (discard) below.
  let invokeCtx: Context | undefined,
    retired: string[] = [];
  try {
    const { token, root, cmd } = request.parse(raw);
    check(root === store.m.root);
    validate(cmd);
    const { db } = store,
      k = cmd.action,
      a = cmd.args;
    // HIGH3 / HIGH B: classify ONCE with the actual args
    // (arg-dependent access, e.g. inbox --auto-ack, resolves here,
    // not via reads({})); the frozen result threads via ctx.access
    // to narrowed builtins, external wrappers and CoreOps so a
    // stateful access callback cannot disagree on recompute.
    // Fix-B2 follow-up: validate that single result fail-closed.
    // Anything but exactly "read"/"write" (e.g. undefined from a
    // missing return in a runtime extension callback) denies here,
    // before the handler, without classifying again.
    const classified = registry.access(k, a);
    check(
      classified === "read" || classified === "write",
      "invalid access classification",
    );
    write = classified === "write";
    check(
      internal?.confirmWait === undefined || k === "wait",
      "internal confirm only for wait",
    );
    waitConfirm = k === "wait" && internal?.confirmWait !== undefined;
    let changed = false;
    let pending: CommittedEvent[] = [];
    const invoke = (): Data => {
      if (store.m.mode === "managed")
        check(
          registry.permitsMode(k, "managed", a),
          "managed workflow disabled",
        );
      else
        // Tier2 bundle: the mode gate applies in BOTH modes — a
        // standalone:false def must refuse standalone too, not
        // only managed-only defs refusing managed.
        check(
          registry.permitsMode(k, "standalone", a),
          "unsupported operation or disabled profile",
        );
      const who = scope(store, token, a["project"] ?? "");
      // Single-access: read-form scope consumes the one threaded
      // classification instead of recomputing access(args).
      const scopes = registry.get(k)?.scopes;
      const grant =
        scopes && Object.hasOwn(scopes, who.kind)
          ? scopes[who.kind]
          : undefined;
      check(
        grant === "full" || (grant === "read-form" && classified === "read"),
        who.kind === "view"
          ? "projection only"
          : who.kind === "adapter"
            ? "adapter scope"
            : "denied",
      );
      const row = db
        .prepare("SELECT body FROM project WHERE name=?")
        .get(who.project);
      const s = row ? decode(z.string().parse(row["body"])) : empty(),
        me = s.peers.find((p) => p.inc === who.inc),
        clock = clockNow(),
        at = clock.now;
      const leadBefore = s.lead;
      // Pre-mono expiries (leader/lease pre-2.2, proofs/claims pre-fix)
      // are wall-ms (~1e12); read as mono deadlines they would never
      // expire. Legit mono deadlines are <= mono+TTL, so drop anything
      // beyond that (fail closed, one-time re-claim).
      if (s.expires > clock.mono + LEADER_TTL) s.expires = 0;
      s.leases = s.leases.filter((l) => l.expires <= clock.mono + LEASE_TTL);
      s.proofs = s.proofs.filter((x) => x.expires <= clock.mono + PROOF_TTL);
      // Sanitizing a held claim must not free it: daemonRestart
      // (below, lazy v1 shape) marks recovery by until>mono, which
      // zeroing would erase — so mark recovery here, mirroring its
      // condition. Holder exit is the B′ release (until===0) in
      // work.ts/core.claims.release; ack stays denied.
      for (const m of s.messages)
        if (m.until > clock.mono + CLAIM_TTL) {
          m.until = 0;
          if (m.claim && !m.cancelled && !m.ack.length) m.recovery = true;
        }
      if (who.session && me && me.id === who.session)
        backfillStart(me, k);
      const caller = callerOf(who, me, attestedPid, store.m.mode);
      if (who.session) {
        // Ticket 36: explicit verified heartbeat revives a stopped
        // slot for session+adapter kinds only; all other actions
        // (poll/read/MCP) still refuse stopped peers.
        check(
          me &&
            me.id === who.session &&
            (!me.stopped ||
              (k === "heartbeat" &&
                (who.kind === "session" || who.kind === "adapter"))) &&
            // Tier2 slice B: the trusted internal post-handoff commit
            // can run after the short-lived client connection process
            // exits; the snapshot it commits was already verified, so
            // re-attestation is not required for waitConfirm only.
            (waitConfirm || caller.verified) &&
            verified(me),
          "stale binding",
        );
        if (who.kind === "session") {
          // Ticket 11 (task 2.4): any verified request is a heartbeat for
          // pull clients. Persisted immediately because reads (the pull
          // path) never persist `s` below. Adapters keep the explicit
          // heartbeat command instead.
          if (me && me.seen !== at) {
            me.seen = at;
            pendingTouch.current = { project: who.project, inc: me.inc, at };
            db.prepare("UPDATE project SET body=? WHERE name=?").run(
              JSON.stringify(s),
              who.project,
            );
          }
        } else
          check(
            me && (k === "heartbeat" || live(me, at)),
            "stale binding",
          );
      }
      // Task 2.1: first request of a new daemon generation runs the
      // restart transition for this project (leases revoked, claims
      // recovery-required, leader kept only if re-verified alive) and
      // persists it immediately, like the heartbeat-seen update above,
      // because reads never persist s below.
      if (
        store.m.mode === "managed" &&
        daemonGen &&
        s.daemonGen !== daemonGen
      ) {
        daemonRestart(s, daemonGen, at, clock.mono);
        db.prepare("UPDATE project SET body=? WHERE name=?").run(
          JSON.stringify(s),
          who.project,
        );
        // Task 3.4: the transition is all-projects, not lazy-per-project
        // — sibling projects untouched since the restart must not keep
        // dead-generation trust (or leases/claims) at rest. Swept once:
        // daemonRestart stamps each row with the new generation.
        for (const row of z
          .strictObject({ name: z.string(), body: z.string() })
          .array()
          .parse(
            db
              .prepare("SELECT name, body FROM project WHERE name<>?")
              .all(who.project),
          )) {
          const other = decode(z.string().parse(row.body));
          if (other.daemonGen !== daemonGen) {
            daemonRestart(other, daemonGen, at, clock.mono);
            db.prepare("UPDATE project SET body=? WHERE name=?").run(
              JSON.stringify(other),
              row.name,
            );
          }
        }
      } else if (store.m.mode !== "managed") pruneDeadTrust(s);
      // F5 (MEDIUM4): canonicalize a send/post/reply fork
      // target to its resolved pack id before the fingerprint /
      // receipt lookup, so idempotency keys the pack itself,
      // not the raw alias/session spelling. Checkpoint or
      // unresolved forks stay raw: the handler refuses them
      // and no receipt is stored for a refused send. Seam: F3
      // (service classify) must keep this ahead of fingerprint.
      if (
        a["fork"] !== undefined &&
        (k === "send" || k === "post" || k === "reply")
      ) {
        const resolved = resolveFork(
          artifactRow.array().parse(s.artifacts),
          s.peers,
          caller.session || "operator",
          s.checkpoint,
          a["fork"],
        );
        if (
          resolved !== null &&
          typeof resolved["pack"] === "string" &&
          (!/^[0-9a-f]{64}$/.test(a["fork"]) || resolved["via"] === "pack")
        )
          a["fork"] = resolved["pack"];
      }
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
      retired =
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
      // Lifetime (sol-HIGH): kernel callbacks (hint/pledge/
      // consume) require a live invocation; retained closures
      // invoked after execute() returns refuse before any SQL.
      let alive = true;
      const ctx: Context = {
        s,
        me,
        who,
        caller,
        cmd,
        at,
        clock,
        mode: store.m.mode,
        confirmWait: internal?.confirmWait,
        mail: [],
        access: Object.freeze({ canWrite: write }),
        hint(target, ref) {
          check(alive, "op context closed");
          check(write, "read context rejects mutating op: hint");
          db.prepare("INSERT INTO hint(target,ref) VALUES(?,?)").run(
            target,
            ref,
          );
        },
        pledge(target, ref) {
          check(alive, "op context closed");
          check(write, "read context rejects mutating op: pledge");
          db.prepare("INSERT OR IGNORE INTO pledge VALUES(?,?,?)").run(
            who.project,
            ref,
            target,
          );
        },
        consume(target, ref) {
          check(alive, "op context closed");
          check(write, "read context rejects mutating op: consume");
          db.prepare(
            "DELETE FROM pledge WHERE project=? AND item=? AND recipient=?",
          ).run(who.project, ref, target);
        },
      };
      invokeCtx = ctx;
      let output: ReturnType<typeof result.parse>;
      try {
        output = result.parse(execute(store, ctx));
      } finally {
        alive = false;
      }
      const encoded = JSON.stringify(output);
      check(bytes(encoded) < 200000, "response limit");
      if (k === "wait") {
        // Tier2 slice B: plain snapshots return without persisting
        // (their in-memory marks are discarded; serviceWait dedupes
        // loop-locally). Standalone confirms at loop exit; managed
        // wire commits only after response handoff. Confirm-mode calls
        // persist delivered marks + heartbeat seen here, without a
        // receipt (op is a front-door constant; a receipt would replay
        // the first snapshot forever). Not audited. The mark is a
        // transport-handoff hint, not a client ack: post-handoff client
        // loss leaves the mail unacked/pull-visible and un-reoffered
        // by wait (ack remains delivery authority).
        if (!waitConfirm) return output;
        const body = JSON.stringify(s);
        check(bytes(body) <= 8388608, "project capacity", 1);
        db.prepare("INSERT OR REPLACE INTO project VALUES(?,?)").run(
          who.project,
          body,
        );
        changed = true;
        return output;
      }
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
        // 4.4c: normal stats publishes are unaudited writes; only
        // drift_hold outcomes (trip / held refusal) append audit.
        if (!(k === "publish" && output["hold"] !== true))
          db.prepare(
            "INSERT INTO audit(project,actor,action,at,ref) VALUES(?,?,?,?,?)",
          ).run(
            who.project,
            who.session || "operator",
            output["hold"] === true ? "drift_hold" : k,
            at,
            typeof output["id"] === "string" ? output["id"] : hash(cmd.op),
          );
        db.exec(
          "DELETE FROM audit WHERE seq<(SELECT MAX(seq)-9999 FROM audit)",
        );
        // Notify (design D4): collect kernel + handler-emitted
        // events now; deliverCommitted runs only after the
        // transaction commits, so rollbacks drop everything.
        const evs: CommittedEvent[] = [];
        for (const m of ctx.mail ?? [])
          evs.push({
            event: "mail.committed",
            payload: { id: m.id, to: m.to },
          });
        if (k === "register")
          evs.push({
            event: "peer.registered",
            payload: {
              session:
                a["session"] ??
                (typeof output["id"] === "string" ? output["id"] : ""),
            },
          });
        if (k === "deregister")
          evs.push({
            event: "peer.stopped",
            payload: { session: who.session },
          });
        evs.push({ event: "command.committed", payload: { action: k } });
        if (s.lead !== leadBefore)
          evs.push({
            event: "leader.changed",
            payload: { session: s.lead },
          });
        for (const e of ctx.emitted ?? [])
          evs.push({ event: e.event, payload: recordOf(e.payload) });
        pending = evs;
        changed = true;
      }
      // 4.4c held refusal on the read path (no stats): audit only.
      if (k === "publish" && !write && output["hold"] === true)
        transaction(db, () => {
          db.prepare(
            "INSERT INTO audit(project,actor,action,at,ref) VALUES(?,?,?,?,?)",
          ).run(
            who.project,
            who.session || "operator",
            "drift_hold",
            at,
            hash(cmd.op),
          );
          db.exec(
            "DELETE FROM audit WHERE seq<(SELECT MAX(seq)-9999 FROM audit)",
          );
        });
      // Tier2#6 HIGH1: finalize immutable pack bytes inside the
      // writer transaction (rename + verify) before COMMIT; a
      // failure rolls back the receipt/project row. Stale reclaim
      // runs under the same write lock so it cannot race a publisher.
      if (invokeCtx) {
        const finalized = finalizePendingPublishes(invokeCtx, store.rootDir);
        if (finalized) reclaimStalePacks(store);
      }
      return output;
    };
    const data =
      write || waitConfirm ? transaction(db, invoke) : invoke();
    if (invokeCtx) {
      discardPendingPublishes(invokeCtx);
      commitObservation(invokeCtx);
    }
    for (const key of retired) if (key) hub.revoke(key);
    if (changed) {
      fault("committed");
      try {
        flush(store);
      } catch {
        /* durable hint remains */
      }
      deliverCommitted(pending);
      if (invokeCtx) internal?.onDeliveryCommit?.(invokeCtx.who.project);
    }
    return { code: 0, data };
  } catch (e) {
    // Tier2#6: discard staged pack publications and the deferred
    // observation hub effect from the rolled-back invoke.
    if (invokeCtx) {
      discardPendingPublishes(invokeCtx);
      discardObservation(invokeCtx);
    }
    // Task 2.4 (shape i'): a failed verified write rolled its
    // seen-touch back with the transaction. Re-persist only that
    // touch — fresh re-read inside its own transaction so concurrent
    // commits are never clobbered by a stale body. Best-effort: the
    // original fault reply is unchanged either way.
    const touch = pendingTouch.current;
    if (write && touch) {
      try {
        transaction(store.db, () => {
          const row = store.db
            .prepare("SELECT body FROM project WHERE name=?")
            .get(touch.project);
          if (row) {
            const cur = decode(z.string().parse(row["body"]));
            const peer = cur.peers.find((p) => p.inc === touch.inc);
            if (peer && peer.seen !== touch.at) {
              peer.seen = touch.at;
              store.db
                .prepare("UPDATE project SET body=? WHERE name=?")
                .run(JSON.stringify(cur), touch.project);
            }
          }
        });
      } catch {
        /* touch lost; the next verified request retries */
      }
    }
    return error(e);
  }
}
// Kernel wait loop (task 4.1, ticket 14). One snapshot = one service()
// call with action "wait" (domain.waitMail: filter low/delivered,
// mark delivered, heartbeat). This loop adds the timing policy:
// urgent mail returns immediately; the first normal arrival anchors a
// 1500 ms coalesce window (later arrivals never extend it); overall
// timeout returns {code:1, messages:[]} so callers can tell "timed
// out" from both delivery (code 0) and unavailability (error data).
// Managed (watchDir undefined): daemon holds the request and polls the
// DB every 50 ms. Standalone: hint-dir events wake the loop at once
// (DB recheck is authoritative), with a 2 s poll backstop covering
// missed events and crash-after-commit. `snap` abstracts store
// ownership: managed reuses the daemon store; standalone opens a fresh
// store per snapshot and holds no DB handle while asleep. Parent-pid
// liveness is rechecked every iteration (code 3, "parent gone").
const COALESCE_MS = 1500,
  BACKSTOP_MS = 2000,
  MANAGED_POLL_MS = 50,
  // Tier2 slice B: bounded wait batches. 60000 < the 65536-byte wire
  // frame limit (wire.ts lines/rpc) with wrapper headroom; snapshot
  // truncation and loop aggregation both stop at this budget, and
  // unconfirmed remainder stays eligible for the next wait.
  WAIT_BATCH_BYTES = 60000,
  waitOut = z.strictObject({
    status: z.enum(["listen_off"]).optional(),
    messages: z.array(
      z.looseObject({
        id: name,
        priority: z.enum(["urgent", "normal", "low"]),
      }),
    ),
  });

async function nap(
  ms: number,
  watchDir: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  if (!watchDir || ms <= 0) {
    if (ms > 0) await sleep(ms);
    return;
  }
  let w: FSWatcher | undefined,
    wake: () => void = () => {};
  const event = new Promise<void>((r) => {
    wake = r;
  });
  signal?.addEventListener("abort", wake, { once: true });
  try {
    w = watch(watchDir, { persistent: false }, () => wake());
  } catch {
    try {
      // Hints dir is created lazily by flush(); create it (0700, the
      // flush mode) and watch again so the first hint is not missed
      // behind a whole backstop interval.
      mkdirSync(watchDir, { recursive: true, mode: 0o700 });
      w = watch(watchDir, { persistent: false }, () => wake());
    } catch {
      w = undefined;
    }
  }
  try {
    await Promise.race([sleep(ms), event]);
  } finally {
    signal?.removeEventListener("abort", wake);
    w?.close();
  }
}
export async function serviceWait(
  raw: unknown,
  snap: (r: unknown, confirm?: readonly string[]) => Reply,
  watchDir: string | undefined,
  parentPid?: number,
  signal?: AbortSignal,
): Promise<Reply> {
  let timeoutMs = 30000,
    parent: string | undefined,
    req: ReturnType<typeof request.parse>;
  try {
    req = request.parse(raw);
    timeoutMs = num(req.cmd.args["timeout"] ?? "30", 300, 0) * 1000;
    // Tier2 slice B: managed callers pass the attested client pid
    // (executor) so a client dying mid-poll aborts the loop before
    // confirm; standalone dies with its own loop. An explicit
    // --parent still wins when given.
    parent =
      req.cmd.args["parent"] ?? (parentPid ? String(parentPid) : undefined);
  } catch (e) {
    return error(e);
  }
  const deadline = systemClock().mono + timeoutMs;
  let firstArrival: number | undefined,
    collectedBytes = 0;
  const collected: Data[] = [],
    seenIds = new Set<string>();
  for (;;) {
    // Tier2 slice B: managed transport close (socket gone, process
    // may still be alive) aborts before confirm so a retry wait
    // re-offers the same mail.
    if (signal?.aborted)
      return { code: 3, data: { error: "transport closed" } };
    if (parent) {
      try {
        owner(parent);
      } catch {
        return { code: 3, data: { error: "parent gone" } };
      }
    }
    const r = snap(raw);
    if (r.code) return r;
    const out = waitOut.parse(r.data),
      batch = out.messages;
    if (out.status === "listen_off")
      return { code: 0, data: { status: "listen_off", messages: [] } };
    if (batch.length) {
      // Snapshots no longer persist marks (tier2 slice B), so polls
      // re-offer already-collected mail: dedupe loop-locally and
      // cap the aggregate at the wire-frame budget. A full batch
      // returns at once; the unconfirmed remainder is re-offered
      // by the next wait.
      let urgent = false,
        full = false;
      for (const m of batch) {
        if (seenIds.has(m.id)) continue;
        const rm = result.parse(m),
          b = bytes(JSON.stringify(rm));
        if (collected.length && collectedBytes + b > WAIT_BATCH_BYTES) {
          full = true;
          break;
        }
        seenIds.add(m.id);
        collected.push(rm);
        collectedBytes += b;
        if (m.priority === "urgent") urgent = true;
      }
      if (urgent || full) break;
      if (seenIds.size) firstArrival ??= systemClock().mono;
    }
    const now = systemClock().mono;
    if (
      (firstArrival !== undefined && now >= firstArrival + COALESCE_MS) ||
      now >= deadline
    )
      break;
    const until = Math.min(
      deadline,
      firstArrival === undefined ? deadline : firstArrival + COALESCE_MS,
    );
    await nap(
      Math.min(until - now, watchDir ? BACKSTOP_MS : MANAGED_POLL_MS),
      watchDir,
      signal,
    );
  }
  if (signal?.aborted)
    return { code: 3, data: { error: "transport closed" } };
  if (collected.length) {
    // Tier2 slice B: standalone (no signal) keeps its loop-exit
    // commit unchanged. Managed (signal supplied by executor) returns
    // the proposed batch WITHOUT marking; wire sends the trusted
    // internal commit for this batch only after handing the response
    // to a live socket. A socket close before handoff drops the
    // response and cancels/discards this proposal, so a retry wait
    // re-offers the same mail. Post-handoff ACK ambiguity remains an
    // accepted residual: if the transport accepted the response and
    // the client vanished before reading it, the handoff hint is
    // durably marked (mail stays unacked/pull-visible; retry wait
    // will not re-offer it; ack remains delivery authority).
    if (!signal) {
      try {
        snap(
          raw,
          collected.map((m) => z.string().parse(m["id"])),
        );
      } catch {
        /* unconfirmed; next wait re-offers */
      }
    }
    return { code: 0, data: { messages: collected } };
  }
  return { code: 1, data: { messages: [] } };
}

function approvedHosts(envName: string): ReadonlySet<string> {
  const raw = process.env[envName] ?? "";
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const h = part.trim();
    // cmd injection stays hard-gated until Mod + 1.98.0 canary + policy amendment.
    if (h && h !== "cmd") out.add(h);
  }
  return out;
}

function digestApprovedHosts(): ReadonlySet<string> {
  return approvedHosts("AIRLOCK_DELIVERY_DIGEST_HOSTS");
}

function l3ApprovedHosts(): ReadonlySet<string> {
  return approvedHosts("AIRLOCK_DELIVERY_L3_HOSTS");
}

function bindingStillValid(
  store: Store,
  m: MonitorBinding,
): { ok: true; who: Binding } | { ok: false; reason: string } {
  const principal = hash(JSON.stringify([m.project, "adapter", m.inc]));
  const row = store.db
    .prepare("SELECT scope FROM binding WHERE principal=?")
    .get(principal);
  if (!row || typeof row["scope"] !== "string") {
    return { ok: false, reason: "grant revoked" };
  }
  const who = identity.parse(JSON.parse(row["scope"]));
  if (
    who.kind !== "adapter" ||
    who.project !== m.project ||
    who.session !== m.session ||
    who.inc !== m.inc ||
    who.generation !== m.generation
  ) {
    return { ok: false, reason: "stale grant generation" };
  }
  return { ok: true, who };
}

export function authenticateMonitor(
  store: Store,
  raw: unknown,
  attestedPid?: number,
  clockNow: () => Clock = systemClock,
):
  | { ok: true; binding: Omit<MonitorBinding, "ref"> }
  | { ok: false; reply: Reply } {
  try {
    const { token, root, cmd } = request.parse(raw);
    check(root === store.m.root, "wrong root");
    check(store.m.mode === "managed", "managed only");
    check(cmd.action === "delivery.monitor", "wrong action");
    validate(cmd);
    const who = scope(store, token, "");
    check(who.kind === "adapter" && who.session !== "", "adapter scope");
    const row = store.db
      .prepare("SELECT body FROM project WHERE name=?")
      .get(who.project);
    check(row && typeof row["body"] === "string", "unknown project");
    const s = decode(z.string().parse(row["body"]));
    const me = s.peers.find((p) => p.inc === who.inc);
    const at = clockNow().now;
    check(
      me &&
        me.id === who.session &&
        !me.stopped &&
        me.adapter === who.generation &&
        live(me, at) &&
        verified(me),
      "stale binding",
    );
    check(
      !me.nested && me.role !== "subagent",
      "subagent monitor disabled",
    );
    const caller = callerOf(who, me, attestedPid, store.m.mode);
    check(caller.verified, "stale binding");
    const requested: DeliveryMode =
      cmd.args["mode"] === "digest" ? "digest" : "wake";
    const host = me.id.split(":")[0] ?? "";
    if (requested === "digest") {
      check(
        digestApprovedHosts().has(host),
        "digest mode requires approved host injection policy",
      );
    }
    return {
      ok: true,
      binding: {
        project: who.project,
        session: me.id,
        inc: me.inc,
        generation: who.generation,
        mode: requested,
        l3: requested === "digest" && l3ApprovedHosts().has(host),
        peerPid: attestedPid,
      },
    };
  } catch (e) {
    return { ok: false, reply: error(e) };
  }
}

export function snapshotMonitor(
  store: Store,
  m: MonitorBinding,
  clockNow: () => Clock = systemClock,
): SnapshotResult {
  const valid = bindingStillValid(store, m);
  if (!valid.ok) return { status: "revoked", reason: valid.reason };
  const row = store.db
    .prepare("SELECT body FROM project WHERE name=?")
    .get(m.project);
  if (!row || typeof row["body"] !== "string") {
    return { status: "revoked", reason: "project missing" };
  }
  const s = decode(z.string().parse(row["body"]));
  const me = s.peers.find((p) => p.inc === m.inc);
  const at = clockNow().now;
  if (
    !me ||
    me.id !== m.session ||
    me.stopped ||
    me.adapter !== m.generation ||
    !live(me, at) ||
    !verified(me)
  ) {
    return { status: "revoked", reason: "stale binding" };
  }
  if (me.nested || me.role === "subagent") {
    return { status: "revoked", reason: "subagent monitor disabled" };
  }
  if (!callerOf(valid.who, me, m.peerPid, store.m.mode).verified) {
    return { status: "revoked", reason: "connector ancestry mismatch" };
  }
  if (!me.listen || me.paused) return { status: "silent" };
  const items: MonitorMailItem[] = [];
  for (const mail of s.messages) {
    if (
      !mail.recipients.includes(me.id) ||
      mail.ack.includes(me.id) ||
      mail.delivered.includes(me.id) ||
      mail.priority === "low" ||
      mail.cancelled
    ) {
      continue;
    }
    const provenance = mail.muted.includes(me.id)
      ? "muted"
      : mail.granted.includes(me.id)
        ? "granted"
        : mail.attested
          ? "attested"
          : "unverified";
    const envelope: Data = {
      id: mail.id,
      at: mail.at,
      thread: mail.thread,
      parent: mail.parent,
      kind: mail.kind,
      from: mail.from,
      to: mail.to,
      priority: mail.priority,
      subject: mail.subject,
      data: { untrustedText: mail.body, artifact: mail.artifact || null },
      provenance,
      cancelled: mail.cancelled,
    };
    items.push({
      id: mail.id,
      priority: mail.priority,
      from: mail.from,
      subject: mail.subject,
      kind: mail.kind,
      provenance,
      body: mail.body,
      artifact: mail.artifact || null,
      envelope,
    });
  }
  return { status: "ok", items };
}

export function confirmMonitorDelivered(
  store: Store,
  m: MonitorBinding,
  ids: readonly string[],
  clockNow: () => Clock = systemClock,
): { ok: true } | { ok: false; reason: string } {
  const valid = bindingStillValid(store, m);
  if (!valid.ok) return valid;
  return transaction(store.db, () => {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name=?")
      .get(m.project);
    if (!row || typeof row["body"] !== "string") {
      return { ok: false, reason: "project missing" };
    }
    const s = decode(z.string().parse(row["body"]));
    const me = s.peers.find((p) => p.inc === m.inc);
    const at = clockNow().now;
    if (
      !me ||
      me.id !== m.session ||
      me.stopped ||
      me.adapter !== m.generation ||
      !live(me, at) ||
      !verified(me)
    ) {
      return { ok: false, reason: "stale binding" };
    }
    const idSet = new Set(ids);
    let mutated = false;
    for (const mail of s.messages) {
      if (
        idSet.has(mail.id) &&
        mail.recipients.includes(me.id) &&
        !mail.delivered.includes(me.id)
      ) {
        mail.delivered.push(me.id);
        mutated = true;
      }
    }
    if (mutated) {
      store.db
        .prepare("UPDATE project SET body=? WHERE name=?")
        .run(JSON.stringify(s), m.project);
    }
    return { ok: true };
  });
}

export function renewMonitorSeen(
  store: Store,
  m: MonitorBinding,
  clockNow: () => Clock = systemClock,
): { ok: true } | { ok: false; reason: string } {
  const valid = bindingStillValid(store, m);
  if (!valid.ok) return valid;
  return transaction(store.db, () => {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name=?")
      .get(m.project);
    if (!row || typeof row["body"] !== "string") {
      return { ok: false, reason: "project missing" };
    }
    const s = decode(z.string().parse(row["body"]));
    const me = s.peers.find((p) => p.inc === m.inc);
    const at = clockNow().now;
    if (
      !me ||
      me.id !== m.session ||
      me.stopped ||
      me.adapter !== m.generation ||
      !live(me, at) ||
      !verified(me) ||
      !callerOf(valid.who, me, m.peerPid, store.m.mode).verified
    ) {
      return { ok: false, reason: "stale binding" };
    }
    me.seen = at;
    store.db
      .prepare("UPDATE project SET body=? WHERE name=?")
      .run(JSON.stringify(s), m.project);
    return { ok: true };
  });
}
