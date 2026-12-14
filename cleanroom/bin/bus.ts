#!/usr/bin/env node
import { join, resolve } from "node:path";
import { realpathSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parse, forms, validate } from "../src/commands.ts";
import {
  allowUnpinned,
  check,
  fail,
  error,
  key,
  save,
  hash,
  owner,
  bounded,
  num,
  projectFrame,
  type Profile,
  type Command,
  type Reply,
} from "../src/common.ts";
import { credentials, init, open, repair, inspect } from "../src/storage.ts";
import { service } from "../src/service.ts";
import { daemon, rpc } from "../src/wire.ts";
import { mcp } from "../src/mcp.ts";
process.umask(0o077);
const entry = realpathSync(fileURLToPath(import.meta.url));
function output(r: Reply) {
  (r.code ? process.stderr : process.stdout).write(
    JSON.stringify(r.data) + "\n",
  );
  process.exitCode = r.code;
}
async function body() {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const raw of process.stdin) {
    check(Buffer.isBuffer(raw));
    n += raw.length;
    check(n <= 65536, "input limit");
    parts.push(raw);
  }
  return new TextDecoder("utf8", { fatal: true })
    .decode(Buffer.concat(parts))
    .trim();
}
async function run() {
  const argv = process.argv.slice(2);
  if (argv.includes("--version"))
    return output({ code: 0, data: { version: "0.1.0" } });
  if (argv.includes("--help"))
    return output({
      code: 0,
      data: {
        usage:
          "bus --root PATH --profile FILE init standalone|managed | daemon start | mcp | COMMAND",
        commands: forms,
      },
    });
  check(
    allowUnpinned() ||
      (process.platform === "linux" && process.version === "v24.22.3"),
    "requires pinned Linux Node 24.22.3 (or AIRLOCK_ALLOW_UNPINNED_RUNTIME=1)",
  );
  const parsed = parse(argv),
    cmd = parsed.cmd,
    a = cmd.args,
    k = cmd.action;
  const rootName = `agent-bus-ts-${process.getuid?.()}`,
    pinnedRoot = `/tmp/${rootName}`,
    defaultRoot = existsSync(pinnedRoot)
      ? realpathSync(pinnedRoot)
      : join(realpathSync("/tmp"), rootName);
  const p = resolve(
      parsed.root ?? process.env["AGENT_BUS_TS_ROOT"] ?? defaultRoot,
    ),
    f = resolve(parsed.file ?? fail("--profile required"));
  if (k === "init")
    return output({ code: 0, data: init(p, f, entry, a["mode"] ?? "") });
  const c = credentials(p, f, entry, k === "repair");
  if (k === "repair") return output({ code: 0, data: repair(c) });
  if (k === "daemon.start") return daemon(c);
  if (k === "daemon.status")
    return output({
      code: 0,
      data: { mode: inspect(p).mode, root: c.root, informational: true },
    });
  async function call(command: Command) {
    validate(command);
    if (c.mode === "managed") return rpc(c, command);
    const store = open(p, c.root, false);
    try {
      return service(store, { token: c.token, root: c.root, cmd: command });
    } finally {
      store.close();
    }
  }
  if (k === "mcp") {
    check(c.kind === "session" || c.kind === "owner");
    return mcp(call, c.kind);
  }
  if (k === "wait") {
    const until = performance.now() + num(a["timeout"], 300, 0) * 1000;
    do {
      if (a["parent"]) {
        try {
          owner(a["parent"]);
        } catch {
          fail("parent gone", 3);
        }
      }
      const r = await call({ action: "inbox", op: cmd.op, args: {} });
      if (
        r.code ||
        (Array.isArray(r.data["messages"]) && r.data["messages"].length)
      )
        return output(r);
      if (performance.now() >= until) break;
      await sleep(250);
    } while (true);
    return output({ code: 1, data: { messages: [] } });
  }
  if (
    [
      "send",
      "post",
      "reply",
      "stage-artifact",
      "context.create",
      "fanout",
      "leader.checkpoint",
    ].includes(k)
  )
    a["body"] = (a["body"] ?? (await body())).trim();
  let issued: Profile | string | undefined;
  if (
    [
      "register",
      "rotate",
      "grant.adapter",
      "grant.view",
      "attest.mint",
    ].includes(k)
  ) {
    check(
      parsed.out &&
        !existsSync(parsed.out) &&
        !resolve(parsed.out).startsWith(p + "/"),
      "fresh external --out required",
    );
    const token = key();
    if (k === "attest.mint") {
      a["proofHash"] = hash(token);
      issued = token;
    } else {
      check(c.kind === "owner");
      a["tokenHash"] = hash(token);
      const { privateKey: _, ...rest } = c;
      issued = {
        ...rest,
        token,
        kind:
          k === "grant.view"
            ? "view"
            : k === "grant.adapter"
              ? "adapter"
              : "session",
      };
    }
  } else check(!parsed.out, "unsupported --out");
  const dim = a["dump-frame"];
  if (dim) check(/^\d+x\d+$/.test(dim), "invalid dimensions");
  const r = await call(cmd);
  if (!r.code && issued && parsed.out) save(parsed.out, issued);
  if (!r.code && (dim || a["tui"])) {
    const [w, h] = (dim ?? "80x24").split("x"),
      width = num(w, 240, 20),
      height = num(h, 100, 4);
    const text = projectFrame(bounded(JSON.stringify(r.data), 200000)).replace(
      /[^ -~]/g,
      "?",
    );
    for (let i = 0; i < height; i++)
      process.stdout.write(
        text.slice(i * width, i * width + width).padEnd(width) + "\n",
      );
    return;
  }
  output(r);
}
run().catch((e: unknown) => output(error(e)));
