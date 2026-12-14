#!/usr/bin/env node
import { join, resolve } from "node:path";
import { realpathSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse, forms, validate } from "../src/commands.ts";
import {
  allowUnpinned,
  check,
  fail,
  error,
  key,
  save,
  hash,
  bounded,
  num,
  projectFrame,
  type Profile,
  type Command,
  type Reply,
} from "../src/common.ts";
import { credentials, init, open, repair, inspect } from "../src/storage.ts";
import { service, serviceWait } from "../src/service.ts";
import { daemon, rpc } from "../src/wire.ts";
import { mcp } from "../src/mcp.ts";
import { loadExtensions, loadKernelOnly } from "../src/ext/load.ts";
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
// Minimal argv prescan for the load-before-parse step (design D9):
// mirrors parse()'s flag-value consumption for --root/--profile/
// --no-extensions and notes the first positional token.
function prescan(argv: string[]) {
  let root: string | undefined,
    file: string | undefined,
    noExtensions = false,
    first: string | undefined;
  const bools = ["json", "nested", "tui", "auto-ack", "allow-offline", "no-extensions"];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      first ??= argv[i + 1];
      break;
    }
    if (!x.startsWith("--")) {
      first ??= x;
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    const inline = rest.length ? rest.join("=") : undefined;
    if (k === "root") root = inline ?? argv[i + 1];
    else if (k === "profile") file = inline ?? argv[i + 1];
    else if (k === "no-extensions") noExtensions = true;
    if (inline === undefined && !bools.includes(k)) i++;
  }
  return { root, file, noExtensions, first };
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
  // Load-before-parse for standalone writers (design D9): prescan
  // argv for --root/--profile/--no-extensions, resolve credentials,
  // and load extensions here so parse() sees the loaded forms.
  // Managed front doors never load extension code: they parse with
  // the static catalogue (externals arrive via describe, task 5.5);
  // the daemon worker loads and enforces the writer settings.
  const pre = prescan(argv);
  const rootName = `agent-bus-ts-${process.getuid?.()}`,
    pinnedRoot = `/tmp/${rootName}`,
    defaultRoot = existsSync(pinnedRoot)
      ? realpathSync(pinnedRoot)
      : join(realpathSync("/tmp"), rootName);
  const p = resolve(
      pre.root ?? process.env["AGENT_BUS_TS_ROOT"] ?? defaultRoot,
    ),
    f = resolve(pre.file ?? fail("--profile required"));
  let loaded: Promise<unknown> | undefined;
  async function ensureLoaded() {
    loaded ??= pre.noExtensions
      ? loadKernelOnly()
      : loadExtensions("standalone");
    await loaded;
  }
  const local = ["init", "repair", "daemon", "mcp"].includes(pre.first ?? "");
  let preloaded: Profile | undefined;
  if (!local) {
    preloaded = credentials(p, f, entry, false);
    if (preloaded.mode === "standalone") await ensureLoaded();
  }
  const parsed = parse(argv),
    cmd = parsed.cmd,
    a = cmd.args,
    k = cmd.action;
  if (k === "init")
    return output({ code: 0, data: init(p, f, entry, a["mode"] ?? "") });
  const c = preloaded ?? credentials(p, f, entry, k === "repair");
  if (k === "repair") return output({ code: 0, data: repair(c) });
  if (k === "daemon.start") return daemon(c);
  if (k === "daemon.status")
    return output({
      code: 0,
      data: { mode: inspect(p).mode, root: c.root, informational: true },
    });
  // ensureLoaded() above is idempotent: standalone already loaded
  // before parse; the local actions (mcp) load lazily here.
  async function call(command: Command) {
    if (c.mode !== "managed") await ensureLoaded();
    validate(command);
    if (c.mode === "managed") return rpc(c, command);
    if (command.action === "wait")
      // Kernel wait (4.1), standalone: fresh store per snapshot (no DB
      // handle held while asleep), hint-dir events + 2 s backstop.
      return serviceWait(
        { token: c.token, root: c.root, cmd: command },
        (r) => {
          const store = open(p, c.root, false);
          try {
            return service(store, r);
          } finally {
            store.close();
          }
        },
        p + "/hints",
      );
    const store = open(p, c.root, false);
    try {
      return service(store, { token: c.token, root: c.root, cmd: command });
    } finally {
      store.close();
    }
  }
  if (k === "mcp") {
    check(c.kind === "session" || c.kind === "owner");
    if (c.mode !== "managed") await ensureLoaded();
    return mcp(call, c.kind);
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
