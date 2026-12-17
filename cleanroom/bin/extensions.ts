#!/usr/bin/env node
import { z } from "zod";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  readdirSync,
  writeFileSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  hash,
  PACKAGE_ACTION_CEILING,
  file,
  check,
  fail,
  modeOk,
  uidOk,
  digest,
  command,
  id,
  error,
  bytes,
  name,
  projectFrame,
  type Reply,
} from "../src/common.ts";
import { credentials } from "../src/storage.ts";
import { lines, openMonitorStream, rpc } from "../src/wire.ts";
import { monitorClientFrame, type DeliveryMode } from "../src/delivery.ts";
import { validate } from "../src/commands.ts";
import { registry } from "../src/registry.ts";
import { observeHostVersion } from "../src/bridge.ts";
import { isHarnessHost } from "../src/harness.ts";
import { identity } from "../adapters/sdk/reader.ts";
process.umask(0o077);
const schema = z.strictObject({
  name: name,
  version: z.literal("1.0.0"),
  wire: z.literal(1),
  node: z.string(),
  os: z.string(),
  argv: z.string().array(),
  kind: z.enum(["pack", "console", "adapter"]),
  grants: name.array(),
  files: z.record(z.string().regex(/^[a-z]+\.(ts|md|html|js)$/), digest),
  maxFrame: z.literal(65536),
});
// Staged dirs (digest-pinned, 0500/0400) additionally satisfy
// the loader's staged rules (task 5.9): owner-only dir and files.
// Source dirs are inspected without mode requirements.
function inspect(dir: string, staged = false) {
  const dst = lstatSync(dir);
  check(
    realpathSync(dir) === dir &&
      dst.isDirectory() &&
      uidOk(dst.uid) &&
      (!staged || modeOk(dst.mode)),
  );
  const read = (n: string) => {
    const f = dir + "/" + n;
    file(f, 128000);
    return readFileSync(f);
  };
  if (staged) check(modeOk(lstatSync(dir + "/manifest.json").mode));
  const raw = read("manifest.json"),
    m = schema.parse(JSON.parse(raw.toString()));
  check(m.node === process.version && m.os === process.platform);
  const pack = m.kind === "pack",
    web = m.kind === "console";
  check(
    pack
      ? m.grants.join() === "inbox,card"
      : m.grants.length > 0 &&
          m.grants.every((g) =>
            registry.allowed(web ? "view" : "adapter").has(g),
          ),
    "grant outside catalogue",
  );
  // Messaging-only packages (cmd) carry a narrower ceiling than the shared
  // adapter catalogue: reject excess or missing grants at inspect, stage and
  // run, independently of the child hook parser and the per-action checks.
  const ceiling = PACKAGE_ACTION_CEILING[m.name];
  check(
    !ceiling ||
      (m.grants.length === ceiling.length &&
        m.grants.every((g) => ceiling.includes(g))),
    "package exceeds action ceiling",
  );
  check(
    JSON.stringify(m.argv) === JSON.stringify(pack ? [] : ["main.ts"]),
  );
  const files = new Map([["manifest.json", raw]]);
  for (const [n, d] of Object.entries(m.files)) {
    if (staged) check(modeOk(lstatSync(dir + "/" + n).mode));
    const b = read(n);
    check(hash(b) === d && (!pack || (n.endsWith(".md") && b.length <= 2048)));
    files.set(n, b);
  }
  check(
    files.size <= 16 &&
      files.size === readdirSync(dir).length &&
      (pack || files.has("main.ts")),
  );
  return { m, files, sha: hash(raw) };
}
const write = (x: unknown) => process.stdout.write(JSON.stringify(x) + "\n");
async function main() {
  const [action, path = "", third = "", fourth = "", f = "", preset, role] =
    process.argv.slice(2);
  const { m, sha, files } = inspect(
    path,
    action !== "inspect" && action !== "stage",
  );
  if (action === "inspect")
    return write({
      digest: sha,
      manifest: m,
      warning:
        "Trusted local code only. Same-user OS access. No hostile-code isolation.",
    });
  if (action === "stage") {
    check(sha === fourth, "digest mismatch");
    const dest = resolve(third);
    if (!existsSync(dest)) mkdirSync(dest, { mode: 0o700 });
    const st = lstatSync(dest);
    check(realpathSync(dest) === dest && uidOk(st.uid) && modeOk(st.mode));
    const d = dest + "/" + sha,
      tmp = dest + "/" + id();
    check(!existsSync(d));
    mkdirSync(tmp, { mode: 0o700 });
    for (const [n, b] of files)
      writeFileSync(tmp + "/" + n, b, { mode: 0o400, flag: "wx" });
    check(inspect(tmp, true).sha === sha);
    chmodSync(tmp, 0o500);
    renameSync(tmp, d);
    return write({ path: d });
  }
  const metadata = action === "metadata",
    sample = action === "sample",
    bridge = action === "bridge",
    monitor = action === "monitor";
  check(
    (action === "run" ||
      ((metadata || sample || bridge || monitor) && m.kind === "adapter")) &&
      sha === third &&
      path.endsWith("/" + sha) &&
      !(lstatSync(path).mode & 0o222),
    "stage and approve package",
  );
  const c = credentials(
    fourth,
    f,
    realpathSync(fileURLToPath(new URL("./bus.ts", import.meta.url))),
  );
  if (m.kind === "pack") {
    check(c.kind === "session");
    if (preset === "card") {
      const n = name.parse(role) + ".md",
        b = files.get(n);
      check(b);
      return write({
        sha: hash(b),
        policy: new TextDecoder("utf8", { fatal: true }).decode(b),
      });
    }
    check(preset === "inbox");
    const q = { action: "inbox", args: {}, op: id() };
    if (c.mode === "managed") return write(await rpc(c, q));
    const { open } = await import("../src/storage.ts"),
      { service } = await import("../src/service.ts");
    const s = open(c.path, c.root, false);
    try {
      return write(service(s, { root: c.root, token: c.token, cmd: q }));
    } finally {
      s.close();
    }
  }
  const web = m.kind === "console";
  check(
    c.mode === "managed" && c.kind === (web ? "view" : "adapter"),
    "managed grant required",
  );
  const proof = await rpc(c, {
    action: web ? "projection" : "whoami",
    op: id(),
    args: {},
  });
  check(!proof.code && proof.data["package"] === sha, "grant mismatch");
  const session = web ? "" : z.string().parse(proof.data["id"]);
  check(web || session.startsWith(m.name + ":"), "wrong host");
  if (metadata)
    check(preset && proof.data["observation"], "observation grant required");
  const grants = m.grants.filter((g) => registry.allowed(c.kind).has(g));
  check(grants.length === m.grants.length, "grant outside catalogue");
  if (monitor) {
    const requestedMode: DeliveryMode =
      preset === "digest" ? "digest" : "wake";
    check(
      !(m.name === "cmd" && requestedMode === "digest"),
      "digest mode requires approved host injection policy",
    );
    const opened = await openMonitorStream(c, requestedMode, (frame) => {
      write(frame);
    });
    if (!opened.ok) {
      process.stderr.write(JSON.stringify(opened.reply.data) + "\n");
      process.exitCode = opened.reply.code || 1;
      return;
    }
    const { handle } = opened;
    const shutdown = () => {
      handle.close();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    const readStdin = (async () => {
      try {
        for await (const line of lines(process.stdin)) {
          const parsed = monitorClientFrame.safeParse(JSON.parse(line));
          if (!parsed.success) {
            handle.close();
            break;
          }
          handle.send(parsed.data);
          if (parsed.data.type === "close") break;
        }
      } catch {
        handle.close();
      }
    })();
    await handle.done;
    process.stdin.destroy();
    await readStdin.catch(() => undefined);
    return;
  }
  const h = {
    metadata,
    sample,
    bridge,
    v: 1,
    nonce: id(),
    generation: name.parse(proof.data["generation"]),
    digest: sha,
    session,
  };
  const child = spawn(process.execPath, ["main.ts"], {
    cwd: path,
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  const close = () => {
    child.kill("SIGKILL");
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  process.once("exit", close);
  child.stdin.on("error", close);
  const deadline = setTimeout(close, 4000);
  const send = (v: unknown) => {
    check(
      child.stdin.write(JSON.stringify(v) + "\n") ||
        child.stdin.writableLength < 220000,
    );
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  let lastDemandAt = 0;
  const demandTicket = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = lastDemandAt + 1050 - Date.now();
      if (lastDemandAt && wait > 0) await sleep(wait);
      const demand = await rpc(c, { action: "demand", op: id(), args: {} });
      lastDemandAt = Date.now();
      check(
        !demand.code,
        "demand RPC failed: " +
          String(demand.data["error"] ?? demand.code),
      );
      if (demand.data["ticket"] !== null)
        return {
          ticket: name.parse(demand.data["ticket"]),
          profile: demand.data["profile"],
          grant:
            typeof demand.data["grant"] === "string"
              ? demand.data["grant"]
              : "",
          stamp:
            typeof demand.data["stamp"] === "string"
              ? demand.data["stamp"]
              : "",
          cursor:
            typeof demand.data["cursor"] === "number"
              ? demand.data["cursor"]
              : 0,
        };
      const prof = String(demand.data["profile"] ?? "");
      const okProf = bridge
        ? prof.startsWith(m.name + "-")
        : prof.startsWith("synthetic." + m.name + "-");
      if (!okProf)
        return {
          ticket: null,
          profile: demand.data["profile"],
          grant: "",
          stamp: "",
          cursor: 0,
        };
    }
    return { ticket: null, profile: null, grant: "", stamp: "", cursor: 0 };
  };
  try {
    send(h);
    const frames = lines(child.stdout);
    check(
      (await frames.next()).value === JSON.stringify(h),
      "private handshake failed",
    );
    let realSampleTicket = "";
    let realSampleGrant = "";
    let realSampleVersion = "";
    let realSamplePublished = false;
    if (web) {
      const frame = z
        .strictObject({
          url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/#\w{64}$/),
        })
        .parse(JSON.parse((await frames.next()).value ?? ""));
      write(frame);
      clearTimeout(deadline);
    } else if (metadata) {
      send({ path: preset });
      for await (const line of frames) {
        deadline.refresh();
        const event = z
          .strictObject({
            observation: z.enum(["baseline", "quiet", "active", "gap"]),
          })
          .parse(JSON.parse(line));
        const state = await rpc(c, { action: "whoami", op: id(), args: {} });
        check(
          !state.code &&
            state.data["observation"] === proof.data["observation"],
          "observation revoked",
        );
        if (event.observation === "active") {
          const r = await rpc(c, {
            action: "signal",
            op: id(),
            args: { seq: String(Date.now()) },
          });
          check(!r.code, "activity unavailable");
        }
        if (event.observation !== "quiet") write(event);
        if (event.observation === "gap") return;
        send({ next: true });
        deadline.refresh();
      }
      return fail("metadata source unavailable");
    } else if (bridge) {
      check(isHarnessHost(m.name), "unsupported host: " + m.name);
      check(
        Boolean(preset && preset.trim().length > 0),
        "native source path required",
      );
      const sourcePath = preset ?? "";
      const observedStamp = identity(sourcePath);
      const version = observeHostVersion(m.name);
      const first = await demandTicket();
      const prof = String(first.profile ?? "");
      check(
        prof.startsWith(m.name + "-") && Boolean(first.grant),
        "active canary grant required",
      );
      // Enforce operator-approved source handle pinned to the daemon grant.
      check(
        Boolean(first.stamp) && observedStamp === first.stamp,
        "source handle does not match operator-approved grant",
      );
      const ticket = first.ticket;
      check(ticket, "demand returned no ticket");
      realSampleTicket = ticket;
      realSampleGrant = first.grant;
      realSampleVersion = version;
      send({
        path: sourcePath,
        stamp: first.stamp,
        ticket,
        grant: first.grant,
        version,
        offset: first.cursor,
      });
    } else if (sample) {
      const first = await demandTicket();
      const prof = String(first.profile ?? "");
      check(
        prof.startsWith("synthetic." + m.name + "-"),
        "active synthetic grant required",
      );
      const ticket = first.ticket;
      check(ticket, "demand returned no ticket");
      const records = z
        .unknown()
        .array()
        .max(32)
        .parse(
          JSON.parse((await lines(process.stdin, 48000).next()).value ?? ""),
        );
      send({ ticket, records });
    } else {
      const event = z
        .strictObject({
          native: name,
          action: name,
          args: z.record(name, z.string()),
          op: name.optional(),
        })
        .parse(JSON.parse((await lines(process.stdin).next()).value ?? ""));
      check(
        m.name + ":" + event.native === session &&
          (!["send", "ack"].includes(event.action) ||
            event.op ||
            event.action === "ack"),
        "native event or operation ID required",
      );
      send(event);
    }
    let start = Date.now(),
      count = 0;
    const reportRealCrash = async (cause: string): Promise<never> => {
      const crashReply = await rpc(c, {
        action: "publish",
        op: id(),
        args: {
          body: JSON.stringify({
            ticket: realSampleTicket,
            grant: realSampleGrant,
            events: [],
            version: realSampleVersion,
            stats: {
              events: 0,
              bytes: 2,
              records: 0,
              unknown: 0,
              flags: [],
              crash: true,
            },
          }),
        },
      });
      if (!crashReply.code && crashReply.data["hold"] === true)
        return fail(`adapter crashed (${cause}); real grant retired to hold`);
      return fail(
        `adapter crashed (${cause}); hold retirement unconfirmed: ${String(crashReply.data["error"] ?? crashReply.code)}`,
      );
    };
    for (;;) {
      let line: string | undefined;
      let q: ReturnType<typeof validate>;
      try {
        const next = await frames.next();
        if (next.done) break;
        line = next.value;
        if (Date.now() - start >= 1000) {
          count = 0;
          start = Date.now();
        }
        check(++count <= 12, "extension rate");
        q = validate(command.parse(JSON.parse(line)));
        check(
          !registry.fenced(c.mode, q.args).has(q.action) &&
            (sample || bridge ? q.action === "publish" : q.action !== "publish") &&
            grants.includes(q.action) &&
            !q.args["auto-ack"],
        );
      } catch (err: unknown) {
        // Only child stdout/protocol/validation faults trigger crash retirement;
        // daemon RPC rejections and transport errors below stay separate.
        if (realSampleTicket && !realSamplePublished) {
          const msg = err instanceof Error ? err.message : "child fault";
          return await reportRealCrash(msg);
        }
        throw err;
      }
      let r: Reply = await rpc(c, q);
      let retries = 0;
      // Never replay real-source batches across a stale ticket (forbids
      // joining content generations across operator rebinds); synthetic only.
      while (
        sample &&
        !realSampleTicket &&
        q.action === "publish" &&
        r.code &&
        r.data["error"] === "stale content ticket" &&
        retries < 3
      ) {
        retries++;
        const fresh = await demandTicket();
        if (!fresh.ticket) break;
        const raw: unknown = JSON.parse(q.args["body"] ?? "");
        check(
          raw && typeof raw === "object" && !Array.isArray(raw),
          "invalid publish body",
        );
        const body = z.record(z.string(), z.unknown()).parse(raw);
        r = await rpc(c, {
          ...q,
          args: {
            ...q.args,
            body: JSON.stringify({ ...body, ticket: fresh.ticket }),
          },
        });
      }
      if (web) {
        send(r);
        continue;
      }
      check(
        !r.code,
        "operation failed: " + String(r.data["error"] ?? r.code),
      );
      if (realSampleTicket) realSamplePublished = true;
      const data = JSON.stringify(r.data);
      check(bytes(data) <= 8191, "result exceeds native limit");
      return write(r.data);
    }
    if (realSampleTicket && !realSamplePublished)
      return await reportRealCrash("adapter detached");
    return fail("adapter detached");
  } finally {
    clearTimeout(deadline);
    close();
  }
}
main().catch((e: unknown) => {
  const r = error(e);
  process.stderr.write(
    JSON.stringify({ error: projectFrame(String(r.data["error"])) }) + "\n",
  );
  process.exitCode = 2;
});
