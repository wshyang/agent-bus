import { z } from "zod";
import type { Clock } from "./clock.ts";
import type { NotifyEvent } from "./ext/api.ts";
import { runGates } from "./ext/events.ts";
import {
  sid,
  name,
  digest,
  owner,
  check,
  num,
  bounded,
  fail,
  id,
  hash,
  type Command,
  type Data,
} from "./common.ts";
const text = z.string(),
  time = z.int().nonnegative();
export const peer = z.strictObject({
  id: sid,
  alias: name,
  source: text,
  grant: text,
  observation: text,
  adapter: text,
  inc: name,
  pid: text,
  start: digest,
  role: name,
  vendor: name,
  seen: time,
  stopped: time,
  paused: z.boolean(),
  busy: z.boolean(),
  listen: z.boolean(),
  nested: z.boolean(),
  block: sid.array(),
  allow: sid.array().nullable(),
  trust: text.array(),
  deny: sid.array(),
  model: text,
  desired: text,
  generation: time,
  hold: z.boolean().default(false),
});
export type Peer = z.infer<typeof peer>;
const kinds = z.enum([
  "task.assign",
  "task.result",
  "task.cancel",
  "query",
  "reply",
  "handoff",
  "blocker",
  "decision.needed",
  "notice",
  "leader.changed",
]);
const priority = z.enum(["urgent", "normal", "low"]);
const mail = z.strictObject({
  id: name,
  from: sid,
  at: time,
  to: text,
  subject: text,
  body: text,
  kind: kinds,
  priority,
  thread: name,
  parent: text.nullable(),
  recipients: sid.array(),
  ack: sid.array(),
  // Wait-delivered (ticket 14): marked by kernel wait, distinct from ack.
  // Default keeps pre-4.1 states decodable.
  delivered: sid.array().default([]),
  muted: sid.array(),
  granted: sid.array(),
  attested: z.boolean(),
  claim: text,
  // Mono-domain claim deadline (task 2.2): compare only to clock.mono.
  until: time,
  cancelled: z.boolean(),
  // Daemon-restart transition (task 2.1): an interrupted claim is
  // recovery-required — not claimable and not ackable via the claim
  // until the holder releases it or an authorized recovery runs.
  // Default keeps pre-2.1 states decodable.
  recovery: z.boolean().default(false),
  artifact: text,
  batch: text,
});
export type Mail = z.infer<typeof mail>;
const task = z.strictObject({
  id: name,
  title: text,
  deps: name.array(),
  state: z.enum([
    "pending",
    "working",
    "in_review",
    "waiting_on_peer",
    "blocked",
    "done",
    "failed",
    "cancelled",
  ]),
  worker: text,
  vendor: text,
  reviewer: text,
  review: text,
  revision: text,
  request: text,
  run: name,
});
const state = z.strictObject({
  peers: peer.array(),
  messages: mail.array(),
  epoch: time,
  lead: text,
  expires: time,
  // Daemon generation stamp (task 2.1): generation that last ran the
  // restart transition for this project; "" before the first managed
  // daemon. Default keeps pre-2.1 states decodable.
  daemonGen: text.default(""),
  checkpoint: text,
  leases: z
    .strictObject({ resource: text, holder: text, expires: time })
    .array(),
  trust: z.boolean(),
  artifacts: z
    .strictObject({ id: digest, body: text, author: text, kind: text })
    .array(),
  // Attest-proof expiries are mono-domain deadlines (task 2.2).
  proofs: z
    .strictObject({
      key: digest,
      inc: text,
      expires: time,
      op: name,
      fingerprint: digest,
    })
    .array(),
  run: text,
  verifier: text,
  request: text,
  tasks: task.array(),
  usage: z
    .strictObject({
      spawn: name,
      fresh: time.nullable(),
      cacheRead: time.nullable(),
      cacheWrite: time.nullable(),
      output: time.nullable(),
      cost: time.nullable(),
    })
    .array(),
  // Per-extension own-state slices (task 5.6, design D3): keyed by
  // owning extension name, JSON values only, size-capped at the
  // context seam. Default keeps pre-5.6 state rows decodable.
  ext: z.record(z.string(), z.json()).default({}),
});
export const empty = () =>
  state.parse({
    peers: [],
    messages: [],
    epoch: 0,
    lead: "",
    expires: 0,
    daemonGen: "",
    checkpoint: "",
    leases: [],
    trust: false,
    artifacts: [],
    proofs: [],
    run: "",
    verifier: "",
    request: "",
    tasks: [],
    usage: [],
    ext: {},
  });
export type State = z.infer<typeof state>;
export const decode = (s: string) => state.parse(JSON.parse(s));
export const identity = z.strictObject({
  project: name,
  principal: name,
  kind: z.enum(["session", "view", "adapter", "owner"]),
  session: text,
  inc: text,
  package: text,
  generation: text,
});
export type Binding = z.infer<typeof identity>;
// Kernel identity result (design D3): frozen, built only in identity.ts
// from OS start-time + connect attestation. Never settable by request data
// or by an extension op.
export type Caller = Readonly<{
  principal: string;
  kind: Binding["kind"];
  project: string;
  session: string;
  verified: boolean;
}>;
export type Context = {
  s: State;
  who: Binding;
  caller: Caller;
  me: Peer | undefined;
  at: number;
  clock: Clock;
  cmd: Command;
  // Single-access threading (HIGH B): classification computed once
  // by service() from the actual args, frozen and threaded here;
  // mutators consume it and never recompute registry access.
  // Optional only so direct unit-test contexts can omit it (the
  // service path always sets it).
  access?: Readonly<{ canWrite: boolean }>;
  // Pipeline mode (store.m.mode, set by service()): managed queue
  // fence in send() below. Optional only so direct unit-test
  // contexts omit it and keep standalone behaviour.
  mode?: "standalone" | "managed";
  // Tier2 slice B: serviceWait loop-exit confirm ids, injected only
  // through service()'s internal argument (never request args).
  confirmWait?: readonly string[] | undefined;
  hint: (target: string, ref: string) => void;
  pledge: (target: string, ref: string) => void;
  consume: (target: string, ref: string) => void;
  // Post-commit notify seams (task 5.7): handler-emitted events
  // (set by the loader wrapper from the built context) and kernel
  // mail written by send() below; service() delivers both only
  // after the transaction commits.
  emitted?: { event: NotifyEvent; payload: unknown }[];
  mail?: { id: string; to: string }[];
};
export function verified(p: Peer) {
  try {
    return owner(p.pid) === p.start;
  } catch {
    return false;
  }
}
export function live(p: Peer, at: number) {
  return !p.stopped && at - p.seen <= 300000 && verified(p);
}
// Ticket 11 (task 2.1): a new daemon generation revokes every lease,
// marks still-active claims recovery-required (no implicit adoption),
// and keeps the leader only when its holder re-verifies alive at the
// first post-restart request (live(): verified start + recent seen).
// Task 3.4: generation mismatch also kills trust — peer trust grants
// were verified live() in the dead generation, and project-wide
// trust must be re-enabled by the operator; both re-grantable now.
export function daemonRestart(s: State, gen: string, at: number, mono: number) {
  s.leases = [];
  for (const p of s.peers) p.trust = [];
  s.trust = false;
  for (const m of s.messages)
    if (m.claim && !m.cancelled && !m.ack.length && m.until > mono)
      m.recovery = true;
  const holder = s.peers.find((p) => p.inc === s.lead);
  if (s.lead && !(holder && live(holder, at))) {
    s.lead = "";
    s.expires = 0;
    s.checkpoint = "";
  }
  s.daemonGen = gen;
}
// Task 3.4 (standalone analogue): standalone has no daemon generation
// to mismatch, so trust grants naming a stopped (dead) incarnation
// are pruned fail-closed at dispatch entry instead. A later heartbeat
// revive does not resurrect them; the holder must re-grant (trust.add
// already requires live()).
export function pruneDeadTrust(s: State) {
  const alive = new Set(s.peers.filter((p) => !p.stopped).map((p) => p.inc));
  for (const p of s.peers) p.trust = p.trust.filter((inc) => alive.has(inc));
}
export function resolve(s: State, to: string) {
  const candidates = s.peers.filter((p) =>
    to.startsWith("@") ? p.alias === to.slice(1) : p.id === to,
  );
  const p = candidates[0];
  check(p && candidates.length === 1, "unknown or ambiguous peer");
  return p;
}
export function required(c: Context) {
  check(c.me, "session required");
  return c.me;
}
export function human(c: Context) {
  check(c.who.kind === "owner", "operator required");
}
export function leader(c: Context) {
  const p = required(c);
  // R13 acceptance-only: both-numeric epoch spellings ("+1", "01")
  // compare numerically; anything else falls back to stringwise
  // (non-integer epochs stay refused as stale, R14).
  const arg = c.cmd.args["epoch"] ?? "",
    stored = String(c.s.epoch),
    isNum = (s: string) => /^\+?\d+$/.test(s),
    epochOk =
      isNum(stored) && isNum(arg)
        ? Number(stored) === Number(arg)
        : stored === arg;
  check(
    c.s.lead === p.inc && c.s.expires > c.clock.mono && epochOk,
    "stale epoch",
    6,
  );
  return p;
}
export const queue = /^queue:(any|pi|claude|agy|opencode)\/([\w.-]{1,96})$/;
export function permitted(to: Peer, from: Peer) {
  return (
    !to.block.includes(from.id) && (!to.allow || to.allow.includes(from.id))
  );
}
function mentions(body: string) {
  const clean = body.replace(
    /```[\s\S]*?(?:```|$)|`[^`]*`|^\s*>.*$|"[^"]*"|'[^']*'/gm,
    " ",
  );
  return Array.from(
    clean.matchAll(/(?:^|\s)@([\w.-]+(?::[\w.-]+)?)/g),
    (m) => m[1],
  ).filter((n): n is string => !!n);
}
export function proofFingerprint(args: Command["args"]) {
  return hash(
    JSON.stringify(
      Object.entries(args)
        .filter(([k]) => k !== "proof")
        .sort(),
    ),
  );
}
export function send(c: Context, a: Command["args"], batch = "") {
  const { s, at, who } = c,
    from = required(c),
    project = who.project;
  let to = a["to"] ?? "",
    parent: Mail | undefined;
  if (c.cmd.action === "post") to = "board";
  if (c.cmd.action === "reply") {
    parent = s.messages.find((m) => m.id === a["id"]);
    check(
      parent &&
        (parent.from === from.id ||
          parent.recipients.includes(from.id) ||
          parent.to.startsWith("board:") ||
          parent.claim === from.inc),
      "unknown message",
    );
    to = parent.to.startsWith("board:")
      ? parent.to
      : parent.from === from.id
        ? parent.to
        : parent.from;
    check(to !== from.id, "self reply");
  }
  // Managed queue fence: service()'s pipeline fence sees only the
  // outer args.to, so a queue: recipient RESOLVED here (nested
  // sends — tasks_update verifier mail, fanout slices, reply to
  // own queue mail) is refused at the kernel send that resolves
  // it, with the pipeline fence's exact fault (code 2).
  check(
    !(c.mode === "managed" && to.startsWith("queue:")),
    "managed workflow disabled",
  );
  const kind = kinds.parse(a["kind"] ?? (parent ? "reply" : "notice")),
    subject = bounded((a["subject"] ?? kind).trim(), 160),
    body = bounded(
      (a["body"] ?? "").trim(),
      kind === "task.result" ? 8192 : 4096,
    );
  check(!/[\n\r\u2028\u2029]/.test(subject), "invalid subject");
  if (to === "board") to = "board:" + project;
  const board = to === "board:" + project,
    bulk = to === "project:" + project;
  const rank = priority.parse(
    a["priority"] ??
      (["blocker", "decision.needed", "task.cancel"].includes(kind)
        ? "urgent"
        : bulk && kind === "notice"
          ? "low"
          : "normal"),
  );
  let targets: Peer[] = [];
  if (board || bulk) {
    // Scoped board wake (follow-up 4.7): only authorized, uniquely
    // resolved mentions wake a peer; ambiguous aliases wake nobody.
    const woken = new Set<string>();
    if (board)
      for (const n of mentions(body)) {
        const cands = s.peers.filter((p) =>
          n.includes(":") ? p.id === n : p.alias === n,
        );
        if (cands.length === 1 && cands[0]) woken.add(cands[0].id);
      }
    targets = s.peers.filter(
      (p) =>
        p.id !== from.id &&
        live(p, at) &&
        !p.nested &&
        permitted(p, from) &&
        (bulk || woken.has(p.id)),
    );
  } else if (!queue.test(to)) {
    const p = resolve(s, to);
    check(p.id !== from.id && !p.block.includes(from.id), "blocked");
    check(
      live(p, at) ||
        (a["allow-offline"] === "true" &&
          (!p.stopped || at - p.stopped < 86400000)),
      "offline",
    );
    targets = [p];
    to = p.id;
  }
  const artifact = a["artifact"] ?? "";
  check(
    !artifact || s.artifacts.some((x) => x.id === artifact),
    "unknown artifact",
  );
  let attested = false;
  if (a["proof"]) {
    const i = s.proofs.findIndex(
      (x) =>
        x.inc === from.inc &&
        x.expires > c.clock.mono &&
        x.op === c.cmd.op &&
        x.key === hash(a["proof"] ?? "") &&
        x.fingerprint === proofFingerprint(a),
    );
    check(i >= 0, "invalid proof");
    s.proofs.splice(i, 1);
    attested = true;
  }
  // Gate (design D4): mail.before_send runs inside the transaction
  // after the kernel allowlist/block/trust checks above; a denial
  // or faulty gate refuses fail-closed (rollback, no receipt).
  const verdict = runGates("mail.before_send", { to, kind });
  if (!verdict.allow) fail(verdict.reason);
  const ref = id();
  const m: Mail = {
    id: ref,
    thread: parent?.thread ?? ref,
    parent: parent?.id ?? null,
    kind,
    subject,
    body,
    from: from.id,
    at,
    to,
    priority: rank,
    artifact,
    attested,
    batch,
    recipients: targets.map((p) => p.id),
    delivered: [],
    muted: [],
    granted: [],
    ack: [],
    claim: "",
    until: 0,
    cancelled: false,
    recovery: false,
  };
  for (const p of targets) {
    c.pledge(p.id, ref);
    if (!permitted(p, from)) {
      m.muted.push(p.id);
      m.priority = "low";
      continue;
    }
    if (
      !p.deny.includes(from.id) &&
      (p.trust.includes(from.inc) || (s.trust && !from.nested && !p.nested))
    )
      m.granted.push(p.id);
    if (rank !== "low" && p.listen && !p.paused) c.hint(p.id, ref);
  }
  s.messages.push(m);
  c.mail?.push({ id: ref, to: m.to });
  return {
    id: ref,
    priority: m.priority,
    thread: m.thread,
    parent: m.parent,
    recipients: targets.length,
  };
}
export function ack(c: Context, m: Mail) {
  const p = required(c);
  check(
    m.recipients.includes(p.id) ||
      (m.claim === p.inc &&
        m.until > c.clock.mono &&
        !m.cancelled &&
        !m.recovery),
    "not recipient",
  );
  if (!m.ack.includes(p.id)) {
    m.ack.push(p.id);
    c.consume(p.id, m.id);
  }
  return { acked: m.id };
}
function envelope(m: Mail, p: Peer): Data {
  return {
    id: m.id,
    at: m.at,
    thread: m.thread,
    parent: m.parent,
    kind: m.kind,
    from: m.from,
    to: m.to,
    priority: m.priority,
    subject: m.subject,
    data: { untrustedText: m.body, artifact: m.artifact || null },
    provenance: m.muted.includes(p.id)
      ? "muted"
      : m.granted.includes(p.id)
        ? "granted"
        : m.attested
          ? "attested"
          : "unverified",
    cancelled: m.cancelled,
  };
}
export function read(c: Context): Data {
  const { cmd, s } = c,
    p = required(c),
    a = cmd.args,
    offset = num(a["offset"] ?? "0", 100000, 0),
    limit = num(a["limit"] ?? "20", 20);
  const selected = s.messages
    .filter((m) => {
      const board = m.to === "board:" + c.who.project,
        own = m.recipients.includes(p.id);
      switch (cmd.action) {
        case "board":
          return board;
        case "thread":
          return (
            m.thread === a["id"] &&
            (board || own || m.from === p.id || m.claim === p.inc)
          );
        default:
          return own && !m.ack.includes(p.id);
      }
    })
    .slice(offset, offset + limit);
  if (a["auto-ack"] === "true") for (const m of selected) ack(c, m);
  return { messages: selected.map((m) => envelope(m, p)) };
}
// Kernel wait snapshot (task 4.1, ticket 14): caller-visible mail that is
// unacked, not yet wait-delivered, and not low priority; marks the batch
// delivered (never acked) and counts as a heartbeat. The async long-poll
// loop lives in service.ts (serviceWait); persistence of these marks is
// handled via service()'s internal confirm channel (standalone loop exit;
// managed wire commit after response handoff; never a request arg).
export function waitMail(c: Context): Data {
  const p = required(c);
  // Listen-off gate (follow-up 4.1b): explicit wait reports listen_off
  // with no mail and marks nothing delivered (orig messaging.py:3047).
  // Listen-on shape below is unchanged.
  if (!p.listen) return { status: "listen_off", messages: [] };
  p.seen = c.at;
  const selected = c.s.messages.filter(
    (m) =>
      m.recipients.includes(p.id) &&
      !m.ack.includes(p.id) &&
      !m.delivered.includes(p.id) &&
      m.priority !== "low" &&
      !m.cancelled,
  );
  for (const m of selected) m.delivered.push(p.id);
  return { messages: selected.map((m) => envelope(m, p)) };
}
export function findMail(c: Context) {
  return (
    c.s.messages.find((m) => m.id === c.cmd.args["id"]) ?? fail("unknown mail")
  );
}
