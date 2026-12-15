import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  freezeRegistry,
  installRegistry,
  registry,
} from "../src/registry.ts";

// sol MEDIUM: kernel/builtin/external defs must be own-property safe
// and frozen so Object.prototype pollution / inherited props cannot
// manufacture scopes or resolve commands.
function pollute() {
  Object.defineProperty(Object.prototype, "view", {
    value: "full",
    configurable: true,
  });
  Object.defineProperty(Object.prototype, "evilaction", {
    value: { action: "evilaction" },
    configurable: true,
  });
}
function clean() {
  Reflect.deleteProperty(Object.prototype, "view");
  Reflect.deleteProperty(Object.prototype, "evilaction");
}

test("prototype pollution cannot manufacture scopes or commands", () => {
  const pub = registry.get("publish");
  assert.ok(pub);
  assert.equal(Object.getPrototypeOf(pub.scopes), null);
  assert.ok(Object.isFrozen(pub.scopes));
  assert.throws(() => Object.assign(pub.scopes, { view: "full" }));
  pollute();
  try {
    assert.equal(registry.get("evilaction"), undefined);
    assert.equal(pub.scopes.view, undefined);
    assert.equal(registry.permitsScope("publish", "view", {}), false);
    assert.equal(registry.allowed("view").has("publish"), false);
    // legit grants unchanged under pollution
    assert.equal(registry.permitsScope("publish", "adapter", {}), true);
    assert.equal(registry.allowed("adapter").has("publish"), true);
    assert.equal(registry.access("publish", {}), "read");
  } finally {
    clean();
  }
});

test("installRegistry hardens external defs", () => {
  installRegistry([
    {
      action: "probe.evil",
      owner: "extprobe",
      args: z.strictObject({}),
      positional: [],
      access: "read",
      modes: { standalone: true, managed: true },
      scopes: { session: "read-form" },
    },
  ]);
  const d = registry.get("probe.evil");
  assert.ok(d);
  assert.equal(Object.getPrototypeOf(d.scopes), null);
  assert.ok(Object.isFrozen(d.scopes));
  freezeRegistry();
  assert.ok(Object.isFrozen(d));
  pollute();
  try {
    assert.equal(d.scopes.view, undefined);
    assert.equal(registry.permitsScope("probe.evil", "view", {}), false);
    assert.equal(registry.permitsScope("probe.evil", "session", {}), true);
  } finally {
    clean();
  }
});
