import { check, fail, id, name, command, type Command } from "./common.ts";
import { onRegistryInstall, registry } from "./registry.ts";

// Derived from the command registry (checkpoint 1, task 1.3). The literals
// these replaced are frozen in tests/registry-snapshot.test.ts; importers
// (bin/bus.ts, src/service.ts, tests) are unchanged. The extension
// loader (task 5.3) installs a settings-filtered registry once per
// writer process; these snapshots refresh in place via the hook so
// importers keep the same object identities.
export const forms: Record<string, string> = registry.forms();
const liveReads = new Set(registry.reads());
export const reads: ReadonlySet<string> = liveReads;
// Single source for valueless boolean options (task 1.3): the registry
// bool flags plus the parse()-consumed front-door flags json /
// no-extensions. bin/bus.ts and src/describe.ts import this list
// instead of keeping copies; tests/bool-flags.test.ts pins it exactly
// to derived registry.flags ∪ {json, no-extensions}.
export const BOOL_FLAGS: readonly string[] = [
  "json",
  "nested",
  "tui",
  "auto-ack",
  "allow-offline",
  "force",
  "no-extensions",
];
export function validate(cmd: Command) {
  const { action, args } = cmd;
  const def = registry.get(action);
  if (!def) fail("unsupported operation or disabled profile");
  const parsed = def.args.safeParse(args);
  if (parsed.success) return cmd;
  // Schema refused: reproduce the legacy message for the first bad entry.
  for (const [k, v] of Object.entries(args)) {
    check(def.positional.includes(k) && v, "unsupported or missing option " + k);
    if (def.flags?.includes(k)) check(v === "true", "invalid boolean");
  }
  // Legacy checks passed but the schema still refused (a length bound
  // such as name>128 / summary>2048): fail on the schema's first bad
  // key so validate() can never accept what the schema rejects.
  const key = parsed.error.issues[0]?.path[0];
  fail(
    "unsupported or missing option " +
      (typeof key === "string" ? key : Object.keys(args)[0]),
  );
}
// Dotted-action prefixes, plus the front-door-only daemon group (its
// commands stay in parse's local table below, not in the registry).
const groups = new Set([
  "daemon",
  ...registry
    .all()
    .filter((d) => d.action.includes("."))
    .map((d) => d.action.split(".")[0] ?? ""),
]);
onRegistryInstall(() => {
  const next = registry.forms();
  for (const k of Object.keys(forms)) delete forms[k];
  Object.assign(forms, next);
  liveReads.clear();
  for (const r of registry.reads()) liveReads.add(r);
  groups.clear();
  groups.add("daemon");
  for (const d of registry.all())
    if (d.action.includes(".")) groups.add(d.action.split(".")[0] ?? "");
});
export function parse(argv: string[]) {
  const opts: Record<string, string> = {},
    pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!x.startsWith("--")) {
      pos.push(x);
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    name.parse(k);
    check(!Object.hasOwn(opts, k), "duplicate option");
    const flag = BOOL_FLAGS.includes(k);
    const v = rest.length ? rest.join("=") : flag ? "true" : argv[++i];
    check(v && (!flag || v === "true"), "missing option");
    // R12 (P5 orig-wins, strict): a separate-token option value
    // may not be dash-leading -- `--flag --other` is a missing
    // value, not a value of "--other". Inline `--flag=-x` form
    // unchanged; no negative-number exception (option values only).
    if (!rest.length && !flag)
      check(!(v.startsWith("-") && v.length > 1), "missing option");
    opts[k] = v;
  }
  function take(k: string) {
    const v = opts[k];
    delete opts[k];
    return v;
  }
  const root = take("root"),
    file = take("profile"),
    out = take("out"),
    op = take("op") ?? id();
  take("json");
  const noExtensions = take("no-extensions") === "true";
  let action = pos.shift() ?? fail("command required");
  if (groups.has(action))
    action += "." + (pos.shift() ?? fail("subcommand required"));
  if (action === "wait") opts["timeout"] ??= "30";
  const local: Record<string, string> = {
    init: "mode",
    repair: "",
    "daemon.start": "",
    "daemon.status": "",
    mcp: "",
    wait: "timeout parent",
    // Front-door operator group (task 5.4): local commands handled in
    // bin/bus.ts, not registry actions. extensions.status stays a
    // registry (kernel read) command resolved via forms below.
    "extensions.list": "",
    "extensions.inspect": "path",
    "extensions.stage": "path",
    "extensions.enable": "target",
    "extensions.disable": "target",
  };
  const fields =
    (Object.hasOwn(local, action)
      ? local[action]
      : Object.hasOwn(forms, action)
        ? forms[action]
        : fail("unsupported operation or disabled profile")
    )?.split(" ") ?? [];
  // Internal fields (def.internal, today tokenHash/proofHash) are
  // never CLI flags or positional fills — mirror managed mapArgv.
  const internal = new Set([
    ...(registry.get(action)?.internal ?? []),
    "tokenHash",
    "proofHash",
  ]);
  for (const v of pos) {
    const field = fields.find(
      (k) => k && !internal.has(k) && !Object.hasOwn(opts, k),
    );
    check(field, "unexpected argument");
    opts[field] = v;
  }
  for (const k of Object.keys(opts))
    check(fields.includes(k) && !internal.has(k), "unsupported flag " + k);
  return {
    root,
    file,
    out,
    noExtensions,
    cmd: command.parse({ action, op, args: opts }),
  };
}
