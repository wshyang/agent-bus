// Handler context (task 5.6, design D3): the frozen redacted
// snapshot, MailOps, OwnState and CoreOps handed to extension
// handlers. Every write op is validated against the caller and the
// manifest capabilities, applied to the kernel's private working
// copy inside the service transaction, and recorded in an effect
// list. Any rejected op marks the context failed; the loader wrapper
// turns that into a fault after the handler returns, so the whole
// transaction rolls back and nothing is partial.
import {
  bytes,
  check,
  fail,
  id,
  num,
} from "../common.ts";
import { z } from "zod";
import {
  ack as kernelAck,
  live,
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

// Closed effect union: one entry per applied write op. This list is
// the seam where a later host:"worker" returns the same ops as data.
export type Effect =
  | { op: "mail.send"; id: string; to: string }
  | { op: "mail.reply"; id: string; parent: string }
  | { op: "mail.ack"; id: string }
  | {
      op: "own.set";
      name: string;
      bytes: number;
    }
  | {
      op: "core.section";
      section: OwnedSection;
    }
  | { op: "core.peers.flags"; session: string }
  | { op: "core.peers.lists"; session: string }
  | {
      op: "core.claims";
      action: "claim" | "release" | "cancel";
      id: string;
    }
  | { op: "core.hint"; target: string; ref: string };

export type Emitted = { event: NotifyEvent; payload: unknown };

export interface BuiltContext {
  context: CommandContext;
  effects: Effect[];
  emitted: Emitted[];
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
  },
): BuiltContext {
  const { owner, mode } = opts,
    caps = new Set(opts.capabilities),
    isBuiltin = owner.startsWith("builtin:"),
    effects: Effect[] = [],
    emitted: Emitted[] = [];
  let failed: string | null = null;
  // Run one op: a rejection marks the context failed (whole-
  // transaction rollback) and propagates as the op's fault.
  const op = <T>(fn: () => T): T => {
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
        const args: Record<string, string> = { to: m.to, body: m.body };
        if (m.subject !== undefined) args["subject"] = m.subject;
        if (m.kind !== undefined) args["kind"] = m.kind;
        if (m.priority !== undefined) args["priority"] = m.priority;
        if (m.artifact !== undefined) args["artifact"] = m.artifact;
        const out = kernelSend(derived("send", args), args);
        effects.push({ op: "mail.send", id: out.id, to: m.to });
        return { id: out.id };
      }),
    reply: (mid, m) =>
      op(() => {
        has("mail.send");
        const args: Record<string, string> = { id: mid, body: m.body };
        if (m.subject !== undefined) args["subject"] = m.subject;
        if (m.kind !== undefined) args["kind"] = m.kind;
        const out = kernelSend(derived("reply", args), args);
        effects.push({ op: "mail.reply", id: out.id, parent: mid });
        return { id: out.id };
      }),
    ack: (mid) =>
      op(() => {
        has("mail.read");
        kernelAck(c, findRow(mid));
        effects.push({ op: "mail.ack", id: mid });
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
        const text = JSON.stringify(next);
        check(text !== undefined, "own state must be JSON");
        const size = bytes(text);
        check(
          size <= OWN_STATE_CAP_BYTES,
          `own state slice cap exceeded: ${size} > ${OWN_STATE_CAP_BYTES} bytes`,
        );
        c.s.ext[owner] = z.json().parse(JSON.parse(text));
        effects.push({ op: "own.set", name: owner, bytes: size });
      }),
  };

  const core: CoreOps = {
    section: (k) => {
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
            effects.push({ op: "core.section", section: k });
          }),
      };
    },
    peers: {
      setFlags: (session, f) =>
        op(() => {
          const p = peerBySession(session);
          for (const key of ["paused", "busy", "listen"] as const) {
            const v = f[key];
            if (v === undefined) continue;
            check(typeof v === "boolean", `peer flag ${key} must be boolean`);
            p[key] = v;
          }
          effects.push({ op: "core.peers.flags", session });
        }),
      setLists: (session, l) =>
        op(() => {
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
          effects.push({ op: "core.peers.lists", session });
        }),
    },
    claims: {
      claim: (mid, until) =>
        op(() => {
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
          effects.push({ op: "core.claims", action: "claim", id: mid });
        }),
      release: (mid) =>
        op(() => {
          const row = findRow(mid),
            me = required(c);
          check(
            row.claim === me.inc &&
              !row.ack.length &&
              !row.cancelled &&
              row.until > c.at,
            "claim not releasable",
          );
          row.claim = "";
          row.until = 0;
          c.consume(me.id, row.id);
          effects.push({ op: "core.claims", action: "release", id: mid });
        }),
      cancel: (mid) =>
        op(() => {
          const row = findRow(mid),
            me = required(c);
          check(
            row.claim === me.inc || row.from === me.id,
            "claim not cancellable",
          );
          row.cancelled = true;
          effects.push({ op: "core.claims", action: "cancel", id: mid });
        }),
    },
    hint: (target, ref) =>
      op(() => {
        c.hint(target, ref);
        effects.push({ op: "core.hint", target, ref });
      }),
  };

  const caller: Caller = {
    principal: c.caller.principal,
    kind: c.caller.kind,
    project: c.caller.project,
    session: c.caller.session,
    verified: c.caller.verified,
  };
  const context: CommandContext = {
    caller,
    mode,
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
  return {
    context: full,
    effects,
    emitted,
    get failed() {
      return failed;
    },
  };
}
