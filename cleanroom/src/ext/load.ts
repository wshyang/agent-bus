// Extension loader (design D5/D6, task 5.3). Discovers staged
// externals under the operator home ($AGENT_BUS_TS_HOME, default
// ~/.agent-bus-ts), applies settings.json builtin toggles and
// digest-pinned externals, checks manifests, loads factories under
// a staged registrar with a deadline, then installs and freezes
// the registry. Every failure skips only its extension (named in
// the load report); the kernel and builtins always load.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  check,
  digest,
  dirLock,
  fail,
  Fault,
  hash,
  id,
  json,
  modeOk,
  readScoped,
  uidOk,
} from "../common.ts";
import {
  defs as staticDefs,
  freezeRegistry,
  installRegistry,
  registry,
  type CommandDef,
} from "../registry.ts";
import {
  API_VERSION,
  type Capability,
  type ExtensionApi,
  type Factory,
  type Log,
  type Manifest,
  type NotifyEvent,
} from "./api.ts";
import { buildContext } from "./context.ts";
import {
  NOTIFY_EVENTS,
  classifyThen,
  observePromise,
  registerNotifyRaw,
} from "./events.ts";

// Deadline scope (M5-remainder, cooperative only): the timer
// applies only when it wins the Promise.race — it can fire only
// while the factory yields to the event loop, at which point
// `settled` refuses registration at the registration points. A
// factory that blocks without yielding is not preempted: the
// timer cannot fire, startup stalls, and it may still register
// after the deadline in wall-clock terms. The staged entry
// module import/eval above the race is NOT deadline-bounded
// (bounded instead by the staged file-size cap and local FS),
// and an async factory that outlives the deadline cannot be
// cancelled in-process — after the race rejects, its staged
// registrations are discarded and the orphaned promise's
// eventual rejection is observed by the race (no unhandled
// rejection).
export const LOAD_DEADLINE_MS = 5000;
const MAX_FILE_BYTES = 2_000_000;
const EXTERNAL_CAPABILITIES: readonly Capability[] = [
  "state.own",
  "mail.send",
  "mail.read",
  "peers.read",
];
const NOOP_LOG: Log = {
  info() {},
  warn() {},
  error() {},
};

export type LoadEntry = {
  name: string;
  kind: "builtin" | "external";
  state: "loaded" | "skipped" | "disabled";
  reason: string | undefined;
  apiVersion: number | undefined;
  digest: string | undefined;
  capabilities: readonly string[];
};
export type LoadReport = {
  entries: readonly LoadEntry[];
  commands: number;
};

const capability = z.enum([
  "state.own",
  "mail.send",
  "mail.read",
  "peers.read",
  "core.write",
  "events.gate",
  "view",
]);
const manifestSchema = z.strictObject({
  name: z
    .string()
    .max(96)
    .regex(/^[a-z][a-z0-9]*([.-][a-z0-9]+)*$/),
  version: z.string().min(1).max(64),
  apiVersion: z.int(),
  kind: z.enum(["builtin", "external"]),
  host: z.enum(["inproc", "worker"]),
  entry: z.string().min(1).max(256),
  requires: z.array(z.string().min(1).max(128)).max(32).optional(),
  capabilities: z.array(capability).max(16),
  files: z.record(z.string().min(1).max(256), digest),
});
type ManifestData = z.infer<typeof manifestSchema>;
const settingsSchema = z.strictObject({
  extensions: z.array(z.string().min(1).max(256)).max(1024),
});
const factorySchema = z.custom<Factory>(
  (v) => typeof v === "function",
  "default export must be a factory function",
);

function entry(
  name: string,
  kind: "builtin" | "external",
  state: LoadEntry["state"],
  reason?: string,
  apiVersion?: number,
  digestValue?: string,
  capabilities: readonly string[] = [],
): LoadEntry {
  return { name, kind, state, reason, apiVersion, digest: digestValue, capabilities };
}

function reasonOf(e: unknown): string {
  const s =
    e instanceof Error ? e.message : "extension failed to load";
  return s.slice(0, 200);
}

function safeDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return (
      st.isDirectory() &&
      uidOk(st.uid) &&
      modeOk(st.mode) &&
      realpathSync(path) === path
    );
  } catch {
    return false;
  }
}

const dataSchema = z.record(z.string(), z.json());

type Staged = {
  name: string;
  dir: string;
  pin: string;
  manifest: Manifest;
  requires: readonly string[];
};

function checkManifest(data: ManifestData): Manifest {
  check(data.kind === "external", "builtin kind outside the release tree");
  check(data.host === "inproc", "worker host reserved");
  check(
    data.apiVersion === API_VERSION,
    `apiVersion ${data.apiVersion} not implemented (kernel: ${API_VERSION})`,
  );
  check(!data.name.startsWith("builtin:"), "external name must not claim builtin");
  for (const cap of data.capabilities)
    check(
      EXTERNAL_CAPABILITIES.includes(cap),
      `builtin-only capability on external: ${cap}`,
    );
  check(!("extension.json" in data.files), "extension.json not in files");
  check(data.entry in data.files, "entry module not in files");
  for (const p of Object.keys(data.files))
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(p) && !p.includes(".."),
      `unsafe staged file path: ${p}`,
    );
  // Frozen loader-owned copies (task 5.3): api.manifest is handed
  // to the factory and the handler closure re-reads
  // s.manifest.capabilities at every dispatch, so aliasing the
  // parsed arrays would let a retained api reference push
  // undeclared capabilities (mail.send/state.own) into its own
  // op surface after load.
  return Object.freeze({
    name: data.name,
    version: data.version,
    apiVersion: API_VERSION,
    kind: data.kind,
    host: data.host,
    entry: data.entry,
    capabilities: Object.freeze([...data.capabilities]),
    files: Object.freeze({ ...data.files }),
    ...(data.requires ? { requires: Object.freeze([...data.requires]) } : {}),
  });
}

function readStaged(
  dir: string,
  pin: string,
): { manifest: Manifest; requires: readonly string[] } {
  check(safeDir(dir), "staged dir missing or unsafe");
  const raw = readScoped(join(dir, "extension.json"), MAX_FILE_BYTES).bytes;
  // The pin is the sha256 of the manifest bytes (the supervisor's
  // staging convention in bin/extensions.ts), rechecked every load.
  check(hash(raw) === pin, "digest mismatch");
  const jsonText: unknown = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(raw),
  );
  const data = manifestSchema.parse(jsonText);
  const manifest = checkManifest(data);
  const present = readdirSync(dir).sort();
  const expected = ["extension.json", ...Object.keys(manifest.files)].sort();
  check(
    JSON.stringify(present) === JSON.stringify(expected),
    "staged dir contents differ from manifest files",
  );
  for (const [p, want] of Object.entries(manifest.files)) {
    const st = lstatSync(join(dir, p));
    check(
      st.isFile() && uidOk(st.uid) && st.size <= MAX_FILE_BYTES,
      `unsafe staged file: ${p}`,
    );
    check(
      hash(readScoped(join(dir, p), MAX_FILE_BYTES).bytes) === want,
      `digest mismatch: ${p}`,
    );
  }
  return { manifest, requires: manifest.requires ?? [] };
}

async function loadExternal(
  s: Staged,
  mode: "standalone" | "managed",
  taken: Set<string>,
): Promise<{
  defs: CommandDef[];
  notify: {
    event: NotifyEvent;
    h: (p: Readonly<Record<string, unknown>>, log: Log) => void;
  }[];
}> {
  const mod: { default?: unknown } = await import(
    pathToFileURL(join(s.dir, s.manifest.entry)).href
  );
  const factory = factorySchema.parse(mod.default);
  const staged: CommandDef[] = [];
  const stagedNotify: {
    event: NotifyEvent;
    h: (p: Readonly<Record<string, unknown>>, log: Log) => void;
  }[] = [];
  const stagedActions = new Set<string>();
  let settled = false;
  const registerCommand: ExtensionApi["registerCommand"] = (def) => {
      check(!settled, `late registration refused: ${s.name}`);
      check(
        typeof def?.action === "string" &&
          def.action.startsWith(`${s.name}.`),
        `external action must be prefixed ${s.name}.`,
      );
      check(
        typeof def.args?.safeParse === "function",
        `command ${def.action} has no zod args schema`,
      );
      check(
        typeof def.handler === "function",
        `command ${def.action} has no handler`,
      );
      check(
        !taken.has(def.action) && !stagedActions.has(def.action),
        `duplicate action: ${def.action}`,
      );
      // Scope ceiling (ticket 40 / design D11, task 6.1): the
      // owner/session default is the external maximum. Adapter and
      // view grants stay kernel+builtin only, so a factory that
      // declares one widens the adapter/view principal set beyond
      // the approved catalogue and is refused at load (the whole
      // extension is skipped by the caller). Equal (owner/session
      // full) and narrower (read-form, subsets) pass.
      // Validate into, and publish, the same loader-owned frozen
      // snapshot: copying only validated owner/session grants
      // (other kinds / undefined dropped) means post-validation
      // mutation of the extension's def.scopes cannot widen the
      // dispatch grants service.ts trusts from the registry. The
      // snapshot is prototype-free (Object.create(null)): dispatch
      // and registry readers index scopes[kind] directly, so a
      // polluted Object.prototype.adapter/session would otherwise
      // manufacture a grant on a plain {} snapshot.
      const rawScopes = def.scopes;
      const snapshot: Partial<
        Record<"owner" | "session", "full" | "read-form">
      > = Object.create(null);
      if (rawScopes == null) {
        snapshot.owner = "full";
        snapshot.session = "full";
      }
      if (rawScopes != null) {
        for (const [kind, grant] of Object.entries(rawScopes)) {
          if (grant === undefined) continue;
          check(
            kind === "owner" || kind === "session",
            `external scope widening refused: ${def.action} declares ${kind} scope`,
          );
          check(
            grant === "full" || grant === "read-form",
            `external scope widening refused: ${def.action} declares invalid ${kind} grant`,
          );
          if (kind === "owner") snapshot.owner = grant;
          else snapshot.session = grant;
        }
      }
      const publishedScopes = Object.freeze(snapshot);
      // Tier2#4 load contract: an extension access classifier must
      // be total on {} args and return read/write. Discovery never
      // executes classifiers (freezeDef caches one load-time
      // classification, fail-closed), so a throwing callback is
      // rejected HERE as a contained per-package skip instead of
      // being left to down describe/status/tools-list later.
      if (typeof def.access === "function") {
        let classified: unknown;
        try {
          classified = def.access({});
        } catch {
          classified = undefined;
        }
        check(
          classified === "read" || classified === "write",
          `access classifier for ${def.action} must not throw on {} args and must return read/write`,
        );
      }
      // Externals stay off MCP (C1): mcp metadata on an external
      // def is refused at load, never published to tools/list.
      const mcpMeta: unknown = def.mcp;
      check(
        mcpMeta === undefined,
        `external def ${def.action} carries mcp metadata; externals stay off MCP`,
      );
      stagedActions.add(def.action);
      const extHandler = def.handler;
      staged.push({
        action: def.action,
        owner: s.name,
        args: def.args,
        positional: Object.freeze([...(def.positional ?? [])]),
        ...(def.flags ? { flags: Object.freeze([...def.flags]) } : {}),
        ...(def.internal ? { internal: Object.freeze([...def.internal]) } : {}),
        // HIGH3: omitted access defaults to write, never read — a
        // read-classified command runs outside the write txn and
        // its mutations would silently vanish (or worse, leak).
        access: def.access ?? "write",
        // Frozen snapshot (task 5.3), mirroring scopes: publishing
        // def.modes by reference let a retained def flip
        // modes.managed after load (permitsMode reads it live at
        // dispatch). A function-valued managed is preserved.
        modes: Object.freeze({
          standalone: def.modes?.standalone ?? true,
          managed: def.modes?.managed ?? true,
        }),
        scopes: publishedScopes,
        ...(def.mcp ? { mcp: Object.freeze({ ...def.mcp }) } : {}),
        ...(def.cli ? { cli: Object.freeze({ ...def.cli }) } : {}),
        handler: (c, args) => {
          // Args were validated by the kernel pipeline; parse again
          // here so the external handler sees its schema's output.
          // The handler context is the full task-5.6 builder: frozen
          // redacted snapshot, MailOps/OwnState/CoreOps over the
          // transaction draft (writes land in the draft directly;
          // no per-op effect log is built).
          const built = buildContext(c, {
            owner: s.name,
            mode,
            capabilities: s.manifest.capabilities,
            // Single-access (HIGH B): consume the classification
            // threaded on c.access by service(); never recompute
            // access here (stateful callbacks could escalate a
            // read context into write/SQL hint-pledge writes).
            write: c.access?.canWrite ?? false,
          });
          c.emitted = built.emitted;
          let r: unknown;
          try {
            try {
              r = extHandler(built.context, def.args.parse(args));
            } catch (e) {
              // Handler-throw naming (slice A, D6): a raw throw
              // becomes a NAMED extension fault (the tx rolls
              // back, nothing is stored; the original message
              // is not leaked). Kernel Faults — op refusals,
              // ctx.fail — keep their own semantics/code.
              if (e instanceof Fault) throw e;
              fail(`extension fault: ${s.name} handler threw`);
            }
          } finally {
            // Lifetime (sol-HIGH): the op context dies with the
            // invocation — sync throw, normal return, and refused
            // async return alike. Retained callbacks invoked
            // later hit the closed check in op() instead of
            // mutating the transaction draft post-return.
            built.close();
          }
          // A thenable counts as an extension fault (design D6):
          // refuse inside the transaction so nothing is stored.
          // A genuine Promise's rejection is observed first
          // (an orphaned rejection would kill the managed writer);
          // silently here — the refusal reply below is the fault
          // surface, stderr stays single-JSON. A synthetic
          // thenable is refused without invoking then.
          const cls = classifyThen(r);
          if (cls === "promise")
            observePromise(r, s.name, def.action, () => undefined);
          if (cls !== "none")
            fail(`extension fault: ${s.name} handler returned a promise`);
          // A rejected op rolls the whole transaction back (design
          // D3), even if the handler caught it and returned normally.
          if (built.failed !== null)
            fail(
              `extension fault: ${s.name} rejected op rolled back: ${built.failed}`,
            );
          return dataSchema.parse(r);
        },
      });
    };
  const on: ExtensionApi["on"] = (event, h) => {
    check(!settled, `late registration refused: ${s.name}`);
    check(typeof h === "function", "notify handler must be a function");
    check(
      NOTIFY_EVENTS.includes(event),
      `unknown notify event: ${event}`,
    );
    stagedNotify.push({
      event,
      h: (p, log) => Reflect.apply(h, undefined, [p, log]),
    });
  };
  const api: ExtensionApi = {
    manifest: s.manifest,
    mode,
    // Kernel zod instance, handed to factories (design D3).
    z,
    registerCommand,
    on,
    gate: () => {
      check(false, "gate is builtin-only: events.gate");
    },
    registerView: () => {
      check(false, "registerView is builtin-only in phase 1");
    },
    log: NOOP_LOG,
  };
  // Seal the handed-out surface (task 5.3): a retained api must
  // not be rewired (manifest/registerCommand swap) after load.
  Object.freeze(api);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => factory(api)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("load deadline exceeded")),
          LOAD_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
  }
  return { defs: staged, notify: stagedNotify };
}

function resolveHome(home: string | undefined): string {
  const h =
    home ?? process.env["AGENT_BUS_TS_HOME"] ?? join(homedir(), ".agent-bus-ts");
  try {
    return realpathSync(h);
  } catch {
    return h;
  }
}

async function doLoad(
  mode: "standalone" | "managed",
  home?: string,
): Promise<LoadReport> {
  const entries: LoadEntry[] = [];
  const kernelDefs = staticDefs.filter((d) => d.owner === "kernel");
  const builtinNames: string[] = [];
  const byBuiltin = new Map<string, CommandDef[]>();
  for (const d of staticDefs) {
    if (!d.owner.startsWith("builtin:")) continue;
    const n = d.owner.slice("builtin:".length);
    if (!byBuiltin.has(n)) {
      byBuiltin.set(n, []);
      builtinNames.push(n);
    }
    byBuiltin.get(n)?.push(d);
  }
  // builtin:views (ticket 31) and builtin:harness-{pi,claude,opencode,agy}
  // (tasks 6.2-6.6, D11) own no commands: they gate front-door dump
  // rendering and per-host harness features, so they register as known
  // builtins with empty def sets. Settings toggles apply as usual.
  for (const cmdless of [
    "views",
    "harness-pi",
    "harness-claude",
    "harness-opencode",
    "harness-agy",
  ]) {
    if (!byBuiltin.has(cmdless)) {
      byBuiltin.set(cmdless, []);
      builtinNames.push(cmdless);
    }
  }
  const enabledBuiltins = new Set(builtinNames);
  type ExtWant = { name: string; pin: string | undefined };
  const wants: ExtWant[] = [];
  const homeDir = resolveHome(home);
  if (existsSync(homeDir)) {
    if (!safeDir(homeDir)) {
      entries.push(
        entry("<home>", "external", "skipped", "extension home is not same-UID owner-only"),
      );
    } else {
      const settingsPath = join(homeDir, "settings.json");
      if (existsSync(settingsPath)) {
        try {
          const settings = settingsSchema.parse(json(settingsPath));
          for (const raw of settings.extensions) {
            const toggle = /^([+-])builtin:([a-z][a-z0-9-]*)$/.exec(raw);
            const pinned =
              /^([a-z][a-z0-9.-]*)@([0-9a-f]{64})$/.exec(raw);
            const plain = /^([a-z][a-z0-9.-]*)$/.exec(raw);
            if (toggle) {
              const n = toggle[2] ?? "";
              if (!byBuiltin.has(n)) {
                entries.push(
                  entry(`builtin:${n}`, "builtin", "skipped", `unknown builtin: ${n}`),
                );
              } else if (toggle[1] === "-") enabledBuiltins.delete(n);
              else enabledBuiltins.add(n);
            } else if (pinned) {
              wants.push({ name: pinned[1] ?? "", pin: pinned[2] });
            } else if (plain) {
              wants.push({ name: plain[1] ?? "", pin: undefined });
            } else {
              entries.push(
                entry(raw.slice(0, 128), "external", "skipped", "malformed settings entry"),
              );
            }
          }
        } catch (e) {
          entries.push(
            entry("<settings>", "external", "skipped", `settings unreadable: ${reasonOf(e)}`),
          );
        }
      }
    }
  }
  for (const n of builtinNames)
    entries.push(
      enabledBuiltins.has(n)
        ? entry(`builtin:${n}`, "builtin", "loaded")
        : entry(`builtin:${n}`, "builtin", "disabled", "disabled by settings"),
    );
  // C1 collision reservation: seed `taken` from EVERY static def
  // (kernel + every builtin, enabled or disabled by settings), so
  // an external can never shadow a disabled builtin's actions
  // (context.list after -builtin:context). Seeding only enabled
  // builtins left those names registrable by externals.
  const taken = new Set<string>();
  for (const d of kernelDefs) taken.add(d.action);
  for (const n of builtinNames)
    for (const d of byBuiltin.get(n) ?? []) taken.add(d.action);
  const satisfied = new Set<string>([
    ...[...enabledBuiltins].map((n) => `builtin:${n}`),
  ]);
  const stagedList: Staged[] = [];
  for (const w of wants) {
    if (w.pin === undefined) {
      entries.push(entry(w.name, "external", "skipped", "unpinned external"));
      continue;
    }
    try {
      const dir = join(homeDir, "extensions", w.name, w.pin);
      const { manifest, requires } = readStaged(dir, w.pin);
      check(manifest.name === w.name, "manifest name mismatch");
      stagedList.push({ name: w.name, dir, pin: w.pin, manifest, requires });
    } catch (e) {
      entries.push(
        entry(w.name, "external", "skipped", reasonOf(e), undefined, w.pin),
      );
    }
  }
  const externalDefs: CommandDef[] = [];
  const pending = [...stagedList];
  let progress = true;
  while (pending.length > 0 && progress) {
    progress = false;
    for (let i = 0; i < pending.length; i++) {
      const s = pending[i];
      if (!s) continue;
      if (!s.requires.every((r) => satisfied.has(r))) continue;
      pending.splice(i, 1);
      i--;
      progress = true;
      try {
        const loaded = await loadExternal(s, mode, taken);
        for (const d of loaded.defs) taken.add(d.action);
        externalDefs.push(...loaded.defs);
        for (const n of loaded.notify)
          registerNotifyRaw(s.name, n.event, n.h);
        satisfied.add(s.name);
        entries.push(
          entry(s.name, "external", "loaded", undefined, s.manifest.apiVersion, s.pin, [
            ...s.manifest.capabilities,
          ]),
        );
      } catch (e) {
        entries.push(
          entry(s.name, "external", "skipped", reasonOf(e), s.manifest.apiVersion, s.pin, [
            ...s.manifest.capabilities,
          ]),
        );
      }
    }
  }
  for (const s of pending) {
    const missing = s.requires.find((r) => !satisfied.has(r)) ?? "";
    entries.push(
      entry(
        s.name,
        "external",
        "skipped",
        `missing requirement: ${missing}`,
        s.manifest.apiVersion,
        s.pin,
        [...s.manifest.capabilities],
      ),
    );
  }
  const installed = [
    ...kernelDefs,
    ...builtinNames.flatMap((n) =>
      enabledBuiltins.has(n) ? (byBuiltin.get(n) ?? []) : [],
    ),
    ...externalDefs,
  ];
  installRegistry(installed);
  freezeRegistry();
  return { entries, commands: installed.length };
}

function doKernelOnly(): LoadReport {
  const kernelDefs = staticDefs.filter((d) => d.owner === "kernel");
  const builtinNames: string[] = [];
  for (const d of staticDefs)
    if (d.owner.startsWith("builtin:") && !builtinNames.includes(d.owner))
      builtinNames.push(d.owner);
  // Command-less builtins (see doLoad) are disabled here too.
  for (const cmdless of [
    "builtin:views",
    "builtin:harness-pi",
    "builtin:harness-claude",
    "builtin:harness-opencode",
    "builtin:harness-agy",
  ]) {
    if (!builtinNames.includes(cmdless)) builtinNames.push(cmdless);
  }
  installRegistry(kernelDefs);
  freezeRegistry();
  return {
    entries: builtinNames.map((n) =>
      entry(n, "builtin", "disabled", "--no-extensions: kernel only"),
    ),
    commands: kernelDefs.length,
  };
}

let current: Promise<LoadReport> | undefined;
let resolvedReport: LoadReport | undefined;
function tracked(p: Promise<LoadReport>): Promise<LoadReport> {
  return p.then((r) => {
    resolvedReport = r;
    return r;
  });
}

// Load status for the kernel read (task 5.4): the report of the load
// this writer process performed, once it has settled.
export function loadReport(): LoadReport | undefined {
  return resolvedReport;
}

export function loadExtensions(
  mode: "standalone" | "managed",
  home?: string,
): Promise<LoadReport> {
  current ??= tracked(
    doLoad(mode, home).catch((e: unknown) => ({
      entries: [
        entry("<loader>", "external", "skipped", `loader failed: ${reasonOf(e)}`),
      ],
      commands: registry.all().length,
    })),
  );
  return current;
}

// --no-extensions (front door, design D5): kernel defs only.
export function loadKernelOnly(): Promise<LoadReport> {
  current ??= tracked(
    Promise.resolve().then(() => {
      try {
        return doKernelOnly();
      } catch (e) {
        return {
          entries: [
            entry("<loader>", "external", "skipped", `loader failed: ${reasonOf(e)}`),
          ],
          commands: registry.all().length,
        };
      }
    }),
  );
  return current;
}

// Front-door operator group (task 5.4, design D7): local edits to the
// operator home only. These helpers read/validate manifests and
// settings; they never import or execute staged code.
export function extensionHome(): string {
  return resolveHome(undefined);
}

function homeWritable(home: string): void {
  try {
    const st = lstatSync(home);
    check(st.isDirectory() && uidOk(st.uid) && modeOk(st.mode), "extension home is not same-UID owner-only");
    return;
  } catch (e) {
    if (e instanceof Error && e.message === "extension home is not same-UID owner-only") throw e;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const st = lstatSync(home);
  check(st.isDirectory() && uidOk(st.uid) && modeOk(st.mode), "extension home is not same-UID owner-only");
}

export function readSettingsEntries(home: string): string[] {
  if (!existsSync(home)) return [];
  check(safeDir(home), "extension home is not same-UID owner-only");
  const settingsPath = join(home, "settings.json");
  if (!existsSync(settingsPath)) return [];
  return [...settingsSchema.parse(json(settingsPath)).extensions];
}

export function writeSettingsEntries(
  home: string,
  entries: readonly string[],
): void {
  homeWritable(home);
  const tmp = join(home, `settings.json.${id()}`);
  writeFileSync(tmp, JSON.stringify({ extensions: [...entries] }), {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, join(home, "settings.json"));
}

// Serialized settings read-modify-write (tier2#5): the whole
// read -> mutate -> write span runs under dirLock(home) (flock on
// the home dir fd; sibling `.lock` O_EXLOCK on macOS; unsupported elsewhere), reusing the
// storage root-lock discipline. Concurrent operator processes
// can no longer read the same old file and silently revert each
// other's unrelated pin changes. A throwing mutate writes nothing.
export function updateSettingsEntries(
  home: string,
  mutate: (entries: string[]) => string[],
): string[] {
  homeWritable(home);
  const release = dirLock(home, true);
  try {
    const next = mutate([...readSettingsEntries(home)]);
    writeSettingsEntries(home, next);
    return next;
  } finally {
    release();
  }
}

export type StagedInfo = {
  name: string;
  version: string;
  apiVersion: number;
  digest: string;
  capabilities: readonly string[];
  files: Readonly<Record<string, string>>;
  entry: string;
  requires: readonly string[];
};

// Validate a staged (or to-be-staged) external dir: manifest schema
// and checks, exact contents, file digests. The digest pin is the
// sha256 of the extension.json bytes, as at load.
export function inspectStagedDir(dir: string): StagedInfo {
  const st = lstatSync(dir);
  check(st.isDirectory() && uidOk(st.uid), "staged dir missing or unsafe");
  const raw = readScoped(join(dir, "extension.json"), MAX_FILE_BYTES).bytes;
  const pin = hash(raw);
  const jsonText: unknown = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(raw),
  );
  const manifest = checkManifest(manifestSchema.parse(jsonText));
  const present = readdirSync(dir).sort();
  const expected = ["extension.json", ...Object.keys(manifest.files)].sort();
  check(
    JSON.stringify(present) === JSON.stringify(expected),
    "staged dir contents differ from manifest files",
  );
  for (const [p, want] of Object.entries(manifest.files)) {
    const fst = lstatSync(join(dir, p));
    check(
      fst.isFile() && uidOk(fst.uid) && fst.size <= MAX_FILE_BYTES,
      `unsafe staged file: ${p}`,
    );
    check(
      hash(readScoped(join(dir, p), MAX_FILE_BYTES).bytes) === want,
      `digest mismatch: ${p}`,
    );
  }
  return {
    name: manifest.name,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    digest: pin,
    capabilities: manifest.capabilities,
    files: manifest.files,
    entry: manifest.entry,
    requires: manifest.requires ?? [],
  };
}

export function stagedPins(home: string, name: string): string[] {
  const base = join(home, "extensions", name);
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((p) => digest.safeParse(p).success)
    .sort();
}

export function stagedExternals(
  home: string,
): { name: string; digest: string }[] {
  const base = join(home, "extensions");
  if (!existsSync(base)) return [];
  const out: { name: string; digest: string }[] = [];
  for (const name of readdirSync(base).sort())
    for (const pin of stagedPins(home, name)) out.push({ name, digest: pin });
  return out;
}

// Copy a validated source dir into the operator home at its digest
// pin (0500 dir, 0400 files), refusing to overwrite an existing pin.
export function stageExternal(
  source: string,
  home: string,
): { name: string; digest: string; path: string } {
  const info = inspectStagedDir(source);
  homeWritable(home);
  const base = join(home, "extensions", info.name);
  if (!existsSync(base)) mkdirSync(base, { recursive: true, mode: 0o700 });
  const dest = join(base, info.digest);
  check(!existsSync(dest), "already staged at digest");
  const tmp = join(base, `.tmp-${id()}`);
  mkdirSync(tmp, { mode: 0o700 });
  try {
    writeFileSync(
      join(tmp, "extension.json"),
      readScoped(join(source, "extension.json"), MAX_FILE_BYTES).bytes,
      { mode: 0o400, flag: "wx" },
    );
    for (const p of Object.keys(info.files))
      writeFileSync(join(tmp, p), readScoped(join(source, p), MAX_FILE_BYTES).bytes, {
        mode: 0o400,
        flag: "wx",
      });
    check(inspectStagedDir(tmp).digest === info.digest, "digest mismatch");
    chmodSync(tmp, 0o500);
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return { name: info.name, digest: info.digest, path: dest };
}
