import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registry } from "../src/registry.ts";

// Task 1.4 verify: every builtin action's handler is attached to its
// registry def and runs through the OJ5 privileged escape hatch
// (today's Context). The per-builtin privileged usage count is the
// number of actions per builtin owner dispatched that way; it must
// fall to 0 by task 5.12 when the escape hatch is deleted. Kernel
// defs must carry no handler (they stay in src/service.ts:execute).
const EXPECTED: Record<string, number> = {
  "builtin:messaging": 7,
  "builtin:trust": 12,
  "builtin:work": 11,
  "builtin:leader": 10,
  "builtin:context": 4,
  "builtin:usage": 2,
  "builtin:model": 4,
};

test("per-builtin privileged handler counts cover every builtin def", () => {
  const counts: Record<string, number> = {};
  const distinct = new Map<string, Set<unknown>>();
  for (const def of registry.all()) {
    if (def.owner === "kernel") {
      assert.equal(def.handler, undefined, def.action);
      continue;
    }
    assert.equal(typeof def.handler, "function", def.action);
    counts[def.owner] = (counts[def.owner] ?? 0) + 1;
    const seen = distinct.get(def.owner) ?? new Set();
    seen.add(def.handler);
    distinct.set(def.owner, seen);
  }
  assert.deepEqual(counts, EXPECTED);
  // One shared dispatch handler per builtin file receives Privileged.
  for (const [owner, seen] of distinct) assert.equal(seen.size, 1, owner);
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    50,
  );
});

test("each builtin file declares the privileged escape hatch exactly once", () => {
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
    const uses = src.match(/\(c: Privileged\)/g) ?? [];
    assert.equal(uses.length, 1, name);
  }
});
