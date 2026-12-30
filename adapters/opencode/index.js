/**
 * agent-bus native plugin for OpenCode (pure Node.js ESM, zero deps, zero network I/O).
 *
 * Implements the 5-point Harness Adapter Contract:
 *  1. Learns native sessionID via OpenCode's `event` hook (`opencode:<sessionID>`).
 *  2. Registers on session discovery and deregisters on `session.deleted` / process exit.
 *  3. Heartbeats every 30s while active.
 *  4. Watches `/tmp/agent-bus-$UID/spools/opencode_<safe_id>.ndjson` when opt-in listening
 *     is enabled, delivering `urgent` immediately and coalescing `normal` over 1.5s into
 *     one `client.session.promptAsync(...)` turn. Never pushes `low`.
 *  5. Paired with `~/.config/opencode/skills/agent-bus/SKILL.md`.
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const HEARTBEAT_MS = 30_000;
const COALESCE_MS = 1_500;
const POLL_MS = 1_000;

function busBin() {
  const candidate = path.join(os.homedir(), ".local", "bin", "agent-bus");
  return fs.existsSync(candidate) ? candidate : "agent-bus";
}

function busRoot() {
  const override = (process.env.AGENT_BUS_DIR || "").trim();
  if (override) return override;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `/tmp/agent-bus-${uid}`;
}

function spoolPathFor(sessionId) {
  const safe = sessionId.trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  return path.join(busRoot(), "spools", `${safe}.ndjson`);
}

function runBusSync(args) {
  try {
    return execFileSync(busBin(), args, {
      encoding: "utf-8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function runBusAsync(args, cb) {
  execFile(busBin(), args, { encoding: "utf-8", timeout: 5_000 }, (err, stdout) => {
    if (cb) cb(err ? null : stdout.trim());
  });
}

function extractSessionId(event) {
  if (!event || typeof event !== "object") return null;
  const props = event.properties;
  if (!props || typeof props !== "object") return null;
  if (typeof props.sessionID === "string" && props.sessionID) return props.sessionID;
  if (props.info && typeof props.info.id === "string" && props.info.id) {
    const t = String(event.type || "");
    if (t.startsWith("session.")) return props.info.id;
    if (typeof props.info.sessionID === "string" && props.info.sessionID) {
      return props.info.sessionID;
    }
  }
  return null;
}

function isChildSessionEvent(event) {
  if (!event || typeof event !== "object") return false;
  const props = event.properties && typeof event.properties === "object" ? event.properties : null;
  const info = props?.info && typeof props.info === "object" ? props.info : null;
  return Boolean(
    props?.parentID ||
      props?.parentId ||
      props?.parent_id ||
      props?.parentSessionId ||
      props?.parent_session_id ||
      props?.isSubagent ||
      props?.is_subagent ||
      props?.subagent ||
      info?.parentID ||
      info?.parentId ||
      info?.parent_id ||
      info?.parentSessionId ||
      info?.parent_session_id ||
      info?.isSubagent ||
      info?.is_subagent ||
      info?.subagent,
  );
}

export const AgentBusPlugin = async ({ client, directory }) => {
  const workDir = directory || process.cwd();
  let nativeSessionId = "";
  let sessionId = "";
  let spoolFile = "";
  let offset = 0;
  let carry = "";
  let watcher;
  let pollTimer;
  let hbTimer;
  let coalesceTimer;
  let pendingUrgent = false;
  let pendingQueueWakes = [];
  const seenIds = new Set();
  let pendingCompact = false;
  let idle = false;
  let pushedIdle; // last busy/idle pushed to the bus; push only on change
  const childSessions = new Set();
  let compacting = false;
  /** @type {{ providerID: string, modelID: string } | undefined} */
  let lastModel;

  function stopTimers() {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = undefined;
    }
    try {
      if (watcher) watcher.close();
    } catch {
      // ignore
    }
    watcher = undefined;
  }

  function fetchState() {
    if (!sessionId) return { listenMode: "off", mode: "peer", role: "peer" };
    const raw = runBusSync(["--session", sessionId, "--json", "whoami"]);
    if (!raw) return { listenMode: "off", mode: "peer", role: "peer" };
    try {
      const sess = JSON.parse(raw)?.session || {};
      return {
        listenMode: String(sess.listen_mode || "off"),
        mode: String(sess.mode || "peer"),
        role: String(sess.role || "peer"),
      };
    } catch {
      return { listenMode: "off", mode: "peer", role: "peer" };
    }
  }

  function flushDeliveries(urgent) {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
    }
    const hadUrgent = urgent || pendingUrgent;
    pendingUrgent = false;
    const queueWakes = pendingQueueWakes;
    pendingQueueWakes = [];

    if (!sessionId || !nativeSessionId) return;
    const { listenMode, mode, role } = fetchState();
    if (listenMode === "off" || role === "subagent") return;

    runBusAsync(["--session", sessionId, "--json", "inbox", "--unread-only", "--auto-ack-info"], async (raw) => {
      let content = "";
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Number(parsed?.count || 0) > 0 && typeof parsed?.digest === "string") {
            content = parsed.digest;
          }
        } catch {
          // ignore
        }
      }

      if (!content && queueWakes.length > 0 && mode === "subagent-host") {
        const lines = queueWakes.map(
          (q) => `- [${q.priority || "normal"}] ${q.to_target}: ${q.subject || "(task)"} (id=${q.id})`,
        );
        content = [
          `[agent-bus queue-wake count=${queueWakes.length}]`,
          "New queued task(s) match your subagent-host role. Run `agent-bus claim` to claim atomically.",
          ...lines,
          "[/agent-bus]",
        ].join("\n");
      }

      if (!content) return;
      try {
        await client.session.promptAsync({
          path: { id: nativeSessionId },
          body: {
            parts: [{ type: "text", text: content }],
          },
        });
      } catch {
        // Session may have closed between check and injection.
      }
    });
  }

  /** @param {boolean} isIdle */
  function pushStatus(isIdle) {
    if (!sessionId || pushedIdle === isIdle) return;
    pushedIdle = isIdle;
    runBusAsync(["--session", sessionId, "heartbeat", "--status", isIdle ? "idle" : "busy"]);
  }

  // Compaction requested by the bus after this session replied task.result; runs on session.idle.
  async function compactNow() {
    if (!pendingCompact || !nativeSessionId || !idle || compacting) return;
    compacting = true;
    let res;
    try {
      if (typeof client.session.summarize === "function" && lastModel) {
        res = await client.session.summarize({ path: { id: nativeSessionId }, body: lastModel });
      } else if (typeof client.session.compact === "function") {
        res = await client.session.compact({ sessionID: nativeSessionId });
      } else {
        process.stderr.write("agent-bus: opencode client exposes no compact/summarize method\n");
        pendingCompact = false;
        return;
      }
    } catch (err) {
      // Keep pendingCompact so the next session.idle retries.
      process.stderr.write(`agent-bus: compaction failed: ${err?.message ?? err}\n`);
      return;
    } finally {
      compacting = false;
    }
    if (res && res.error) {
      process.stderr.write(`agent-bus: compaction failed: ${JSON.stringify(res.error)}\n`);
      return;
    }
    pendingCompact = false;
  }

  function handleRecord(rec) {
    if (!rec || rec.priority === "low") return;
    if (rec.id) {
      if (seenIds.has(rec.id)) return;
      seenIds.add(rec.id);
    }
    if (rec.post_action === "compact") {
      pendingCompact = true;
      if (idle) void compactNow(); // reply landed after session.idle already fired
      return;
    }
    if (rec.target_type === "queue") pendingQueueWakes.push(rec);
    if (rec.interrupt || rec.priority === "urgent") {
      pendingUrgent = true;
      flushDeliveries(true);
      return;
    }
    if (!coalesceTimer) {
      coalesceTimer = setTimeout(() => flushDeliveries(false), COALESCE_MS);
    }
  }

  function drainSpool() {
    if (!spoolFile) return;
    let stat;
    try {
      stat = fs.statSync(spoolFile);
    } catch {
      return;
    }
    if (stat.size < offset) {
      offset = 0;
      carry = "";
    }
    if (stat.size === offset) return;
    let chunk = "";
    try {
      const fd = fs.openSync(spoolFile, "r");
      try {
        const len = stat.size - offset;
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, offset);
        chunk = buf.subarray(0, n).toString("utf-8");
        offset += n;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const lines = (carry + chunk).split("\n");
    carry = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        handleRecord(JSON.parse(trimmed));
      } catch {
        // ignore malformed line
      }
    }
  }

  function bindSession(newNativeId) {
    if (!newNativeId || newNativeId === nativeSessionId) return;
    stopTimers();
    nativeSessionId = newNativeId;
    sessionId = `opencode:${newNativeId}`;
    pushedIdle = undefined;
    process.env.OPENCODE_SESSION_ID = newNativeId;
    process.env.AGENT_BUS_SESSION_ID = sessionId;
    process.env.AGENT_BUS_OWNER_PID = String(process.pid);

    const envParent = (process.env.AGENT_BUS_PARENT_SESSION || "").trim();
    const isSubagent =
      /^(1|true|yes|on)$/i.test(process.env.AGENT_BUS_SUBAGENT ?? "") || Boolean(envParent);
    const explicitListen = (process.env.AGENT_BUS_LISTEN || "").trim().toLowerCase();
    const listen =
      explicitListen === "off" || explicitListen === "normal" || explicitListen === "all"
        ? explicitListen
        : isSubagent
          ? "off"
          : "normal";
    const explicitRole = (process.env.AGENT_BUS_ROLE || "").trim();
    const envRole = explicitRole || (isSubagent ? "subagent" : "peer");
    const envMode = (process.env.AGENT_BUS_MODE || "peer").trim();
    const mode = envMode === "orchestrator" || envMode === "subagent-host" ? envMode : "peer";

    const regArgs = [
      "--session",
      sessionId,
      "register",
      "--cwd",
      workDir,
      "--role",
      envRole,
      "--mode",
      mode,
      "--listen",
      listen,
      "--pid",
      String(process.pid),
    ];
    if (envParent) regArgs.push("--parent", envParent);
    const envAlias = (process.env.AGENT_BUS_ALIAS || "").trim();
    if (envAlias) regArgs.push("--alias", envAlias);
    const envModel = (process.env.AGENT_BUS_MODEL || "").trim();
    if (envModel) regArgs.push("--model", envModel);
    runBusSync(regArgs);

    spoolFile = spoolPathFor(sessionId);
    try {
      offset = fs.statSync(spoolFile).size;
    } catch {
      offset = 0;
    }
    if (listen !== "off" && envRole !== "subagent") {
      try {
        watcher = fs.watch(spoolFile, () => drainSpool());
      } catch {
        // poll timer handles creation and missed events
      }
      pollTimer = setInterval(drainSpool, POLL_MS);
    }
    hbTimer = setInterval(() => {
      if (sessionId) runBusAsync(["--session", sessionId, "heartbeat"]);
    }, HEARTBEAT_MS);
    if (listen !== "off" && envRole !== "subagent") {
      flushDeliveries(false); // offset starts at spool end: push unread mail that arrived before binding
    }
  }

  const onExit = () => {
    stopTimers();
    if (sessionId) runBusSync(["--session", sessionId, "deregister"]);
  };
  process.once("exit", onExit);

  return {
    event: async ({ event }) => {
      const sid = extractSessionId(event);
      if (!sid) return;
      const info = event?.properties?.info;
      // Child/subagent sessions (task tool) emit events too; they must not steal the bus identity.
      if (isChildSessionEvent(event)) childSessions.add(sid);
      if (childSessions.has(sid)) {
        if (event?.type === "session.deleted") childSessions.delete(sid);
        return;
      }
      if (event?.type === "session.deleted" && sid === nativeSessionId) {
        stopTimers();
        runBusSync(["--session", sessionId, "deregister"]);
        nativeSessionId = "";
        sessionId = "";
        return;
      }
      if (sid === nativeSessionId) {
        if (event?.type === "message.updated" && info?.role === "assistant" && info.providerID && info.modelID) {
          lastModel = { providerID: info.providerID, modelID: info.modelID };
        }
        if (event?.type === "session.idle") {
          idle = true;
          pushStatus(true);
          drainSpool(); // pick up a compact record written during the final turn
          await compactNow();
          return;
        }
        if (event?.type === "session.status") {
          idle = event?.properties?.status?.type === "idle";
          pushStatus(idle);
        } else if (event?.type === "message.updated" || event?.type === "message.part.updated") {
          idle = false;
        }
      }
      bindSession(sid);
    },
  };
};

export default AgentBusPlugin;
