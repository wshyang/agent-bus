import { createConnection, createServer, type Socket } from "node:net";
import { sign, verify } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import {
  bytes,
  check,
  fail,
  id,
  name,
  reply,
  request,
  type Command,
  type Profile,
  type Reply,
} from "./common.ts";
import { attestSocket, verifyHelper } from "./identity.ts";
import type { Readable } from "node:stream";
export async function* lines(stream: Readable, max = 65536) {
  let buf = Buffer.alloc(0);
  for await (const raw of stream) {
    check(Buffer.isBuffer(raw));
    let start = 0;
    for (;;) {
      const end = raw.indexOf(10, start),
        part = raw.subarray(start, end < 0 ? raw.length : end);
      check(buf.length + part.length <= max, "frame limit");
      buf = Buffer.concat([buf, part]);
      if (end < 0) break;
      const value = new TextDecoder("utf8", { fatal: true }).decode(buf);
      buf = Buffer.alloc(0);
      start = end + 1;
      yield value;
    }
  }
  check(!buf.length, "partial frame");
}
const hello = z.strictObject({ wire: z.literal(1), root: name, nonce: name });
export function managedFailure(
  op: string,
  submitted: boolean,
  e: unknown,
): Reply {
  if (submitted)
    return { code: 1, data: { error: "outcome unknown", op } };
  if (e instanceof Error && "code" in e && e.code === "EPERM")
    return {
      code: 1,
      data: {
        error: "blocked by sandbox",
        hint: "route the call through the MCP relay (unsandboxed), or add the bus CLI to sandbox.excludedCommands",
        op,
      },
    };
  return { code: 1, data: { error: "managed unavailable", op } };
}
// Connection timers (ticket 14): lifted for kernel wait long-polls,
// bounded by the wait timeout (max 300 s) plus slack; every other
// frame keeps the 5 s client / 3 s server deadlines.
function waitMs(cmd: Command, slack: number): number {
  const t = /^\d+$/.test(cmd.args["timeout"] ?? "")
    ? Number(cmd.args["timeout"])
    : 30;
  return Math.min(t, 300) * 1000 + slack;
}
export async function rpc(p: Profile, cmd: Command): Promise<Reply> {
  const socket = createConnection(p.path + "/bus.sock"),
    timer = setTimeout(
      () => socket.destroy(),
      cmd.action === "wait" ? waitMs(cmd, 10000) : 5000,
    );
  let submitted = false;
  try {
    const challenge = JSON.stringify({ wire: 1, root: p.root, nonce: id() });
    socket.write(challenge + "\n");
    const incoming = lines(socket, 220000);
    const proof = z
      .strictObject({ signature: z.string().max(128) })
      .parse(JSON.parse((await incoming.next()).value ?? ""));
    check(
      verify(
        null,
        Buffer.from(challenge),
        p.peer,
        Buffer.from(proof.signature, "base64"),
      ),
      "wrong endpoint",
    );
    const frame = JSON.stringify({ token: p.token, root: p.root, cmd });
    check(bytes(frame) <= 65536, "frame limit");
    submitted = true;
    socket.write(frame + "\n");
    return reply.parse(JSON.parse((await incoming.next()).value ?? ""));
  } catch (e) {
    return managedFailure(cmd.op, submitted, e);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
export async function daemon(p: Profile, noExtensions = false) {
  verifyHelper();
  const privateKey = p.privateKey ?? fail("operator only");
  check(
    p.mode === "managed" && p.kind === "owner" && privateKey,
    "managed operator required",
  );
  const worker = new Worker(new URL("./executor.ts", import.meta.url), {
    workerData: { path: p.path, root: p.root, token: p.token, noExtensions },
  });
  const path = p.path + "/bus.sock",
    pending = new Map<string, (v: Reply) => void>();
  await new Promise<void>((resolve, reject) => {
    worker.once("message", (v: unknown) =>
      v === "ready" ? resolve() : reject(Error()),
    );
    worker.once("error", reject);
    worker.once("exit", () => reject(Error()));
  });
  worker.on("message", (v: unknown) => {
    const m = z.strictObject({ ref: name, response: reply }).parse(v);
    pending.get(m.ref)?.(m.response);
    pending.delete(m.ref);
  });
  let stopping = false;
  worker.on("exit", () => {
    if (!stopping) process.exit(1);
  });
  if (existsSync(path)) {
    check(lstatSync(path).isSocket());
    unlinkSync(path);
  }
  async function handle(
    socket: Socket,
    timer: { t: ReturnType<typeof setTimeout> },
  ) {
    // Attest concurrently with the hello exchange; nothing is forwarded
    // to the executor until the attestation promise resolves (fail-closed
    // on reject, via the catch in the connection callback).
    const attesting = attestSocket(socket);
    attesting.catch(() => undefined);
    const incoming = lines(socket),
      raw = (await incoming.next()).value ?? "",
      h = hello.parse(JSON.parse(raw));
    check(h.root === p.root && bytes(raw) < 512);
    socket.write(
      JSON.stringify({
        signature: sign(null, Buffer.from(raw), privateKey).toString("base64"),
      }) + "\n",
    );
    const r = request.parse(JSON.parse((await incoming.next()).value ?? ""));
    check(!stopping && r.root === p.root);
    clearTimeout(timer.t);
    timer.t = setTimeout(
      () => socket.destroy(),
      r.cmd.action === "wait" ? waitMs(r.cmd, 10000) : 3000,
    );
    const peerPid = await attesting;
    const control = ["status", "ack", "heartbeat"].includes(r.cmd.action);
    if (pending.size >= (control ? 32 : 24)) {
      socket.end(JSON.stringify({ code: 1, data: { error: "busy" } }) + "\n");
      return;
    }
    const ref = id();
    let done = false,
      settle: ((v: Reply | undefined) => void) | undefined;
    // Tier2 slice B: bind managed wait to the connection lifetime.
    // Closing before handoff cancels the wait loop (or discards its
    // finished proposal) so no delivery mark is committed.
    const onClose = () => {
      if (done) return;
      done = true;
      pending.delete(ref);
      worker.postMessage({ ref, cancel: true });
      settle?.(undefined);
    };
    const response = await new Promise<Reply | undefined>((resolve) => {
      settle = resolve;
      pending.set(ref, (v) => resolve(v));
      socket.once("close", onClose);
      if (socket.destroyed) onClose();
      else worker.postMessage({ ref, r, peerPid });
    });
    if (!response) return;
    if (done || socket.destroyed) {
      onClose();
      return;
    }
    try {
      socket.end(JSON.stringify(response) + "\n");
    } catch {
      onClose();
      return;
    }
    // Handoff happened on a live socket: commit only this wait batch
    // through the trusted internal channel. Post-handoff client loss
    // before reading remains an accepted ACK ambiguity residual.
    if (r.cmd.action === "wait") worker.postMessage({ ref, commit: true });
    done = true;
    socket.removeListener("close", onClose);
  }
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const timer = { t: setTimeout(() => socket.destroy(), 6000) };
    socket.once("close", () => clearTimeout(timer.t));
    void handle(socket, timer).catch(() => socket.destroy());
  });
  server.maxConnections = 64;
  server.once("error", () => {
    worker.postMessage("stop");
    process.exitCode = 1;
  });
  server.listen(path, () => process.stdout.write('{"ready":true}\n'));
  function stop() {
    if (!stopping) {
      stopping = true;
      server.close();
      for (const socket of sockets) socket.destroy();
      worker.postMessage("stop");
    }
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
export function bad(): never {
  return fail("protocol error");
}
