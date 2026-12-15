import { hub } from "./hub.ts";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { name, digest, hash, id, check, error, request } from "./common.ts";
import { open, transaction } from "./storage.ts";
import { decode, daemonRestart } from "./domain.ts";
import { systemClock } from "./clock.ts";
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
// Task 3.4: eager all-projects generation transition at startup —
// every project row stamped with a dead generation gets the restart
// transition (leases revoked, claims recovery-required, trust cleared)
// before ready, not lazily on its first post-restart request. The lazy
// per-project path in service() remains as backstop (e.g. rows created
// after this daemon started).
transaction(store.db, () => {
  const at = systemClock().now;
  for (const row of z
    .strictObject({ name: z.string(), body: z.string() })
    .array()
    .parse(store.db.prepare("SELECT name, body FROM project").all())) {
    const s = decode(row.body);
    if (s.daemonGen !== generation) {
      daemonRestart(s, generation, at);
      store.db
        .prepare("UPDATE project SET body=? WHERE name=?")
        .run(JSON.stringify(s), row.name);
    }
  }
});
deliverCommitted([
  { event: "daemon.start", payload: { generation } },
]);
const sweep = setInterval(() => hub.expire(performance.now()), 500);
sweep.unref();
port.on("message", (v: unknown) => {
  if (v === "stop") {
    deliverCommitted([
      { event: "daemon.stop", payload: { generation } },
    ]);
    store.close();
    port.close();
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
    void serviceWait(
      r,
      (raw) => service(store, raw, undefined, undefined, peerPid, generation),
      undefined,
    )
      .then((response) => port.postMessage({ ref, response }))
      .catch((e: unknown) => port.postMessage({ ref, response: error(e) }));
    return;
  }
  port.postMessage({
    ref,
    response: service(store, r, undefined, undefined, peerPid, generation),
  });
});
port.postMessage("ready");
