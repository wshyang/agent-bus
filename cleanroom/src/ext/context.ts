// Handler context (task 5.6, design D3): the frozen redacted
// snapshot, MailOps, OwnState and CoreOps handed to extension
// handlers. Every write op is validated against the caller and the
// manifest capabilities, applied to the kernel's private working
// copy inside the service transaction (no separate effect log is
// built: the transaction draft itself is the record, and notify
// emits below survive commit). Any rejected op marks the context
// failed; the loader wrapper
// turns that into a fault after the handler returns, so the whole
// transaction rolls back and nothing is partial.
import {
  bytes,
  check,
  fail,
  id,
  num,
  type Data,
} from "../common.ts";
import { z } from "zod";
import {
  ack as kernelAck,
  live,
  peer,
  required,
  send as kernelSend,
  type Context,
  type Mail,
  type Peer,
} from "../domain.ts";
import type {
  Caller,
  CommandContext,
  CoreOps,
  MailOps,
  MailView,
  NotifyEvent,
  OwnedSection,
  OwnState,
  Snapshot,
} from "./api.ts";

// Per-extension own-state slice cap, whole-value JSON bytes (5.6).
export const OWN_STATE_CAP_BYTES = 65536;

export type Emitted = { event: NotifyEvent; payload: unknown };

export interface BuiltContext {
  context: CommandContext;
  emitted: Emitted[];
  // Lifetime (sol-HIGH): closes the op context. After close,
  // every op (incl. retained callbacks invoked post-return)
  // refuses before any effect. Callers close in a finally
  // around handler invocation, success or failure alike.
  close(): void;
  // Set when any op was rejected (design D3: the transaction rolls
  // back whole). The loader wrapper refuses the call if the handler
  // caught the rejection and returned normally.
  failed: string | null;
}

const SECTION_OWNERS: Record<OwnedSection, string> = {
  leases: "builtin:leader",
  lead: "builtin:leader",
  epoch: "builtin:leader",
  expires: "builtin:leader",
  checkpoint: "builtin:leader",
  tasks: "builtin:work",
  run: "builtin:work",
  verifier: "builtin:work",
  request: "builtin:work",
  usage: "builtin:usage",
  artifacts: "builtin:context",
  proofs: "builtin:context",
};

const SECTION_KIND: Record<OwnedSection, "array" | "string" | "number"> = {
  leases: "array",
  lead: "string",
  epoch: "number",
  expires: "number",
  checkpoint: "string",
  tasks: "array",
  run: "string",
  verifier: "string",
  request: "string",
  usage: "array",
  artifacts: "array",
  proofs: "array",
};

const sendResult = z.strictObject({
  id: z.string(),
  priority: z.string(),
  thread: z.string(),
  parent: z.string().nullable(),
  recipients: z.number(),
});

const NOTIFY_EVENTS: readonly NotifyEvent[] = [
  "command.committed",
  "mail.committed",
  "peer.registered",
  "peer.stopped",
  "leader.changed",
  "daemon.start",
  "daemon.stop",
];

function walk(v: unknown): void {
  if (v !== null && typeof v === "object") {
    for (const x of Object.values(v)) walk(x);
    Object.freeze(v);
  }
}

function freezeRecord(v: Record<string, unknown>): Snapshot {
  walk(v);
  return v;
}

function cloneJson(v: unknown): unknown {
  const text = JSON.stringify(v);
  check(text !== undefined, "value must be JSON");
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

function peerSummary(p: Peer, at: number): Record<string, unknown> {
  // Redacted peer summary (design D3): id alias role vendor listen
  // live only — never pid, start, grant, inc, adapter, observation.
  return {
    id: p.id,
    alias: p.alias,
    role: p.role,
    vendor: p.vendor,
    listen: p.listen,
    live: live(p, at),
  };
}

function visible(c: Context, m: Mail): boolean {
  // Same rule as read()/findMail() visibility (design D3).
  if (m.to === "board:" + c.who.project) return true;
  const me = c.me;
  return (
    !!me &&
    (m.recipients.includes(me.id) || m.from === me.id || m.claim === me.inc)
  );
}

function mailView(m: Mail): MailView {
  return {
    id: m.id,
    from: m.from,
    to: m.to,
    body: m.body,
    subject: m.subject,
    kind: m.kind,
    at: m.at,
  };
}

function buildSnapshot(
  c: Context,
  owner: string,
  isBuiltin: boolean,
): Snapshot {
  const { s } = c,
    at = c.at,
    ownSlice = s.ext[owner];
  const extView: Record<string, unknown> =
    ownSlice === undefined ? {} : { [owner]: structuredClone(ownSlice) };
  if (isBuiltin) {
    // Full read-only project snapshot for builtins (they implement
    // board, status and work); other extensions' slices withheld.
    const full: Record<string, unknown> = {
      peers: structuredClone(s.peers),
      messages: structuredClone(s.messages),
      epoch: s.epoch,
      lead: s.lead,
      expires: s.expires,
      checkpoint: s.checkpoint,
      leases: structuredClone(s.leases),
      trust: s.trust,
      artifacts: structuredClone(s.artifacts),
      proofs: structuredClone(s.proofs),
      run: s.run,
      verifier: s.verifier,
      request: s.request,
      tasks: structuredClone(s.tasks),
      usage: structuredClone(s.usage),
      ext: extView,
    };
    return freezeRecord(full);
  }
  const me = c.me;
  const redacted: Record<string, unknown> = {
    caller: me ? peerSummary(me, at) : null,
    peers: s.peers
      .filter((p) => !p.nested || p === me)
      .map((p) => peerSummary(p, at)),
    mail: s.messages.filter((m) => visible(c, m)).map(mailView),
    ext: extView,
  };
  return freezeRecord(redacted);
}

export function buildContext(
  c: Context,
  opts: {
    owner: string;
    mode: "standalone" | "managed";
    capabilities: readonly string[];
    root?: string;
    // HIGH3 / HIGH B: enclosing command's actual-args classification,
    // computed ONCE by service() and threaded on c.access (which
    // wins when present). This field is only a fallback for direct
    // unit-test callers that build a context without c.access.
    // Read contexts reject every mutating op (outside the write
    // txn they could not persist, and SQL hint/pledge writes would
    // leak); find/get stay available.
    write?: boolean;
  },
): BuiltContext {
  const { owner, mode } = opts,
    // Single-access: the threaded classification is authoritative;
    // never recompute registry access here (access callbacks are
    // executable JS and may disagree on a second call).
    write = c.access?.canWrite ?? opts.write ?? false,
    caps = new Set(opts.capabilities),
    isBuiltin = owner.startsWith("builtin:"),
    emitted: Emitted[] = [];
  let failed: string | null = null;
  let closed = false;
  // Run one op: a rejection marks the context failed (whole-
  // transaction rollback) and propagates as the op's fault.
  // The closed check comes first, so retained closures invoked
  // after the handler returned (timers, orphaned async
  // continuations) can never mutate the draft post-return.
  const op = <T>(fn: () => T): T => {
    check(!closed, "op context closed");
    try {
      return fn();
    } catch (e) {
      failed = e instanceof Error ? e.message : "extension op rejected";
      throw e;
    }
  };
  const has = (cap: string) => {
    check(caps.has(cap), `capability not declared: ${cap}`);
  };
  const mut = (name: string) =>
    check(write, `read context rejects mutating op: ${name}`);
  const derived = (action: string, args: Record<string, string>): Context => ({
    ...c,
    cmd: { action, op: c.cmd.op, args },
  });
  const findRow = (mid: string): Mail => {
    const row = c.s.messages.find((m) => m.id === mid);
    check(row, "unknown mail");
    return row;
  };
  const peerBySession = (session: string): Peer => {
    const p =
      c.s.peers.find((x) => x.inc === session) ??
      c.s.peers.find((x) => x.id === session);
    check(p, "unknown peer session");
    return p;
  };

  const mail: MailOps = {
    send: (m) =>
      op(() => {
        has("mail.send");
        check(write, "read context rejects mutating op: mail.send");
        const args: Record<string, string> = { to: m.to, body: m.body };
        if (m.subject !== undefined) args["subject"] = m.subject;
        if (m.kind !== undefined) args["kind"] = m.kind;
        if (m.priority !== undefined) args["priority"] = m.priority;
        if (m.artifact !== undefined) args["artifact"] = m.artifact;
        if (m.allowOffline) args["allow-offline"] = "true";
        if (m.proof !== undefined) args["proof"] = m.proof;
        const out = kernelSend(derived("send", args), args, m.batch ?? "");
        return sendResult.parse(out);
      }),
    reply: (mid, m) =>
      op(() => {
        has("mail.send");
        check(write, "read context rejects mutating op: mail.reply");
        const args: Record<string, string> = { id: mid, body: m.body };
        if (m.subject !== undefined) args["subject"] = m.subject;
        if (m.kind !== undefined) args["kind"] = m.kind;
        if (m.priority !== undefined) args["priority"] = m.priority;
        if (m.artifact !== undefined) args["artifact"] = m.artifact;
        const out = kernelSend(derived("reply", args), args);
        return sendResult.parse(out);
      }),
    ack: (mid) =>
      op(() => {
        has("mail.read");
        check(write, "read context rejects mutating op: mail.ack");
        kernelAck(c, findRow(mid));
      }),
    find: (q) =>
      op(() => {
        has("mail.read");
        const offset = num(String(q.offset ?? 0), 100000, 0),
          limit = num(String(q.limit ?? 20), 100000, 0);
        return c.s.messages
          .filter(
            (m) =>
              visible(c, m) &&
              (q.id === undefined || m.id === q.id) &&
              (q.thread === undefined || m.thread === q.thread),
          )
          .slice(offset, offset + limit)
          .map(mailView);
      }),
  };

  const own: OwnState<unknown> = {
    get: () => {
      const v = c.s.ext[owner];
      if (v === undefined) return undefined;
      const cloned = structuredClone(v);
      walk(cloned);
      return cloned;
    },
    set: (next) =>
      op(() => {
        has("state.own");
        check(write, "read context rejects mutating op: own.set");
        const text = JSON.stringify(next);
        check(text !== undefined, "own state must be JSON");
        const size = bytes(text);
        check(
          size <= OWN_STATE_CAP_BYTES,
          `own state slice cap exceeded: ${size} > ${OWN_STATE_CAP_BYTES} bytes`,
        );
        c.s.ext[owner] = z.json().parse(JSON.parse(text));
      }),
  };

  const core: CoreOps = {
    section: (k) =>
      op(() => {
        check(
          SECTION_OWNERS[k] === owner,
          `section ${k} owned by ${SECTION_OWNERS[k]}`,
        );
      const bag: Record<string, unknown> = c.s;
      return {
        get: () =>
          op(() => {
            const v = structuredClone(bag[k]);
            walk(v);
            return v;
          }),
        set: (next) =>
          op(() => {
            mut("core.section.set");
            const kind = SECTION_KIND[k],
              value = cloneJson(next);
            if (kind === "array") check(Array.isArray(value), `section ${k} must be an array`);
            else if (kind === "string")
              check(typeof value === "string", `section ${k} must be a string`);
            else
              check(
                typeof value === "number" && Number.isFinite(value),
                `section ${k} must be a number`,
              );
            bag[k] = value;
          }),
       };
      }),
    peers: {
      setFlags: (session, f) =>
        op(() => {
          mut("core.peers.setFlags");
          const p = peerBySession(session);
          for (const key of ["paused", "busy", "listen"] as const) {
            const v = f[key];
            if (v === undefined) continue;
            check(typeof v === "boolean", `peer flag ${key} must be boolean`);
            p[key] = v;
          }
        }),
      setLists: (session, l) =>
        op(() => {
          mut("core.peers.setLists");
          const p = peerBySession(session);
          for (const key of ["block", "allow", "trust", "deny"] as const) {
            const v = l[key];
            if (v === undefined) continue;
            if (key === "allow" && v === null) {
              p.allow = null;
              continue;
            }
            check(
              Array.isArray(v) && v.every((x) => typeof x === "string"),
              `peer list ${key} must be a string array`,
            );
            p[key] = [...v];
          }
        }),
      setModel: (session, model) =>
        op(() => {
          mut("core.peers.setModel");
          const p = peerBySession(session);
          p.desired = model;
          const generation = ++p.generation;
          return generation;
        }),
    },
    claims: {
      claim: (mid, until) =>
        op(() => {
          mut("core.claims.claim");
          check(
            typeof until === "number" && Number.isFinite(until) && until >= 0,
            "claim until must be a nonnegative number",
          );
          const row = findRow(mid),
            me = required(c);
          check(!row.cancelled, "mail cancelled");
          row.claim = me.inc;
          row.until = until;
          c.pledge(me.id, row.id);
        }),
      release: (mid) =>
        op(() => {
          mut("core.claims.release");
          const row = findRow(mid),
            me = required(c);
          // Mirror builtin work.ts release-claim: until===0 is a
          // load-sanitized (pre-mono) claim, holder-releasable so
          // recovery mail does not stick; expired mono claims are not.
          check(
            row.claim === me.inc &&
              !row.ack.length &&
              !row.cancelled &&
              (row.until > c.clock.mono || row.until === 0),
            "claim not releasable",
          );
          row.claim = "";
          row.until = 0;
          row.recovery = false;
          c.consume(me.id, row.id);
        }),
      cancel: (mid) =>
        op(() => {
          mut("core.claims.cancel");
          const row = findRow(mid),
            me = required(c);
          check(
            row.claim === me.inc || row.from === me.id,
            "claim not cancellable",
          );
          row.cancelled = true;
        }),
      setCancelled: (mid) =>
        op(() => {
          mut("core.claims.setCancelled");
          const row = findRow(mid);
          row.cancelled = true;
        }),
      consume: (session, mid) =>
        op(() => {
          mut("core.claims.consume");
          findRow(mid);
          c.consume(session, mid);
        }),
    },
    hint: (target, ref) =>
      op(() => {
        mut("core.hint");
        c.hint(target, ref);
      }),
  };

  // Task 3.3: the published caller is frozen — verified is the
  // kernel identity result (identity.ts callerOf), never settable
  // by a handler (readonly types alone do not stop a JS handler).
  const caller: Caller = Object.freeze({
    principal: c.caller.principal,
    kind: c.caller.kind,
    project: c.caller.project,
    session: c.caller.session,
    verified: c.caller.verified,
  });
  const context: CommandContext = {
    caller,
    access: Object.freeze({ canWrite: write }),
    mode,
    root: opts.root ?? "",
    clock: c.clock,
    newId: () => id(),
    view: buildSnapshot(c, owner, isBuiltin),
    emit: (event, payload) =>
      op(() => {
        check(NOTIFY_EVENTS.includes(event), `unknown notify event: ${event}`);
        emitted.push({ event, payload });
      }),
    fail: (message, code) => {
      failed = message;
      return fail(message, code);
    },
  };
  // Undeclared ops are omitted (design D3); declared ops re-check
  // their capability at call time. The published fields are
  // readonly, so attach by spread.
  const full: CommandContext = {
    ...context,
    ...(caps.has("mail.send") || caps.has("mail.read") ? { mail } : {}),
    ...(caps.has("state.own") ? { own } : {}),
    ...(isBuiltin && caps.has("core.write") ? { core } : {}),
  };
  // Shallow-freeze the whole published surface so a handler cannot
  // swap ctx.caller wholesale either; sub-op objects stay live
  // closures over the draft (their calls are op()-gated).
  Object.freeze(full);
  return {
    context: full,
    emitted,
    close: () => {
      closed = true;
    },
    get failed() {
      return failed;
    },
  };
}

// --- Narrowed builtin seams (task 5.8) ---------------------------------
// Builtin handlers receive only the CommandContext above. These
// helpers parse the builtin full snapshot (view) into typed rows and
// re-express the old domain gates (required/resolve/leader/human)
// over it, so the ported bodies keep their legacy checks, messages
// and codes while writes go through the ops.

export type NarrowHandler = (
  ctx: CommandContext,
  args: Readonly<Record<string, string>>,
  action: string,
) => Data;

// Capabilities granted to each builtin owner when service.ts builds
// its context. CoreOps attach only for builtin owners declaring
// core.write (see buildContext); mail ops attach per declaration.
export const BUILTIN_CAPABILITIES: Readonly<Record<string, readonly string[]>> =
  {
    "builtin:messaging": ["mail.send", "mail.read"],
    "builtin:trust": ["core.write"],
    "builtin:work": ["mail.send", "core.write"],
    "builtin:leader": ["core.write"],
    "builtin:context": ["core.write"],
    "builtin:usage": ["core.write"],
    "builtin:model": ["core.write"],
  };

const mailRow = z.strictObject({
  id: z.string(),
  from: z.string(),
  at: z.number(),
  to: z.string(),
  subject: z.string(),
  body: z.string(),
  kind: z.string(),
  priority: z.enum(["urgent", "normal", "low"]),
  thread: z.string(),
  parent: z.string().nullable(),
  recipients: z.array(z.string()),
  ack: z.array(z.string()),
  delivered: z.array(z.string()),
  muted: z.array(z.string()),
  granted: z.array(z.string()),
  attested: z.boolean(),
  claim: z.string(),
  until: z.number(),
  cancelled: z.boolean(),
  recovery: z.boolean(),
  artifact: z.string(),
  batch: z.string(),
});
export type MailRow = z.infer<typeof mailRow>;

export const taskRow = z.strictObject({
  id: z.string(),
  title: z.string(),
  deps: z.array(z.string()),
  state: z.string(),
  worker: z.string(),
  vendor: z.string(),
  reviewer: z.string(),
  review: z.string(),
  revision: z.string(),
  request: z.string(),
  run: z.string(),
});
export type TaskRow = z.infer<typeof taskRow>;

export const leaseRow = z.strictObject({
  resource: z.string(),
  holder: z.string(),
  expires: z.number(),
});
export type LeaseRow = z.infer<typeof leaseRow>;

export const usageRow = z.strictObject({
  spawn: z.string(),
  fresh: z.number().nullable(),
  cacheRead: z.number().nullable(),
  cacheWrite: z.number().nullable(),
  output: z.number().nullable(),
  cost: z.number().nullable(),
});
export type UsageRow = z.infer<typeof usageRow>;

export const artifactRow = z.strictObject({
  id: z.string(),
  kind: z.string(),
  body: z.string(),
  author: z.string(),
});
export type ArtifactRow = z.infer<typeof artifactRow>;

const scalarsSchema = z.looseObject({
  lead: z.string(),
  epoch: z.number(),
  expires: z.number(),
  checkpoint: z.string(),
  trust: z.boolean(),
  run: z.string(),
  verifier: z.string(),
  request: z.string(),
});
export type StateScalars = z.infer<typeof scalarsSchema>;

export function peerRows(ctx: CommandContext): Peer[] {
  return peer.array().parse(ctx.view["peers"]);
}
export function mailRows(ctx: CommandContext): MailRow[] {
  return mailRow.array().parse(ctx.view["messages"]);
}
export function taskRows(ctx: CommandContext): TaskRow[] {
  return taskRow.array().parse(ctx.view["tasks"]);
}
export function leaseRows(ctx: CommandContext): LeaseRow[] {
  return leaseRow.array().parse(ctx.view["leases"]);
}
export function usageRows(ctx: CommandContext): UsageRow[] {
  return usageRow.array().parse(ctx.view["usage"]);
}
export function artifactRows(ctx: CommandContext): ArtifactRow[] {
  return artifactRow.array().parse(ctx.view["artifacts"]);
}
export function stateScalars(ctx: CommandContext): StateScalars {
  return scalarsSchema.parse(ctx.view);
}

// domain.required(c), over the snapshot: the caller must be a
// registered session peer.
export function requiredPeer(ctx: CommandContext): Peer {
  const me = peerRows(ctx).find((p) => p.id === ctx.caller.session);
  check(me, "session required");
  return me;
}

// domain.resolve(s, to), over the snapshot rows.
export function resolvePeer(ctx: CommandContext, to: string): Peer {
  const candidates = peerRows(ctx).filter((p) =>
    to.startsWith("@") ? p.alias === to.slice(1) : p.id === to,
  );
  const p = candidates[0];
  check(p && candidates.length === 1, "unknown or ambiguous peer");
  return p;
}

// domain.leader(c), over the snapshot: caller holds an unexpired
// lease at the presented epoch.
export function leaderPeer(
  ctx: CommandContext,
  epoch: string | undefined,
): Peer {
  const me = requiredPeer(ctx),
    sc = stateScalars(ctx),
    arg = epoch ?? "",
    stored = String(sc.epoch),
    isNum = (s: string) => /^\+?\d+$/.test(s),
    epochOk =
      isNum(stored) && isNum(arg)
        ? Number(stored) === Number(arg)
        : stored === arg;
  check(
    sc.lead === me.inc && sc.expires > ctx.clock.mono && epochOk,
    "stale epoch",
    6,
  );
  return me;
}

// domain.human(c), over the caller kind.
export function humanOp(ctx: CommandContext): void {
  check(ctx.caller.kind === "owner", "operator required");
}
