import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registry } from "../src/registry.ts";
import { BUILTIN_CAPABILITIES } from "../src/ext/context.ts";

// Task 5.8 verify (inverts the task 1.4 OJ5 check): every builtin
// action's handler is attached to its registry def and runs through
// the narrowed ext/context CommandContext — never the raw privileged
// Context. The per-builtin narrowed count is the number of actions
// per builtin owner dispatched that way; kernel defs carry neither
// handler nor narrow (they stay in src/service.ts:execute).
const EXPECTED: Record<string, number> = {
  "builtin:messaging": 7,
  "builtin:trust": 12,
  "builtin:work": 11,
  "builtin:leader": 10,
  "builtin:context": 4,
  "builtin:usage": 2,
  "builtin:model": 4,
};

test("per-builtin narrowed handler counts cover every builtin def", () => {
  const counts: Record<string, number> = {};
  const distinct = new Map<string, Set<unknown>>();
  for (const def of registry.all()) {
    if (def.owner === "kernel") {
      assert.equal(def.handler, undefined, def.action);
      assert.equal(def.narrow, undefined, def.action);
      continue;
    }
    assert.equal(def.handler, undefined, def.action);
    assert.equal(typeof def.narrow, "function", def.action);
    assert.ok(
      (BUILTIN_CAPABILITIES[def.owner] ?? []).length > 0,
      def.action + ": capabilities declared",
    );
    counts[def.owner] = (counts[def.owner] ?? 0) + 1;
    const seen = distinct.get(def.owner) ?? new Set();
    seen.add(def.narrow);
    distinct.set(def.owner, seen);
  }
  assert.deepEqual(counts, EXPECTED);
  // One shared dispatch handler per builtin file receives the context.
  for (const [owner, seen] of distinct) assert.equal(seen.size, 1, owner);
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    50,
  );
});

test("each builtin file declares the narrowed handler exactly once", () => {
  for (const name of [
    "messaging",
    "trust",
    "work",
    "leader",
    "context",
    "usage",
    "model",
  ]) {
    const src = readFileSync(
      new URL(`../src/builtin/${name}.ts`, import.meta.url),
      "utf8",
    );
    const uses = src.match(/ctx: CommandContext/g) ?? [];
    assert.equal(uses.length, 1, name);
    assert.equal(src.includes("Privileged"), false, name);
  }
});

test("task 5.12: no privileged token remains anywhere in src", () => {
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
