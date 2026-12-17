#!/usr/bin/env node
import { join, resolve, dirname, basename } from "node:path";
import { realpathSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BOOL_FLAGS, parse, forms, validate } from "../src/commands.ts";
import {
  allowUnpinned,
  check,
  command,
  fail,
  error,
  id,
  key,
  save,
  hash,
  num,
  type Profile,
  type Command,
  type Reply,
  type Data,
} from "../src/common.ts";
import { credentials, init, open, repair, inspect } from "../src/storage.ts";
import { service, serviceWait } from "../src/service.ts";
import { dumpFrame } from "../src/views/dump.ts";
import { daemon, rpc } from "../src/wire.ts";
import { mcp } from "../src/mcp.ts";
import { recoveryActions } from "../src/identity.ts";
import { describedCatalogue, mapArgv } from "../src/describe.ts";
import {
  extensionHome,
  inspectStagedDir,
  loadExtensions,
  loadKernelOnly,
  loadReport,
  readSettingsEntries,
  stageExternal,
  stagedExternals,
  stagedPins,
  updateSettingsEntries,
} from "../src/ext/load.ts";
process.umask(0o077);
const entry = realpathSync(fileURLToPath(import.meta.url));
function output(r: Reply) {
  (r.code ? process.stderr : process.stdout).write(
    JSON.stringify(r.data) + "\n",
  );
  process.exitCode = r.code;
}
// Front-door operator group (task 5.4, design D7): local commands
// editing only $AGENT_BUS_TS_HOME. Not registry actions, so no RPC,
// MCP or supervisor path reaches them; bin/bus.ts gates them to
// owner-kind profiles before this runs. Staged code is validated
// (manifest/digests), never imported or executed here.
const EXT_NOTE =
  "Standalone: takes effect on next invocation. Managed: takes effect at next daemon start (new daemon generation); the running daemon keeps its loaded catalogue.";
function extensionsGroup(k: string, a: Record<string, string>): Data {
  const home = extensionHome();
  if (k === "extensions.list") {
    const entries = readSettingsEntries(home).map((raw) => {
      const toggle = /^([+-])builtin:([a-z][a-z0-9-]*)$/.exec(raw);
      if (toggle)
        return {
          entry: raw,
          name: `builtin:${toggle[2]}`,
          kind: "builtin",
          enabled: toggle[1] === "+",
        };
      const pinned = /^([a-z][a-z0-9.-]*)@([0-9a-f]{64})$/.exec(raw);
      if (pinned)
        return {
          entry: raw,
          name: pinned[1] ?? "",
          kind: "external",
          digest: pinned[2] ?? "",
          enabled: true,
        };
      if (/^[a-z][a-z0-9.-]*$/.test(raw))
        return { entry: raw, name: raw, kind: "external", enabled: true, pinned: false };
      return { entry: raw.slice(0, 128), error: "malformed settings entry" };
    });
    return { home, entries, staged: stagedExternals(home) };
  }
  if (k === "extensions.inspect") {
    check(a["path"], "path required");
    const info = inspectStagedDir(a["path"] ?? "");
    return {
      path: a["path"],
      name: info.name,
      version: info.version,
      apiVersion: info.apiVersion,
      digest: info.digest,
      entry: info.entry,
      requires: [...info.requires],
      capabilities: [...info.capabilities],
      files: info.files,
      warning:
        "Trusted local code only. Runs inside the bus writer with your user's permissions. No isolation.",
    };
  }
  if (k === "extensions.stage") {
    check(a["path"], "path required");
    const r = stageExternal(a["path"] ?? "", home);
    return { name: r.name, digest: r.digest, path: r.path };
  }
  // enable | disable <target>: builtin:<name> or <name>[@<sha256>];
  // external enable requires the pin (see below).
  const target = a["target"] ?? "";
  const enabled = k === "extensions.enable";
  // Tier2#5: entire settings RMW serialized under dirLock(home)
  // via updateSettingsEntries — no silent revert of unrelated
  // concurrent pin changes. Checks that throw write nothing.
  let out: Data | undefined;
  updateSettingsEntries(home, (entries) => {
    const builtin = /^builtin:([a-z][a-z0-9-]*)$/.exec(target);
    if (builtin) {
      const name = `builtin:${builtin[1]}`;
      const kept = entries.filter(
        (e) => e !== `+${name}` && e !== `-${name}`,
      );
      kept.push(`${enabled ? "+" : "-"}${name}`);
      out = { name, kind: "builtin", enabled, changed: kept.length !== entries.length || kept.some((e, i) => entries[i] !== e), note: EXT_NOTE };
      return kept;
    }
    const pinned = /^([a-z][a-z0-9.-]*)@([0-9a-f]{64})$/.exec(target);
    const plain = /^([a-z][a-z0-9.-]*)$/.exec(target);
    check(pinned || plain, "invalid extension target");
    const name = (pinned ?? plain)?.[1] ?? "";
    const isForName = (e: string) =>
      e === name || e.startsWith(`${name}@`);
    if (!enabled) {
      const kept = entries.filter((e) => !isForName(e));
      out = { name, kind: "external", enabled, changed: kept.length !== entries.length, note: EXT_NOTE };
      return kept;
    }
    // Slice 38: enabling an external requires the operator to pass the
    // exact staged digest, name@<sha256> (printed by stage/inspect).
    // No auto-pick of a staged pin, and a pin that is not a staged
    // digest for this name is refused — fail closed in both cases.
    check(
      pinned,
      "pin required: enable with name@<sha256> (digest from extensions stage/inspect output)",
    );
    const pin = pinned?.[2] ?? "";
    check(
      stagedPins(home, name).includes(pin),
      "pin not staged: stage the extension first, then enable name@<sha256>",
    );
    const kept = entries.filter((e) => !isForName(e));
    kept.push(`${name}@${pin}`);
    out = { name, kind: "external", enabled, digest: pin, changed: true, note: EXT_NOTE };
    return kept;
  });
  check(out, "settings update failed");
  return out;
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
    // Env fallback (argv wins): AGENT_BUS_NO_EXTENSIONS=1 loads kernel only.
    noExtensions = process.env["AGENT_BUS_NO_EXTENSIONS"] === "1",
    first: string | undefined,
    second: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      first ??= argv[i + 1];
      second ??= argv[i + 2];
      break;
    }
    if (!x.startsWith("--")) {
      first ??= x;
      second ??= x;
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    const inline = rest.length ? rest.join("=") : undefined;
    // R12 mirror: a dash-leading separate token is NOT consumed
    // as a value (parse() refuses it as missing); inline unchanged.
    const dashValue = (s: string | undefined) =>
      s !== undefined && s.startsWith("-") && s.length > 1;
    if (k === "root") root = inline ?? (dashValue(argv[i + 1]) ? undefined : argv[i + 1]);
    else if (k === "profile") file = inline ?? (dashValue(argv[i + 1]) ? undefined : argv[i + 1]);
    else if (k === "no-extensions") noExtensions = true;
    if (inline === undefined && !BOOL_FLAGS.includes(k) && !dashValue(argv[i + 1])) i++;
  }
  return { root, file, noExtensions, first, second };
}
function canonicalRoot(p: string) {
  if (existsSync(p)) return realpathSync(p);
  const d = dirname(p);
  return existsSync(d) ? join(realpathSync(d), basename(p)) : p;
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
      (process.platform === "linux" && process.version === "v24.22.3") ||
      (process.platform === "darwin" &&
        process.arch === "arm64" &&
        process.version === "v24.23.0"),
    "requires pinned Linux Node 24.22.3 or macOS arm64 Node 24.23.0 (or AIRLOCK_ALLOW_UNPINNED_RUNTIME=1)",
  );
  // Load-before-parse for standalone writers (design D9): prescan
  // argv for --root/--profile/--no-extensions, resolve credentials,
  // and load extensions here so parse() sees the loaded forms.
  // Managed front doors never load extension code: they query the
  // writer catalogue via `describe` fail-closed and parse against
  // it (task F2/H3); the daemon worker loads and enforces the
  // writer settings.
  const pre = prescan(argv);
  const rootName = `agent-bus-ts-${process.getuid?.()}`,
    pinnedRoot = `/tmp/${rootName}`,
    defaultRoot = existsSync(pinnedRoot)
      ? realpathSync(pinnedRoot)
      : join(realpathSync("/tmp"), rootName);
  // Ticket 34: canonicalize the caller-spelled root by realpath
  // when it (or its parent) already exists, so symlink spellings
  // (/tmp vs /private/tmp) collapse to the one canonical path
  // before any validation or profile binding. The dev:inode
  // binding itself lives in credentials(); here we only stop
  // spelling-only differences from reaching the checks.
  const spelled = resolve(
      pre.root ?? process.env["AGENT_BUS_TS_ROOT"] ?? defaultRoot,
    ),
    p = canonicalRoot(spelled),
    f = resolve(pre.file ?? fail("--profile required"));
  let loaded: Promise<unknown> | undefined;
  async function ensureLoaded() {
    loaded ??= pre.noExtensions
      ? loadKernelOnly()
      : loadExtensions("standalone");
    await loaded;
  }
  const local = ["init", "repair", "daemon", "mcp"].includes(pre.first ?? "");
  // Tier1b#3: the local extensions front-door group
  // (list/inspect/stage/enable/disable) reads/writes staged files
  // and settings only — staged code is never imported or executed
  // for it (invariant above). extensions.status is the group's
  // one kernel read and still loads factories.
  const extLocal = pre.first === "extensions" && pre.second !== "status";
  let preloaded: Profile | undefined;
  if (!local) {
    preloaded = credentials(p, f, entry, false);
    if (preloaded.mode === "standalone" && !extLocal) await ensureLoaded();
  }
  let describedCmd: Command | undefined;
  let describedBuiltins: string[] | undefined;
  let parsed: ReturnType<typeof parse>;
  // Managed relay (task F2/H3): parse against the writer catalogue
  // queried via `describe`, fail-closed. The static catalogue is
  // never trusted for a managed writer, so an action the writer did
  // not load (e.g. a builtin disabled in its settings) cannot parse
  // here. The local front-door extensions group (list/inspect/
  // stage/enable/disable) keeps the static parse; its one kernel
  // read, `extensions status`, goes through the queried catalogue.
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!x.startsWith("--")) {
      words.push(x);
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    if (!rest.length && !BOOL_FLAGS.includes(k)) i++;
  }
  // Fix-A recovery: heartbeat/send/post/reply parse on the fixed static contract without describe (describe-liveness would refuse a zero-start/expired caller before backfill); daemon still enforces enabled catalogue + scope.
  if (
    preloaded?.mode === "managed" &&
    !(pre.first === "extensions" && words[1] !== "status") &&
    !((preloaded.kind === "session" || preloaded.kind === "adapter") &&
      recoveryActions.includes(words[0] ?? ""))
  ) {
    const r = await rpc(
      preloaded,
      command.parse({ action: "describe", op: id(), args: {} }),
    );
    // Fail-closed without remapping the wire error: an unavailable
    // daemon surfaces as its own reply (code 1), as before F2.
    if (r.code) return output(r);
    const described = describedCatalogue.parse(r.data);
    describedBuiltins = described.builtins;
    const mapped = mapArgv(argv, described.actions);
    check(mapped, "unknown command");
    describedCmd = mapped.cmd;
    parsed = mapped;
  } else {
    parsed = parse(argv);
  }
  const cmd = parsed.cmd,
    a = cmd.args,
    k = cmd.action;
  if (k === "init")
    return output({ code: 0, data: init(p, f, entry, a["mode"] ?? "") });
  const c = preloaded ?? credentials(p, f, entry, k === "repair");
  if (k === "repair") return output({ code: 0, data: repair(c) });
  if (k === "daemon.start") return daemon(c, pre.noExtensions);
  if (k === "daemon.status")
    return output({
      code: 0,
      data: { mode: inspect(p).mode, root: c.root, informational: true },
    });
  if (k.startsWith("extensions.") && k !== "extensions.status")
    // Front-door operator group (task 5.4): owner-kind profiles only;
    // handled locally in both modes, never routed to call()/RPC.
    return output({
      code: 0,
      data: (() => {
        check(c.kind === "owner", "operator required");
        return extensionsGroup(k, a);
      })(),
    });
  // ensureLoaded() above is idempotent: standalone already loaded
  // before parse; the local actions (mcp) load lazily here.
  async function call(command: Command) {
    if (c.mode !== "managed") await ensureLoaded();
    // Describe-mapped externals validate daemon-side against the
    // loaded registry; static validation would refuse them here.
    if (command !== describedCmd) validate(command);
    if (c.mode === "managed") return rpc(c, command);
    if (command.action === "wait")
      // Kernel wait (4.1), standalone: fresh store per snapshot (no DB
      // handle held while asleep), hint-dir events + 2 s backstop.
      return serviceWait(
        { token: c.token, root: c.root, cmd: command },
        (r, confirm) => {
          const store = open(p, c.root, false);
          try {
            return service(
              store,
              r,
              undefined,
              undefined,
              undefined,
              undefined,
              confirm ? { confirmWait: confirm } : undefined,
            );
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
    ].includes(k) &&
    // File-backed pack creates (task 5.9) carry no body: do not
    // inject an empty stdin body that would fail validation.
    !(k === "context.create" && a["files"] !== undefined)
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
  if (k === "board" && (dim || a["tui"])) {
    // One-shot dump-frame (7.3): renderFrame over the per-view read
    // set through the normal front door (standalone service or
    // managed RPC via call()); read-only, `wait` never issued.
    // --tui alone is the 80x24 board snapshot.
    // builtin:views gate: dump rendering is that builtin's
    // capability (it owns no commands), so `-builtin:views`
    // refuses dump/TUI while plain board reads keep working.
    // Standalone reads this process's load report; managed reads
    // the daemon writer's enabled list captured from `describe`.
    const viewsOn =
      c.mode === "managed"
        ? (describedBuiltins ?? []).includes("builtin:views")
        : (loadReport()?.entries.some(
            (e) => e.name === "builtin:views" && e.state === "loaded",
          ) ?? false);
    check(viewsOn, "builtin:views disabled");
    // R13: leading "+" per dimension accepted (num() applies the same rule).
    check(!dim || /^\+?\d+x\+?\d+$/.test(dim), "invalid dimensions");
    const [w, h] = (dim ?? "80x24").split("x");
    const frame = await dumpFrame(
      call,
      a["view"] ?? "board",
      num(w, 240, 20),
      num(h, 100, 4),
      () => Date.now(),
      undefined,
      { offset: a["offset"], limit: a["limit"] },
    );
    process.stdout.write(frame + "\n");
    return;
  }
  const r = await call(cmd);
  if (!r.code && issued && parsed.out) save(parsed.out, issued);
  output(r);
}
run().catch((e: unknown) => output(error(e)));
