import { z } from "zod";
import { check, bytes, id } from "./common.ts";
const event = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("excerpt"),
    text: z
      .string()
      .min(1)
      .refine(
        (v) =>
          bytes(v) <= 2048 &&
          Buffer.from(v).toString() === v &&
          !/<|>|[\\/]|\b(?:sk-|ghp_|bearer|password|token|secret|api.?key)|\w\s*=|\$\{?\w+|[\p{Cf}]|[\x00-\x08\x0b-\x1f]/iu.test(
            v,
          ),
      ),
  }),
  z.strictObject({
    kind: z.literal("stopped"),
    reason: z.enum(["stop", "length", "toolUse"]),
    streak: z.literal(0),
  }),
  z.strictObject({
    kind: z.literal("retry"),
    streak: z.int().positive().max(100000),
  }),
  z.strictObject({
    kind: z.literal("error"),
    category: z.enum(["rate", "network", "quota", "service", "reported"]),
  }),
  z.strictObject({ kind: z.literal("gap") }),
  z.strictObject({ kind: z.literal("unavailable") }),
]);
const TICKET_TTL_MS = 10_000;
type State = {
  profile: string;
  viewer: string;
  until: number;
  ticket: string;
  ticketAt: number;
  last: number;
  events: z.infer<typeof event>[];
};
type Drift = { profile: string; ring: boolean[] };
export class Hub {
  sources = new Map<string, State>();
  drifts = new Map<string, Drift>();
  starts: number[] = [];
  waiters = new Map<string, number>();
  grant(k: string, profile: string) {
    if (this.sources.get(k)?.profile === profile) return;
    check(this.sources.size < 20, "content source limit");
    if (this.drifts.get(k)?.profile !== profile)
      this.drifts.set(k, { profile, ring: [] });
    this.sources.set(k, {
      profile,
      viewer: "",
      until: 0,
      ticket: "",
      ticketAt: 0,
      last: -Infinity,
      events: [],
    });
  }
  release(k: string) {
    this.sources.delete(k);
    this.waiters.delete(k);
  }
  revoke(k: string) {
    this.release(k);
    this.drifts.delete(k);
  }
  // 4.4c drift window: per-grant ring of the last 500 stats samples
  // (true = published stats mismatched observed). Judge only at
  // >=50 samples; trip iff mismatches/window > 1% strictly. The ring
  // lives outside lease-scoped State so viewer lapse survives.
  drift(k: string, bad: boolean) {
    const s = this.sources.get(k);
    if (!s) return false;
    let d = this.drifts.get(k);
    if (!d || d.profile !== s.profile) {
      d = { profile: s.profile, ring: [] };
      this.drifts.set(k, d);
    }
    d.ring.push(bad);
    if (d.ring.length > 500) d.ring.shift();
    const bads = d.ring.reduce((n, b) => n + (b ? 1 : 0), 0);
    if (d.ring.length >= 50 && bads / d.ring.length > 0.01) {
      this.drifts.delete(k); // hold-trip clears the ring
      return true;
    }
    return false;
  }
  // Pure check: callers preparing a write must not expire/revoke live
  // sources before the transaction commits. Expired leases still refuse.
  checkTicket(k: string, ticket: string, now: number) {
    const s = this.sources.get(k);
    check(
      s &&
        Number.isFinite(s.ticketAt) &&
        !(s.viewer && s.until <= now) &&
        ticket &&
        ticket === s.ticket &&
        now - s.ticketAt < TICKET_TTL_MS,
      "stale content ticket",
    );
  }
  driftWouldTrip(k: string, bad: boolean) {
    return this.driftBatchWouldTrip(k, [bad]);
  }
  driftBatch(k: string, flags: readonly boolean[]) {
    const s = this.sources.get(k);
    if (!s || flags.length === 0) return false;
    let d = this.drifts.get(k);
    if (!d || d.profile !== s.profile) {
      d = { profile: s.profile, ring: [] };
      this.drifts.set(k, d);
    }
    for (const bad of flags) {
      d.ring.push(bad);
      if (d.ring.length > 500) d.ring.shift();
    }
    const bads = d.ring.reduce((n, b) => n + (b ? 1 : 0), 0);
    if (d.ring.length >= 50 && bads / d.ring.length > 0.01) {
      this.drifts.delete(k);
      return true;
    }
    return false;
  }
  driftBatchWouldTrip(k: string, flags: readonly boolean[]) {
    const s = this.sources.get(k);
    if (!s || flags.length === 0) return false;
    const cur = this.drifts.get(k),
      ring = cur && cur.profile === s.profile ? cur.ring : [],
      next = [...ring, ...flags];
    if (next.length > 500) next.splice(0, next.length - 500);
    const bads = next.reduce((n, b) => n + (b ? 1 : 0), 0);
    return next.length >= 50 && bads / next.length > 0.01;
  }
  expire(now: number) {
    for (const [k, v] of this.sources)
      if (v.viewer && v.until <= now) this.release(k);
  }
  request(k: string, viewer: string, now: number) {
    this.expire(now);
    const s = this.sources.get(k);
    if (!s) return null;
    if (s.viewer && s.viewer !== viewer) {
      s.events = [{ kind: "gap" }];
      s.ticket = "";
    }
    s.viewer = viewer;
    s.until = now + 3500;
    return {
      profile: s.profile,
      events: s.events.splice(0),
      limits: "2048 bytes per excerpt · synthetic only",
    };
  }
  reserve(k: string, now: number) {
    this.expire(now);
    const s = this.sources.get(k);
    this.starts = this.starts.filter((t) => now - t < 1000);
    if (!s || !s.viewer || now - s.last < 1000) return null;
    // An eager caller cannot continually take the next rolling window.
    for (const [key, asked] of this.waiters)
      if (now - asked > 1500) this.waiters.delete(key);
    this.waiters.set(k, now);
    if (this.starts.length >= 4 || this.waiters.keys().next().value !== k)
      return null;
    this.waiters.delete(k);
    if (s.ticket) s.events = [{ kind: "gap" }];
    s.ticket = id();
    s.ticketAt = now;
    s.last = now;
    this.starts.push(now);
    return s.ticket;
  }
  parseEvents(raw: unknown) {
    return event.array().max(128).parse(raw);
  }
  driftCopy(k: string) {
    if (!this.sources.has(k)) return null;
    return this.drifts.get(k)?.ring.slice() ?? [];
  }
  restoreDrift(k: string, copy: boolean[] | null) {
    const s = this.sources.get(k);
    if (s && copy) this.drifts.set(k, { profile: s.profile, ring: copy });
  }
  put(k: string, ticket: string, now: number, raw: unknown) {
    this.checkTicket(k, ticket, now);
    const s = this.sources.get(k);
    check(s, "stale content ticket");
    const events = this.parseEvents(raw);
    s.ticket = "";
    const size = (x: unknown) => bytes(JSON.stringify(x));
    if (
      size([...s.events, ...events]) > 49152 ||
      s.events.length + events.length > 128
    ) {
      s.events = [{ kind: "gap" }];
      return;
    }
    s.events.push(...events);
  }
}
export const hub = new Hub();
export function endView(viewer: string) {
  for (const [key, s] of hub.sources) if (s.viewer === viewer) hub.release(key);
}
