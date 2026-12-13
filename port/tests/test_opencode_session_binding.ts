/**
 * OpenCode plugin must keep its bus identity on the top-level session
 * (child/subagent sessions must not steal it) and must push mail already
 * waiting when it binds a session.
 *
 * Mechanical 1:1 port of `tests/test_opencode_session_binding.py`
 * (node:test). Per the porting brief: the plugin under test is
 * `port/adapters/opencode/index.ts` (not the Python-era JS adapter), the
 * bus core is the TS port (`port/src/db.ts` + `port/src/messaging.ts`),
 * and the `agent-bus` shim on PATH execs `node port/src/cli.ts` instead
 * of the Python `bin/agent-bus`. The driver still runs the real plugin
 * in a child node process with a fake OpenCode client.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { open_db } from "../src/db.ts";
import { register_session, send_message } from "../src/messaging.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OPENCODE_PLUGIN = path.join(REPO_ROOT, "port/adapters/opencode/index.ts");
const CLI_TS = path.join(REPO_ROOT, "port/src/cli.ts");

// Drives the real plugin with a fake OpenCode client; prints the promptAsync calls as JSON.
const DRIVER = `
import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(process.argv[2]).href);
const calls = [];
const client = { session: { promptAsync: async (a) => { calls.push(a); }, summarize: async () => {} } };
const hooks = await mod.AgentBusPlugin({ client, directory: process.argv[3] });
const ev = (type, properties) => hooks.event({ event: { type, properties } });
await ev("session.created", { info: { id: "parent-1" } });
await ev("session.created", { info: { id: "child-1", parentID: "parent-1" } });
await ev("message.updated", { info: { id: "m1", sessionID: "child-1", role: "assistant" } });
await ev("message.part.updated", { sessionID: "child-1" });
await new Promise((r) => setTimeout(r, 5000));
console.log(JSON.stringify({ sessionId: process.env.AGENT_BUS_SESSION_ID, calls }));
process.exit(0);
`;

interface PromptCall {
    path: { id: string };
    body: { parts: { type: string; text: string }[] };
}

interface DriverOut {
    sessionId: string;
    calls: PromptCall[];
}

test(
    "test_child_session_events_do_not_steal_identity_and_backlog_is_pushed",
    { skip: process.execPath === "" ? "node not installed" : false },
    () => {
        const base = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-binding-")));
        const root = path.join(base, "bus");
        const conn = open_db(root);
        try {
            const shimDir = path.join(base, "shim");
            mkdirSync(shimDir);
            const shim = path.join(shimDir, "agent-bus");
            writeFileSync(shim, `#!/bin/sh\nexec node ${JSON.stringify(CLI_TS)} "$@"\n`, "utf8");
            chmodSync(shim, 0o755);
            mkdirSync(path.join(base, "fakehome"));
            const driver = path.join(base, "driver.mjs");
            writeFileSync(driver, DRIVER, "utf8");
            const env: Record<string, string> = {};
            for (const [key, value] of Object.entries(process.env)) {
                if (value !== undefined) env[key] = value;
            }
            env["AGENT_BUS_DIR"] = root;
            env["PATH"] = `${shimDir}:${process.env["PATH"] ?? ""}`;
            env["HOME"] = path.join(base, "fakehome");
            env["AGENT_BUS_LISTEN"] = "normal";
            for (const key of ["AGENT_BUS_SESSION_ID", "OPENCODE_SESSION_ID", "AGENT_BUS_BRIDGE"]) {
                delete env[key];
            }

            register_session(conn, {
                session_id: "opencode:parent-1",
                project: "_global",
                cwd: root,
                listen_mode: "normal",
                pid: process.pid,
                root,
            });
            send_message(conn, {
                from_session: "pi:peer",
                to_target: "opencode:parent-1",
                kind: "query",
                subject: "Waiting for parent",
                body: "hi",
                priority: "normal",
                project: "_global",
                root,
            });

            const proc = spawnSync("node", [driver, OPENCODE_PLUGIN, root], {
                encoding: "utf8",
                env,
                timeout: 60_000,
            });
            assert.equal(proc.status, 0, `driver exit=${String(proc.status)} stderr=${proc.stderr ?? ""} error=${String(proc.error ?? "")}`);
            const stdoutLines = (proc.stdout ?? "").trim().split("\n");
            const lastLine = stdoutLines[stdoutLines.length - 1] ?? "";
            const out = JSON.parse(lastLine) as DriverOut;

            assert.equal(out.sessionId, "opencode:parent-1");
            const child = conn.prepare("SELECT 1 FROM sessions WHERE session_id = 'opencode:child-1'").get();
            assert.equal(child, undefined, "child/subagent session must not register as the bus identity");
            const texts = out.calls.flatMap((call) => call.body.parts.map((part) => part.text));
            assert.ok(texts.some((text) => text.includes("Waiting for parent")), JSON.stringify(out));
            assert.ok(out.calls.every((call) => call.path.id === "parent-1"), JSON.stringify(out));
        } finally {
            conn.close();
            rmSync(base, { recursive: true, force: true });
        }
    },
);
