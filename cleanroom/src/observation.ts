import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { hub } from "./hub.ts";
import { z } from "zod";
import {
  bytes,
  check,
  id,
  num,
  hash,
  name,
  uidOk,
  type Data,
} from "./common.ts";
import { resolve, human, required, live, type Context } from "./domain.ts";
import {
  checkHarnessVersion,
  deleteGrantBinding,
  harnessEnabled,
  isHarnessHost,
  promoteHarness,
  readGrantBinding,
  readHarnessState,
  revertHarness,
  writeGrantBinding,
} from "./harness.ts";
const seen = new Map<string, { seq: number; at: number }>();
const deferredEffects = new WeakMap<Context, () => void>();
export function commitObservation(c: Context) {
  const effect = deferredEffects.get(c);
  deferredEffects.delete(c);
  effect?.();
}
export function discardObservation(c: Context) {
  deferredEffects.delete(c);
}
function observeAttachFile(sourcePath: string): {
  stamp: string;
  cursor: number;
  observedBy: "daemon";
} {
  let real = "";
  try {
    real = realpathSync(sourcePath);
  } catch {
    check(false, "source path unavailable");
  }
  check(real === sourcePath, "source path must be canonical (no symlinks)");
  let fd = -1;
  try {
    fd = openSync(
      sourcePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = fstatSync(fd);
    check(
      st.isFile() &&
        st.nlink === 1 &&
        uidOk(st.uid) &&
        (process.platform === "win32" || (st.mode & 0o022) === 0),
      "source handle must be an owner-controlled regular file (no group/other write)",
    );
    return {
      stamp: [st.dev, st.ino, st.birthtimeMs].join(":"),
      cursor: st.size,
      observedBy: "daemon",
    };
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}
function realGrantActive(s: Context["s"], p: { id: string; source: string; grant: string }): boolean {
  if (!p.source || !p.grant) return false;
  if (p.source.startsWith("synthetic.")) return true;
  const host = p.id.split(":")[0] ?? "";
  if (!isHarnessHost(host)) return false;
  if (!harnessEnabled(host)) return false;
  if (readGrantBinding(s, p.grant) === null) return false;
  return readHarnessState(s)[host].rollout === "canary";
}
export function observe(
  c: Context,
  root: string,
  events: Data[],
  defer = false,
): Data {
  const { s, cmd, who, at } = c,
    a = cmd.args;
  const now = c.clock.mono;
  // HIGH2: writes prepare/validate without touching the hub; the single
  // observation effect runs only after the writer transaction commits.
  const deferred = defer && c.access?.canWrite === true;
  const queue = (effect: () => void) =>
    deferred ? deferredEffects.set(c, effect) : effect();
  if (!deferred) hub.expire(now);
  if (cmd.action === "content") {
    human(c);
    const p = resolve(s, a["session"] ?? "");
    check(!p.nested && p.adapter && live(p, at));
    if (z.enum(["on", "off"]).parse(a["state"]) === "off") {
      const old = p.grant;
      if (old) deleteGrantBinding(s, old);
      p.source = "";
      p.grant = "";
      queue(() => {
        if (deferred) hub.expire(now);
        if (old) hub.revoke(old);
      });
      return { enabled: false };
    }
    // Real-source format: `<profile>[@<version>]#<exact-canonical-path>`
    // The daemon opens the file with O_NOFOLLOW at attach time and observes
    // both the `dev:ino:birthtimeMs` handle stamp and the real attach-time EOF
    // (`st.size`) directly — callers cannot supply historical offsets.
    const rawSource = z.string().min(1).max(1024).parse(a["source"]);
    const hashIdx = rawSource.indexOf("#");
    const beforeHash = hashIdx >= 0 ? rawSource.slice(0, hashIdx) : rawSource;
    const sourcePath = hashIdx >= 0 ? rawSource.slice(hashIdx + 1) : undefined;
    const atIdx = beforeHash.indexOf("@");
    const srcPart = atIdx >= 0 ? beforeHash.slice(0, atIdx) : beforeHash;
    const promoteVersion = atIdx >= 0 ? beforeHash.slice(atIdx + 1) : undefined;
    const src = z
      .enum([
        "synthetic.pi-v3",
        "synthetic.claude-display",
        "synthetic.opencode-local",
        "synthetic.agy-headless",
        "pi-v3",
        "claude-display",
        "opencode-local",
        "agy-headless",
      ])
      .parse(srcPart);
    const hostPrefix = p.id.split(":")[0] ?? "";
    const synthetic = src.startsWith("synthetic.");
    check(
      !(synthetic && (promoteVersion !== undefined || sourcePath !== undefined)),
      "source mismatch",
    );
    const bare = synthetic ? src.slice("synthetic.".length) : src;
    check(bare.startsWith(hostPrefix + "-"), "source mismatch");
    let promoted: string | undefined;
    let observedAttach:
      | { stamp: string; cursor: number; observedBy: "daemon" }
      | undefined;
    if (isHarnessHost(hostPrefix) && !synthetic) {
      check(harnessEnabled(hostPrefix), "harness extension disabled");
      if (promoteVersion !== undefined) {
        promoteHarness(s, hostPrefix, promoteVersion);
        promoted = promoteVersion;
      } else {
        const hs = readHarnessState(s)[hostPrefix];
        check(hs.rollout === "canary", `harness at hold: ${hostPrefix}`);
      }
      check(
        Boolean(sourcePath && sourcePath.startsWith("/")),
        "real-source content requires canonical attach path #<path>",
      );
      observedAttach = observeAttachFile(sourcePath ?? "");
    }
    const old = p.grant;
    if (old) deleteGrantBinding(s, old);
    p.source = src;
    p.grant = id();
    p.hold = false; // 4.4c rebind is the only hold revert
    if (!synthetic && observedAttach !== undefined)
      writeGrantBinding(s, p.grant, observedAttach);
    queue(() => {
      if (deferred) hub.expire(now);
      if (old) hub.revoke(old);
    });
    return promoted !== undefined
      ? {
          source: src,
          synthetic,
          rollout: "canary",
          version: promoted,
          eof: observedAttach?.cursor ?? 0,
        }
      : { source: src, synthetic };
  }
  if (cmd.action === "demand" || cmd.action === "publish") {
    const p = required(c);
    check(who.kind === "adapter" && p.adapter === who.generation);
    if (cmd.action === "demand") {
      if (!realGrantActive(s, p)) {
        if (p.grant) hub.revoke(p.grant);
        return { ticket: null, profile: null, grant: null, stamp: null, cursor: null };
      }
      const binding = readGrantBinding(s, p.grant);
      return {
        ticket: hub.reserve(p.grant, now),
        profile: p.source || null,
        grant: p.grant || null,
        stamp: binding?.stamp ?? null,
        cursor: binding?.cursor ?? null,
      };
    }
    const q = z
      .strictObject({
        ticket: name,
        grant: name.optional(),
        stamp: z.string().min(1).max(128).optional(),
        cursor: z.int().nonnegative().optional(),
        nextCursor: z.int().nonnegative().optional(),
        events: z.unknown(),
        version: z.string().min(1).max(64).optional(),
        stats: z
          .strictObject({
            events: z.int().nonnegative().optional(),
            bytes: z.int().nonnegative().optional(),
            records: z.int().nonnegative().max(1000).optional(),
            unknown: z.int().nonnegative().max(1000).optional(),
            flags: z.boolean().array().max(1000).optional(),
            crash: z.boolean().optional(),
            privacyFail: z.boolean().optional(),
          })
          .optional(),
      })
      .parse(JSON.parse(a["body"] ?? ""));
    // 4.4c held peers refuse fail-closed pre-put (no throw: the
    // refusal must persist with the snapshot in the write txn).
    if (p.hold) return { accepted: false, hold: true, error: "drift hold" };
    // 6.2 fence existing real grants if builtin disabled or host at hold.
    check(realGrantActive(s, p), "harness extension disabled or at hold");
    // tier2#2: validate BEFORE drift accounting — a current unused
    // ticket — so expired/duplicate tickets never advance the hold ring.
    hub.checkTicket(p.grant, q.ticket, now);
    const hostPrefix = p.id.split(":")[0] ?? "";
    const isReal = !p.source.startsWith("synthetic.") && isHarnessHost(hostPrefix);
    // 6.2 real-source runtime checks: require observed version + stats on
    // every real publish; check crash/privacyFail BEFORE parseEvents so
    // content-free failure reports reliably retire the grant with audit.
    if (isReal && isHarnessHost(hostPrefix)) {
      // Fence source generation: forbid joining generations across rebinds.
      check(
        q.grant !== undefined && q.grant === p.grant,
        "stale source generation",
      );
      if (q.stats?.crash === true || q.stats?.privacyFail === true) {
        const reason =
          q.stats.crash === true ? "decoder_crash" : "privacy_failure";
        const grant = p.grant;
        const revOut = revertHarness(s, hostPrefix, reason, at);
        queue(() => {
          hub.expire(now);
          if (grant) hub.revoke(grant);
          for (const g of revOut.revokedGrants) hub.revoke(g);
        });
        return {
          accepted: false,
          hold: true,
          error: reason === "decoder_crash" ? "decoder crash" : "privacy failure",
        };
      }
      // Reject missing version or non-qualifying stats fail-closed WITHOUT
      // mutating state or hub (metadata-less publishes classify as read).
      check(
        q.version !== undefined &&
          q.stats !== undefined &&
          q.stats.records !== undefined &&
          q.stats.flags !== undefined &&
          q.stats.flags.length === q.stats.records,
        "real-source publish requires version and qualifying stats",
      );
      const binding = readGrantBinding(s, p.grant);
      check(binding !== null, "missing source handle binding");
      check(
        q.stamp === binding?.stamp,
        "source handle does not match operator-approved grant",
      );
      check(
        q.cursor === binding?.cursor &&
          q.nextCursor !== undefined &&
          q.nextCursor >= (binding?.cursor ?? 0),
        "stale source cursor",
      );
      const verOut = checkHarnessVersion(s, hostPrefix, q.version, at);
      if (verOut.reverted) {
        const grant = p.grant;
        queue(() => {
          hub.expire(now);
          if (grant) hub.revoke(grant);
          for (const g of verOut.revokedGrants) hub.revoke(g);
        });
        return { accepted: false, hold: true, error: "unverified version" };
      }
      const parsedPreview = hub.parseEvents(q.events);
      if (parsedPreview.some((e) => e.kind === "excerpt"))
        check(
          q.nextCursor > (binding?.cursor ?? 0),
          "excerpt batch must advance source cursor",
        );
      if (binding && q.nextCursor !== undefined)
        writeGrantBinding(s, p.grant, {
          stamp: binding.stamp,
          cursor: q.nextCursor,
          observedBy: "daemon",
        });
    }
    const events = hub.parseEvents(q.events);
    if (q.stats) {
      const len = Array.isArray(q.events) ? q.events.length : -1,
        size = bytes(JSON.stringify(q.events) ?? ""),
        mismatch =
          (q.stats.events !== undefined && q.stats.events !== len) ||
          (q.stats.bytes !== undefined && q.stats.bytes !== size);
      const flags: boolean[] = [];
      if (isReal && q.stats.flags && q.stats.flags.length > 0) {
        flags.push(...q.stats.flags);
      } else if (
        isReal &&
        q.stats.records !== undefined &&
        q.stats.records > 0
      ) {
        const unk = Math.min(q.stats.unknown ?? 0, q.stats.records);
        for (let i = 0; i < q.stats.records; i++) flags.push(i < unk);
      } else {
        flags.push(mismatch);
      }
      if (deferred) {
        const grant = p.grant;
        if (hub.driftBatchWouldTrip(grant, flags)) {
          const revoked =
            isReal && isHarnessHost(hostPrefix)
              ? revertHarness(s, hostPrefix, "drift", at).revokedGrants
              : [];
          p.hold = true;
          p.source = "";
          p.grant = "";
          queue(() => {
            hub.expire(now);
            hub.revoke(grant);
            for (const g of revoked) hub.revoke(g);
          });
          return { accepted: false, hold: true, error: "drift hold" };
        }
        queue(() => {
          hub.expire(now);
          hub.driftBatch(grant, flags);
          hub.put(grant, q.ticket, now, events);
        });
        return { accepted: true };
      }
      const before = hub.driftCopy(p.grant);
      try {
        if (hub.driftBatch(p.grant, flags)) {
          const old = p.grant;
          const revoked =
            isReal && isHarnessHost(hostPrefix)
              ? revertHarness(s, hostPrefix, "drift", at).revokedGrants
              : [];
          p.hold = true;
          p.source = "";
          p.grant = "";
          hub.revoke(old);
          for (const g of revoked) hub.revoke(g);
          return { accepted: false, hold: true, error: "drift hold" };
        }
        hub.put(p.grant, q.ticket, now, events);
      } catch (e) {
        hub.restoreDrift(p.grant, before);
        throw e;
      }
      return { accepted: true };
    }
    if (deferred) {
      const grant = p.grant;
      queue(() => {
        hub.expire(now);
        hub.put(grant, q.ticket, now, events);
      });
      return { accepted: true };
    }
    hub.put(p.grant, q.ticket, now, events);
    return { accepted: true };
  }
  if (cmd.action === "observe") {
    human(c);
    const p = resolve(s, a["session"] ?? "");
    check(!p.nested);
    p.observation =
      z.enum(["on", "off"]).parse(a["state"]) === "on" ? id() : "";
    return { enabled: !!p.observation };
  }
  if (cmd.action === "signal") {
    const p = required(c);
    check(who.kind === "adapter" && p.observation);
    const seq = num(a["seq"], Number.MAX_SAFE_INTEGER),
      key = root + p.observation + who.generation;
    const old = seen.get(key);
    check(!old || seq > old.seq, "old activity");
    if (seen.size >= 2048) seen.clear();
    seen.set(key, { seq, at: old && at - old.at < 1000 ? old.at : at });
    p.adapter = who.generation;
    return { accepted: true };
  }
  check(who.kind === "view" && cmd.action === "projection");
  const peers = s.peers.filter((p) => !p.nested).slice(0, 100);
  const visible = new Set(peers.map((p) => p.id));
  // Sequence numbers are global. Expose only opaque event IDs inside the project.
  events = events
    .filter(
      (e) =>
        (e["actor"] === "operator" || visible.has(String(e["actor"]))) &&
        (!String(e["ref"]).includes(":") || visible.has(String(e["ref"]))),
    )
    .map(({ seq, ...event }) => ({
      ...event,
      event: hash(root + who.project + String(seq)),
    }));
  const pending = s.messages.filter((m) => visible.has(m.from) && !m.cancelled);
  const rows = peers.map((p) => {
    const alive = live(p, at),
      signal =
        p.observation && alive
          ? (seen.get(root + p.observation + p.adapter)?.at ?? 0)
          : 0;
    const items = pending.filter(
      (m) =>
        m.recipients.includes(p.id) && !m.ack.includes(p.id) && !m.cancelled,
    );
    return {
      inc: p.inc,
      alias: p.alias,
      id: p.id,
      alive,
      seen: p.seen,
      role: p.role,
      signal: at - signal < 60000 ? signal : 0,
      observation: !p.observation
        ? "unavailable"
        : signal && at - signal < 60000
          ? "fresh"
          : "gap",
      unread: items.length,
      blockers: items
        .filter((m) => ["decision.needed", "blocker"].includes(m.kind))
        .map((m) => m.id)
        .slice(-10),
    };
  });
  let inspector: Data | null = null,
    evidence: Data | null = null;
  if (a["peer"]) {
    const p = peers.find((x) => x.inc === a["peer"]);
    check(p);
    inspector = {
      id: p.id,
      listen: p.listen,
      filters: { blocked: p.block.length, allowed: p.allow?.length ?? null },
      pending: pending
        .filter((m) => m.recipients.includes(p.id) && !m.ack.includes(p.id))
        .slice(-20)
        .map((m) => ({
          id: m.id,
          kind: m.kind,
          mention: m.to.startsWith("board:"),
          artifact: m.artifact || null,
        })),
      events: events.filter((e) => e["actor"] === p.id).slice(0, 10),
    };
  }
  if (a["evidence"]) {
    const ref = name.parse(a["evidence"]),
      x = s.artifacts.find((x) => x.id === ref);
    check(
      x &&
        (x.author === "operator" || visible.has(x.author)) &&
        pending.some(
          (m) =>
            m.artifact === ref &&
            m.recipients.some(
              (target) => visible.has(target) && !m.ack.includes(target),
            ),
        ) &&
        hash(x.kind + "\n" + x.body) === ref,
      "evidence unavailable",
    );
    evidence = { id: x.id, text: x.body };
  }
  const tasks = s.tasks
    .filter((t) => t.run === s.run)
    .slice(0, 100)
    .map((t) => ({
      id: t.id,
      state: t.state,
      revision: t.revision,
      deps: t.deps,
      owner: t.worker,
      blocked: t.deps.some(
        (d) =>
          !s.tasks.some(
            (x) => x.id === d && x.run === s.run && x.state === "done",
          ),
      ),
      review: "human",
      cleanup: "unknown",
    }));
  const followed = peers.find(
    (p) => p.inc === a["follow"] && realGrantActive(s, p) && live(p, at),
  );
  for (const [k, x] of hub.sources)
    if (x.viewer === who.generation && k !== followed?.grant) hub.release(k);
  let content: Data | string = "unavailable";
  if (followed) {
    hub.grant(followed.grant, followed.source);
    content = hub.request(followed.grant, who.generation, now) ?? "gap";
  }
  return {
    project: who.project,
    package: who.package,
    generation: who.generation,
    asOf: at,
    peers: rows,
    inspector,
    evidence,
    events,
    tasks,
    version: hash(JSON.stringify(tasks)),
    trust: s.trust ? "granted" : "absent",
    content,
  };
}
