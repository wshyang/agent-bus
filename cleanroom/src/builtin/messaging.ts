import { check, fail, num, type Data } from "../common.ts";
import type { Peer } from "../domain.ts";
import type { CommandContext } from "../ext/api.ts";
import {
  artifactRows,
  mailRows,
  requiredPeer,
  stateScalars,
  type MailRow,
  type NarrowHandler,
} from "../ext/context.ts";
import { forkOf, parseManifest } from "./context.ts";

type Ctx = CommandContext;

// Fork attach (ticket 21 Q13/Q14): resolve --fork through
// builtin:context's forkOf, attach the pack id as the mail
// artifact reference. A checkpoint resolution or a pack outside
// the caller's project state fails the whole send. Explicit
// --artifact conflicting with --fork is refused; a handoff
// without either carries the run's bound pack (swarm request),
// which --fork (or an explicit artifact) replaces.
function forkAttach(
  ctx: Ctx,
  a: Readonly<Record<string, string>>,
  kind: string,
): string | undefined {
  const rows = artifactRows(ctx),
    explicit = a["artifact"];
  let forkPack: string | undefined;
  if (a["fork"] !== undefined) {
    const target = a["fork"];
    if (
      /^[0-9a-f]{64}$/.test(target) &&
      !rows.some((r) => r.id === target)
    )
      fail("fork pack invisible to receiver");
    const r = forkOf(ctx, rows, target);
    if (r["via"] === "checkpoint")
      fail("fork resolved to checkpoint, not a pack");
    const pack = r["pack"];
    check(typeof pack === "string" && pack, "fork pack unavailable");
    const row = rows.find((x) => x.id === pack);
    check(row, "fork pack invisible to receiver");
    if (row.kind === "context.pack") {
      const proj = parseManifest(row).project;
      check(
        !proj || proj === ctx.caller.project,
        "fork pack invisible to receiver",
      );
    }
    forkPack = pack;
  }
  if (
    explicit !== undefined &&
    forkPack !== undefined &&
    explicit !== forkPack
  )
    fail("conflicting artifact and fork");
  if (forkPack !== undefined) return forkPack;
  if (explicit !== undefined) return explicit;
  if (kind === "handoff") {
    const req = stateScalars(ctx).request;
    return req || undefined;
  }
  return undefined;
}
// Narrowed onto ext/context (task 5.8): the handler sees only the
// CommandContext (frozen snapshot + MailOps). Session gate, read
// selection, envelope and auto-ack mirror the legacy domain bodies.
function envelope(m: MailRow, p: Peer): Data {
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
export function messaging(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  const me = requiredPeer(ctx),
    mail = ctx.mail;
  check(mail, "mail ops unavailable");
  switch (k) {
    case "send":
    case "post": {
      const input: {
        to: string;
        body: string;
        subject?: string;
        kind?: string;
        priority?: string;
        artifact?: string;
        allowOffline?: boolean;
        proof?: string;
      } = {
        to: k === "post" ? "board:" + ctx.caller.project : (a["to"] ?? ""),
        body: a["body"] ?? "",
      };
      const subject = a["subject"],
        kind = a["kind"],
        priority = a["priority"],
        artifact = forkAttach(ctx, a, kind ?? "notice"),
        proof = a["proof"];
      if (subject !== undefined) input.subject = subject;
      if (kind !== undefined) input.kind = kind;
      if (priority !== undefined) input.priority = priority;
      if (artifact !== undefined) input.artifact = artifact;
      if (a["allow-offline"] !== undefined) input.allowOffline = true;
      if (proof !== undefined) input.proof = proof;
      return mail.send(input);
    }
    case "reply": {
      const input: {
        body: string;
        subject?: string;
        kind?: string;
        priority?: string;
        artifact?: string;
      } = { body: a["body"] ?? "" };
      const subject = a["subject"],
        kind = a["kind"],
        priority = a["priority"],
        artifact = forkAttach(ctx, a, kind ?? "reply");
      if (subject !== undefined) input.subject = subject;
      if (kind !== undefined) input.kind = kind;
      if (priority !== undefined) input.priority = priority;
      if (artifact !== undefined) input.artifact = artifact;
      return mail.reply(a["id"] ?? "", input);
    }
    case "ack": {
      const mid = a["id"] ?? "";
      mail.ack(mid);
      return { acked: mid };
    }
    case "inbox":
    case "board":
    case "thread": {
      const offset = num(a["offset"] ?? "0", 100000, 0),
        limit = num(a["limit"] ?? "20", 20);
      const selected = mailRows(ctx)
        .filter((m) => {
          const board = m.to === "board:" + ctx.caller.project,
            own = m.recipients.includes(me.id);
          switch (k) {
            case "board":
              return board;
            case "thread":
              return (
                m.thread === a["id"] &&
                (board || own || m.from === me.id || m.claim === me.inc)
              );
            default:
              return own && !m.ack.includes(me.id);
          }
        })
        .slice(offset, offset + limit);
      if (a["auto-ack"] === "true")
        for (const m of selected) mail.ack(m.id);
      return { messages: selected.map((m) => envelope(m, me)) };
    }
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
  send: messaging,
  post: messaging,
  reply: messaging,
  ack: messaging,
  inbox: messaging,
  board: messaging,
  thread: messaging,
};
