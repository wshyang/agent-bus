import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { lab, ready } from "./util.ts";
import { registry } from "../src/registry.ts";
import { BUILTIN_CAPABILITIES } from "../src/ext/context.ts";

// Task 8.1 operationalization (S1, coordinator decision): the literal
// reading — rerun the FULL suite under AIRLOCK_TEST_NO_EXTENSIONS=1 —
// is rejected as by-construction red, because managed/standalone
// scenarios assert that builtin and fixture extensions LOAD; under
// kernel-only they fail on missing load entries (empirically:
// ext-fixtures "managed mode" dies with "no load entry for
// ext-factory-throw"). This runner instead verifies the intent of
// tasks.md 8.1 clauses B+D directly: with extensions disabled
// (--no-extensions argv injection via the util.ts harness knob, plus
// the AGENT_BUS_NO_EXTENSIONS=1 env path), every registry action is
// either served (kernel actions: success or an ordinary
// validation/auth refusal, or a clean unsupported refusal where the
// def is mode-scoped out) or refused CLEANLY as unsupported (builtin
// actions) — stable refusal shape per mode, never a crash, never
// "outcome unknown". The escape-hatch count is re-asserted 0.
process.env["AIRLOCK_TEST_NO_EXTENSIONS"] = "1";

const UNSUPPORTED: Record<"standalone" | "managed", string> = {
  standalone: "unsupported operation or disabled profile",
  managed: "unknown command",
};

type Reply = {
  status: number | null;
  error?: string | undefined;
  crashed: boolean;
};

function rawCall(argv: string[], envExtra?: Record<string, string>): Reply {
  const r = spawnSync(process.execPath, argv, {
    encoding: "utf8",
    timeout: 20000,
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
  });
  if (r.status === 0) return { status: 0, crashed: false };
  let error: string | undefined;
  try {
    const parsed: unknown = JSON.parse(r.stderr ?? "");
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof parsed.error === "string"
    )
      error = parsed.error;
  } catch {
    // Non-JSON stderr is itself an unclean refusal shape.
  }
  return {
    status: r.status,
    error,
    crashed: r.status === null || error === undefined,
  };
}

const argvFor = (action: string): string[] => [
  ...action.split("."),
  ...(action === "wait" ? ["--timeout", "1"] : []),
];

function classify(
  violations: string[],
  leg: string,
  mode: "standalone" | "managed",
  action: string,
  owner: string,
  modeScopedOut: boolean,
  reply: Reply,
) {
  const where = `${leg} ${action} (${owner})`;
  if (reply.crashed) {
    violations.push(`${where}: CRASH/timeout/non-JSON refusal status=${reply.status}`);
    return;
  }
  if (reply.error === "outcome unknown") {
    violations.push(`${where}: outcome unknown`);
    return;
  }
  const unsupported = reply.error === UNSUPPORTED[mode];
  if (owner.startsWith("builtin:")) {
    if (!unsupported)
      violations.push(
        `${where}: builtin action NOT refused under kernel-only (status=${reply.status} error=${reply.error ?? "ok"})`,
      );
    return;
  }
  // Kernel action: success or ordinary refusal is fine; an
  // unsupported refusal is fine only when the def is mode-scoped out.
  if (unsupported && !modeScopedOut)
    violations.push(`${where}: kernel action refused as unsupported in ${mode}`);
}

function modeScopedOut(
  def: ReturnType<typeof registry.all>[number],
  mode: "standalone" | "managed",
): boolean {
  return mode === "standalone"
    ? !def.modes.standalone
    : def.modes.managed === false;
}

function runLeg(
  violations: string[],
  leg: string,
  mode: "standalone" | "managed",
  argsOf: (def: ReturnType<typeof registry.all>[number]) => string[],
  envExtra?: Record<string, string>,
) {
  for (const def of registry.all()) {
    assert.ok(
      def.owner === "kernel" || def.owner.startsWith("builtin:"),
      `static registry owner must be kernel/builtin, got ${def.owner} for ${def.action}`,
    );
    classify(
      violations,
      leg,
      mode,
      def.action,
      def.owner,
      modeScopedOut(def, mode),
      rawCall(argsOf(def), envExtra),
    );
  }
}

test("catalogue non-vacuous: 83 defs = 32 kernel / 51 builtin (task 8.1 + delivery.monitor)", () => {
  const defs = registry.all();
  assert.equal(defs.length, 83);
  assert.equal(defs.filter((d) => d.owner === "kernel").length, 32);
  assert.equal(
    defs.filter((d) => d.owner.startsWith("builtin:")).length,
    51,
  );
});

test("kernel-only inventory: standalone leg (argv-injected --no-extensions)", () => {
  const violations: string[] = [];
  const L = lab("standalone");
  runLeg(violations, "standalone", "standalone", (def) => [
    ...L.args("op", ...argvFor(def.action)),
  ]);
  assert.deepEqual(violations, []);
});

test("kernel-only inventory: managed leg (daemon --no-extensions)", async (t) => {
  const violations: string[] = [];
  const M = lab("managed");
  const d = M.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  runLeg(violations, "managed", "managed", (def) => [
    ...M.args("op", ...argvFor(def.action)),
  ]);
  assert.deepEqual(violations, []);
});

test("kernel-only inventory: standalone env path (AGENT_BUS_NO_EXTENSIONS=1)", () => {
  const violations: string[] = [];
  const saved = process.env["AIRLOCK_TEST_NO_EXTENSIONS"];
  delete process.env["AIRLOCK_TEST_NO_EXTENSIONS"];
  try {
    const L = lab("standalone");
    runLeg(
      violations,
      "standalone-env",
      "standalone",
      (def) => [...L.args("op", ...argvFor(def.action))],
      { AGENT_BUS_NO_EXTENSIONS: "1" },
    );
  } finally {
    if (saved !== undefined) process.env["AIRLOCK_TEST_NO_EXTENSIONS"] = saved;
  }
  assert.deepEqual(violations, []);
});

test("escape-hatch count remains 0 under the kernel-only surface (task 8.1)", () => {
  for (const owner of Object.keys(BUILTIN_CAPABILITIES))
    assert.ok(!/privileged/i.test(owner), owner);
  const root = new URL("../src/", import.meta.url);
  const walk = (dir: URL, prefix = ""): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const rel = prefix + e.name;
      return e.isDirectory()
        ? walk(new URL(e.name + "/", dir), rel + "/")
        : e.name.endsWith(".ts")
          ? [rel]
          : [];
    });
  const offenders: string[] = [];
  for (const name of walk(root))
    if (/privileged/i.test(readFileSync(new URL(name, root), "utf8")))
      offenders.push(name);
  assert.deepEqual(offenders, []);
});
