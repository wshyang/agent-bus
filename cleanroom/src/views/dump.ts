import { z } from "zod";
import {
  check,
  command,
  fail,
  id,
  num,
  type Command,
  type Data,
  type Reply,
} from "../common.ts";
import { monoNow } from "../clock.ts";
import {
  DUMP_MAX_HEIGHT,
  DUMP_MAX_WIDTH,
  DUMP_MIN_HEIGHT,
  DUMP_MIN_WIDTH,
  renderFrame,
  snapshot,
  viewName,
  type Clock,
  type Snapshot,
  type ViewName,
} from "./render.ts";

// One-shot dump-frame (ticket 31 ponytail amendment, tasks 7.1/7.3):
// existing read commands only, issued once per invocation through the
// caller's normal front door (standalone service or managed RPC). No
// poll loop, timer, hash gate or view-token issuance, and `wait` is
// never issued. The frame stays a pure function of (snapshot, view,
// width, height, clock) in render.ts; this module only fixes which
// reads build the snapshot and how reply fields map onto it.
//
// Mapping notes (closest existing reads; snapshot fields with no
// source in the read set fall back as follows):
// - project: from a board message `to` ("board:<project>"); the locks
//   read set has no board read, so project is "" there.
// - peers[].stopped: the peers reply carries no stopped field, so 0
//   (stalls in the overview may therefore count stopped peers).
// - posts[].body/artifact: board envelope data.untrustedText/artifact.
// - artifacts[] (packs): context.list returns ids only -> {ref: id}
//   (no name/at/kind available).
// - tasks[].artifact/at: tasks.list rows carry neither -> omitted.
// - leader: leader.status holder is a peer id, resolved to its inc
//   via peers (holder itself when unknown); no holder -> null leader.
// - leader/lease expires: replies carry monotonic-ms deadlines, so
//   they are converted to wall time by remaining ms against the
//   monotonic clock captured with the same invocation's wall clock.
// - worktrees: no read in any set provides them -> omitted (optional).
// - paging: caller offset/limit forward to the single board read
//   (views without a board read validate but do not forward).
export const VIEW_READS: Record<ViewName, readonly string[]> = {
  board: ["board", "peers", "tasks.list"],
  artifacts: ["board", "peers", "tasks.list", "context.list"],
  locks: ["leader.status", "lease.list", "tasks.list", "peers"],
};

export type ReadFn = (cmd: Command) => Promise<Reply>;

const peersReply = z.object({
  peers: z.array(
    z.object({
      id: z.string(),
      alias: z.string(),
      inc: z.string(),
      seen: z.number(),
    }),
  ),
});
const boardReply = z.object({
  messages: z.array(
    z.object({
      id: z.string(),
      at: z.number(),
      from: z.string(),
      kind: z.string(),
      priority: z.string(),
      subject: z.string(),
      to: z.string().optional(),
      thread: z.string(),
      cancelled: z.boolean(),
      provenance: z.string(),
      data: z
        .object({
          untrustedText: z.string().optional(),
          artifact: z.string().nullable().optional(),
        })
        .optional(),
    }),
  ),
});
const tasksReply = z.object({
  tasks: z.array(
    z.object({ id: z.string(), title: z.string(), state: z.string() }),
  ),
});
const contextReply = z.object({ items: z.array(z.string()) });
const leaderReply = z.object({
  epoch: z.number(),
  holder: z.string().nullable(),
  expires: z.number(),
});
const leaseReply = z.object({
  leases: z.array(
    z.object({
      resource: z.string(),
      holder: z.string(),
      expires: z.number(),
    }),
  ),
});

const PRIORITIES = ["urgent", "normal", "low"];
const PROVENANCES = ["attested", "granted", "muted", "unverified"];
const TASK_STATES = [
  "pending",
  "working",
  "in_review",
  "waiting_on_peer",
  "blocked",
  "done",
  "failed",
  "cancelled",
];

/** Maps one invocation's read replies (keyed by action) to a Snapshot. */
export function buildSnapshot(
  view: ViewName,
  replies: Readonly<Record<string, Data>>,
  now: number,
  mono: number,
): Snapshot {
  const peers = peersReply.parse(replies["peers"]).peers;
  // Only views whose read set includes board consume a board reply.
  const messages =
    view === "locks"
      ? []
      : boardReply.parse(replies["board"]).messages;
  const tasks = tasksReply.parse(replies["tasks.list"]).tasks;
  const wall = (expires: number): number => now + (expires - mono);
  const leader =
    view === "locks"
      ? leaderReply.parse(replies["leader.status"])
      : null;
  const firstTo = messages.find((m) => m.to?.startsWith("board:"))?.to;
  return snapshot.parse({
    project: firstTo === undefined ? "" : firstTo.slice("board:".length),
    peers: peers.map((p) => ({ ...p, stopped: 0 })),
    posts: messages.map((m) => ({
      id: m.id,
      at: m.at,
      from: m.from,
      kind: m.kind,
      priority: PRIORITIES.includes(m.priority) ? m.priority : "normal",
      subject: m.subject,
      body: m.data?.untrustedText ?? "",
      artifact: m.data?.artifact ?? null,
      provenance: PROVENANCES.includes(m.provenance)
        ? m.provenance
        : "unverified",
      cancelled: m.cancelled,
      thread: m.thread,
    })),
    artifacts:
      view === "artifacts"
        ? contextReply
            .parse(replies["context.list"])
            .items.map((ref) => ({ ref }))
        : [],
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      state: TASK_STATES.includes(t.state) ? t.state : "pending",
    })),
    leader:
      leader === null || leader.holder === null
        ? null
        : {
            inc:
              peers.find((p) => p.id === leader.holder)?.inc ??
              leader.holder,
            epoch: leader.epoch,
            expires: wall(leader.expires),
          },
    leases:
      view === "locks"
        ? leaseReply
            .parse(replies["lease.list"])
            .leases.map((l) => ({ ...l, expires: wall(l.expires) }))
        : [],
  });
}

/**
 * Issues exactly the view's read set once via `call` and renders the
 * one-shot frame. View, dimensions and paging are validated before
 * any read; paging forwards to the single board read only.
 * `clock` is read once and `mono` once, so expiry conversion and the
 * rendered frame share one instant.
 */
export async function dumpFrame(
  call: ReadFn,
  view: string,
  width: number,
  height: number,
  clock: Clock,
  mono: () => number = monoNow,
  paging?: { offset?: string | undefined; limit?: string | undefined },
): Promise<string> {
  const parsed = viewName.safeParse(view);
  if (!parsed.success) fail("invalid view");
  check(
    Number.isInteger(width) &&
      width >= DUMP_MIN_WIDTH &&
      width <= DUMP_MAX_WIDTH,
    "invalid dimensions",
  );
  check(
    Number.isInteger(height) &&
      height >= DUMP_MIN_HEIGHT &&
      height <= DUMP_MAX_HEIGHT,
    "invalid dimensions",
  );
  // Caller paging mirrors the board handler's num() bounds and
  // fails before any read is issued, like view/dimensions above.
  if (paging?.offset !== undefined) num(paging.offset, 100000, 0);
  if (paging?.limit !== undefined) num(paging.limit, 20);
  const replies: Record<string, Data> = {};
  for (const action of VIEW_READS[parsed.data]) {
    const args =
      action === "board" && paging
        ? {
            ...(paging.offset !== undefined ? { offset: paging.offset } : {}),
            ...(paging.limit !== undefined ? { limit: paging.limit } : {}),
          }
        : {};
    const r = await call(command.parse({ action, op: id(), args }));
    if (r.code)
      fail(
        typeof r.data["error"] === "string" ? r.data["error"] : "read failed",
        r.code,
      );
    replies[action] = r.data;
  }
  const now = clock();
  const snap = buildSnapshot(parsed.data, replies, now, mono());
  return renderFrame(snap, { view: parsed.data }, width, height, () => now);
}
