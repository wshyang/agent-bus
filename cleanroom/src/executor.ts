import { hub } from "./hub.ts";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { name, digest, hash, id, check, error, request } from "./common.ts";
import { open } from "./storage.ts";
import { service, serviceWait } from "./service.ts";
import { loadExtensions, loadKernelOnly } from "./ext/load.ts";
import { deliverCommitted } from "./ext/events.ts";
const x = z
  .strictObject({
    root: name,
    path: z.string(),
    token: digest,
    noExtensions: z.boolean().optional(),
  })
  .parse(workerData);
const port = parentPort;
check(port);
const store = open(x.path, x.root, true);
// Task 2.1: one daemon generation per executor (daemon) lifetime; the
// first request per project runs the restart transition against it.
const generation = id();
check(store.m.operator === hash(x.token));
// Extensions load in the writing process at worker start (task 5.3);
// settings changes take effect at the next daemon generation.
await (x.noExtensions ? loadKernelOnly() : loadExtensions("managed"));
deliverCommitted([
  { event: "daemon.start", payload: { generation } },
]);
const sweep = setInterval(() => hub.expire(performance.now()), 500);
sweep.unref();
const waitAborts = new Map<string, AbortController>();
port.on("message", (v: unknown) => {
  if (v === "stop") {
    deliverCommitted([
      { event: "daemon.stop", payload: { generation } },
    ]);
    store.close();
    port.close();
    return;
  }
  const cancelled = z
    .strictObject({ ref: name, cancel: z.literal(true) })
    .safeParse(v);
  if (cancelled.success) {
    // Tier2 slice B: wire saw the client socket close while the
    // wait was pending — abort the loop BEFORE confirm so the
    // abandoned poll persists no delivered marks.
    waitAborts.get(cancelled.data.ref)?.abort();
    return;
  }
  const { r, ref, peerPid } = z
    .strictObject({
      ref: name,
      r: request,
      peerPid: z.int().positive().optional(),
    })
    .parse(v);
  if (r.cmd.action === "wait") {
    // Kernel long-poll (4.1): async, so other frames on this worker
    // keep flowing while the wait holds its RPC reply.
    const ac = new AbortController();
    waitAborts.set(ref, ac);
    // Tier2 slice B: both the attested client pid (process death)
    // and the transport-close signal (socket gone, process alive)
    // abort the loop BEFORE delivery marks confirm (see serviceWait).
    void serviceWait(
      r,
      (raw, confirm) =>
        service(
          store,
          raw,
          undefined,
          undefined,
          peerPid,
          generation,
          confirm ? { confirmWait: confirm } : undefined,
        ),
      undefined,
      peerPid,
      ac.signal,
    )
      .then((response) => port.postMessage({ ref, response }))
      .catch((e: unknown) => port.postMessage({ ref, response: error(e) }))
      .finally(() => waitAborts.delete(ref));
    return;
  }
  port.postMessage({
    ref,
    response: service(store, r, undefined, undefined, peerPid, generation),
  });
});
port.postMessage("ready");
