import { z } from "zod";
import { check, command, id, name, type Command } from "./common.ts";
import { BOOL_FLAGS } from "./commands.ts";
import { registry, type Kind } from "./registry.ts";

// Kernel `describe` surface (task 5.5, design D9; task F2/H3):
// managed front doors never load extension code. They query the
// writer's scope-filtered catalogue (caller's kind) via `describe`
// fail-closed and map argv from it for first-party and external
// actions alike; standalone writers load extensions in-process and
// parse the loaded catalogue. The daemon still validates every
// command against its loaded registry.
export type Described = {
  action: string;
  positional: string[];
  flags: string[];
  access: "read" | "write";
  tool?: string | undefined;
};
export const describedCatalogue = z.strictObject({
  // Enabled builtin names ("builtin:<name>") in the writer's
  // loaded catalogue. Command-less builtins (builtin:views) have
  // no action entry, so the front-door dump gate reads this list;
  // absent on pre-toggle writers, where the gate fails closed.
  builtins: z.array(z.string()).optional(),
  actions: z.array(
    z.strictObject({
      action: z.string(),
      positional: z.array(z.string()),
      flags: z.array(z.string()),
      access: z.enum(["read", "write"]),
      tool: z.string().optional(),
    }),
  ),
});
export function catalogueFor(kind: Kind): Described[] {
  return registry
    .all()
    .filter((d) => d.scopes[kind] !== undefined)
    .map((d) => ({
      action: d.action,
      positional: [...d.positional],
      flags: [...(d.flags ?? [])],
      // Tier2#4: cached load-time classification; discovery never
      // executes access callbacks.
      access: registry.discoveryAccess(d),
      ...(d.mcp
        ? { tool: d.mcp.tool ?? d.action.replaceAll(".", "_") }
        : {}),
    }));
}
// True when the static catalogue cannot parse this action. Retained
// for tests of static-catalogue membership; the managed relay asks
// the writer via `describe` before parsing regardless (F2/H3).
export function needsDescribe(action: string) {
  return registry.get(action) === undefined;
}
// Valueless flags in pass 1 also include bool flags declared by
// catalogue (external) defs, so a leading external flag cannot eat
// the action token (task 1.3 S2); pass 2 honors the resolved def.
export function mapArgv(
  argv: string[],
  catalogue: readonly Described[],
): {
  root: string | undefined;
  file: string | undefined;
  out: string | undefined;
  noExtensions: boolean;
  cmd: Command;
} | undefined {
  // Pass 1: leading positionals (action tokens), skipping flag values.
  const leadBools = new Set([
    ...BOOL_FLAGS,
    ...catalogue.flatMap((d) => d.flags),
  ]);
  const lead: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      lead.push(...argv.slice(i + 1));
      break;
    }
    if (!x.startsWith("--")) {
      lead.push(x);
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    if (!rest.length && !leadBools.has(k)) i++;
  }
  const first = lead[0],
    second = lead[1];
  if (!first) return undefined;
  const candidates = [
    ...(second ? [`${first}.${second}`] : []),
    first,
  ];
  const def = catalogue.find((d) => candidates.includes(d.action));
  if (!def) return undefined;
  const consumed = candidates[0] === def.action && second ? 2 : 1;
  // Pass 2: full scan with the resolved def's boolean flags.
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
    let v: string | undefined;
    if (rest.length) v = rest.join("=");
    else if (BOOL_FLAGS.includes(k)) v = "true";
    else if (def.flags.includes(k)) v = "true";
    else v = argv[++i];
    check(v, "missing option");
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
  for (const k of Object.keys(opts))
    check(
      def.positional.includes(k) || def.flags.includes(k),
      "unsupported flag " + k,
    );
  for (const v of pos.slice(consumed)) {
    const field = def.positional.find((f) => !Object.hasOwn(opts, f));
    check(field, "unexpected argument");
    opts[field ?? ""] = v;
  }
  return {
    root,
    file,
    out,
    noExtensions,
    cmd: command.parse({ action: def.action, op, args: opts }),
  };
}
