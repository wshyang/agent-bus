// Events and gates (design D4, task 5.7). Notify handlers run
// after the originating transaction commits, in load order then
// registration order, with frozen payloads; a throw is logged
// with the extension name and swallowed so the commit stands.
// Gates are builtin-only (the loader refuses external gate
// registration) and fail closed: a denial, a throw, a thenable
// or a malformed verdict refuses the operation inside the
// transaction (rollback, no receipt). Registries live here;
// kernel call sites are service.ts (command.before, post-commit
// delivery), domain.ts (mail.before_send) and executor.ts
// (daemon lifecycle, managed only).
import { z } from "zod";
import { check } from "../common.ts";
import type {
  GateEvent,
  GateVerdict,
  Log,
  NotifyEvent,
  NotifyPayload,
} from "./api.ts";

export const NOTIFY_EVENTS: readonly NotifyEvent[] = [
  "command.committed",
  "mail.committed",
  "peer.registered",
  "peer.stopped",
  "leader.changed",
  "daemon.start",
  "daemon.stop",
];

export interface CommittedEvent {
  event: NotifyEvent;
  payload: Readonly<Record<string, unknown>>;
}

type NotifyHandler = (
  p: Readonly<Record<string, unknown>>,
  log: Log,
) => unknown;
type GateHandler = (p: Readonly<Record<string, string>>) => unknown;

const notifyRegs: { owner: string; event: NotifyEvent; h: NotifyHandler }[] =
  [];
const gateRegs: { owner: string; event: GateEvent; h: GateHandler }[] = [];
const NOOP_LOG: Log = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export function registerNotifyRaw(
  owner: string,
  event: NotifyEvent,
  h: NotifyHandler,
): void {
  check(
    NOTIFY_EVENTS.includes(event),
    "unknown notify event: " + event,
  );
  notifyRegs.push({ owner, event, h });
}

export function registerNotify<E extends NotifyEvent>(
  owner: string,
  event: E,
  h: (p: Readonly<NotifyPayload[E]>, log: Log) => void,
): void {
  registerNotifyRaw(owner, event, (p, log) =>
    Reflect.apply(h, undefined, [p, log]),
  );
}

export function registerGate(
  owner: string,
  event: GateEvent,
  h: (p: Readonly<Record<string, string>>) => unknown,
): void {
  gateRegs.push({ owner, event, h });
}

export function clearEventsForTest(): void {
  notifyRegs.length = 0;
  gateRegs.length = 0;
}

const verdictSchema = z.union([
  z.strictObject({ allow: z.literal(true) }),
  z.strictObject({
    allow: z.literal(false),
    reason: z.string().min(1).max(512),
  }),
]);

function deny(owner: string): GateVerdict {
  return { allow: false, reason: "gate refused: " + owner };
}

// Thenable containment (tasks 5.7/F1 + sol MEDIUM): ONE shared
// classification for gates, notify delivery and the loader.
// Only a genuine Promise is ever observed (rejection logged and
// swallowed, same {notify,event,error} shape as notify faults).
// Any other thenable shape is REFUSED by callers WITHOUT invoking
// its arbitrary `then` method — synthetic thenables (including
// nested/multi-level ones returning further thenables or
// promises) are unsupported by design, so no unbounded
// unwrapping loop and no discarded-return orphan can exist.
export type ThenClass = "promise" | "thenable" | "none";

export function classifyThen(ret: unknown): ThenClass {
  if (ret instanceof Promise) return "promise";
  if (
    ret === null ||
    (typeof ret !== "object" && typeof ret !== "function")
  )
    return "none";
  try {
    return Reflect.get(ret, "then") !== undefined ? "thenable" : "none";
  } catch {
    // Throwing trap on inspection: treat as hostile thenable.
    return "thenable";
  }
}

export function observePromise(
  ret: unknown,
  owner: string,
  event: string,
  // Loader path passes a silent swallow: its stderr IS the
  // single-JSON-error protocol surface, so the refusal reply
  // (not a log line) is the observable fault there. Gates/
  // notify run in-daemon, where logFault's line is correct.
  onFault: (e: unknown) => void = (e) => logFault(owner, event, e),
): void {
  if (!(ret instanceof Promise)) return;
  try {
    const thenFn: unknown = Reflect.get(Promise.prototype, "then");
    if (typeof thenFn === "function")
      Reflect.apply(thenFn, ret, [undefined, onFault]);
  } catch {
    // Observation itself must never fault the caller.
  }
}

export function runGates(
  event: GateEvent,
  payload: Readonly<Record<string, string>>,
): GateVerdict {
  for (const g of gateRegs) {
    if (g.event !== event) continue;
    let v: unknown;
    try {
      v = g.h(payload);
    } catch {
      return deny(g.owner);
    }
    // Thenable gate: deny (fail-closed, like every other gate
    // failure). A genuine Promise's rejection is observed+logged;
    // a synthetic thenable is refused without invoking its then.
    const cls = classifyThen(v);
    if (cls !== "none") {
      if (cls === "promise") observePromise(v, g.owner, event);
      return deny(g.owner);
    }
    let parsed: ReturnType<typeof verdictSchema.safeParse>;
    try {
      parsed = verdictSchema.safeParse(v);
    } catch {
      // Hostile verdict object (throwing traps): refuse.
      return deny(g.owner);
    }
    if (!parsed.success) return deny(g.owner);
    if (!parsed.data.allow) return parsed.data;
  }
  return { allow: true };
}

function deepFreeze(v: unknown, seen: Set<object>): void {
  if (v === null || typeof v !== "object" || seen.has(v)) return;
  seen.add(v);
  for (const x of Object.values(v)) deepFreeze(x, seen);
  Object.freeze(v);
}

function logFault(owner: string, event: string, e: unknown): void {
  try {
    process.stderr.write(
      JSON.stringify({
        notify: owner,
        event,
        error: e instanceof Error ? e.message : "handler fault",
      }) + "\n",
    );
  } catch {
    // stderr unavailable: the commit stands regardless.
  }
}

export function deliverCommitted(events: readonly CommittedEvent[]): void {
  for (const { event, payload } of events) {
    let frozen: Record<string, unknown>;
    try {
      frozen = { ...payload };
    } catch (e) {
      // Uncopyable payload (throwing getter): skip this event's
      // delivery; the commit stands, later events still deliver.
      logFault("deliverCommitted", event, e);
      continue;
    }
    try {
      deepFreeze(frozen, new Set());
    } catch {
      // Unfreezable payload: deliver the copy as-is.
    }
    for (const r of notifyRegs) {
      if (r.event !== event) continue;
      try {
        const ret: unknown = r.h(frozen, NOOP_LOG);
        // Shared containment: genuine Promise rejections are
        // logged+swallowed; synthetic thenables are not invoked.
        if (classifyThen(ret) === "promise")
          observePromise(ret, r.owner, event);
      } catch (e) {
        logFault(r.owner, event, e);
      }
    }
  }
}
