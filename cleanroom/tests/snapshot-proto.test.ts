import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  createRegistry,
  freezeRegistry,
  installRegistry,
  registry,
} from "../src/registry.ts";
import type { CommandDef } from "../src/registry.ts";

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

test("pollution present BEFORE freezeDef cannot bake in as own grant", () => {
  pollute();
  Object.defineProperty(Object.prototype, "managed", {
    value: false,
    configurable: true,
  });
  try {
    const reg = createRegistry([
      {
        action: "probe.polluted",
        owner: "extprobe",
        args: z.strictObject({}),
        positional: [],
        access: "read",
        modes: { standalone: true, managed: true },
        scopes: { session: "read-form" },
      },
    ]);
    const d = reg.get("probe.polluted");
    assert.ok(d);
    // Polluted inherited "view=full" was present when freezeDef ran:
    // it must not have been copied as an own scopes grant.
    assert.equal(Object.hasOwn(d.scopes, "view"), false);
    assert.equal(d.scopes.view, undefined);
    assert.equal(reg.permitsScope("probe.polluted", "view", {}), false);
    // Legit own grants and modes unchanged under pollution.
    assert.equal(reg.permitsScope("probe.polluted", "session", {}), true);
    assert.equal(Object.getPrototypeOf(d.modes), null);
    assert.equal(Object.isFrozen(d.modes), true);
    assert.equal(d.modes.managed, true);
    assert.equal(reg.permitsMode("probe.polluted", "managed", {}), true);
  } finally {
    Reflect.deleteProperty(Object.prototype, "managed");
    clean();
  }
});

test("inherited or missing OUTER scopes/modes are rejected, never baked (P3)", () => {
  const base: CommandDef = {
    action: "probe.inherited",
    owner: "extprobe",
    args: z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { session: "read-form" },
  };
  const rejects = /lacks own scopes\/modes properties/;
  // Whole-def inherited via prototype chain (inspector P3 probe):
  // inherited scopes.session must not bake in as an own grant.
  const whole = Object.create(base);
  assert.throws(() => createRegistry([whole]), rejects);
  // Inherited scopes only (own modes):
  const inhScopes = Object.create(base);
  inhScopes.modes = { standalone: true, managed: true };
  assert.throws(() => createRegistry([inhScopes]), rejects);
  // Inherited modes only (own scopes):
  const inhModes = Object.create(base);
  inhModes.scopes = { session: "read-form" };
  assert.throws(() => createRegistry([inhModes]), rejects);
  // Missing outer properties outright (cast-free: Reflect.delete
  // keeps the CommandDef shape for the compiler, runtime lacks it):
  const noScopes = { ...base };
  Reflect.deleteProperty(noScopes, "scopes");
  assert.throws(() => createRegistry([noScopes]), rejects);
  const noModes = { ...base };
  Reflect.deleteProperty(noModes, "modes");
  assert.throws(() => createRegistry([noModes]), rejects);
  // Positive control (normal loader route): a def with own published
  // scopes/modes maps freezes unchanged, grants intact.
  const reg = createRegistry([
    {
      action: "probe.ownmaps",
      owner: "extprobe",
      args: z.strictObject({}),
      positional: [],
      access: "read",
      modes: { standalone: true, managed: true },
      scopes: { session: "read-form" },
    },
  ]);
  const d = reg.get("probe.ownmaps");
  assert.ok(d);
  assert.equal(Object.hasOwn(d.scopes, "session"), true);
  assert.equal(reg.permitsScope("probe.ownmaps", "session", {}), true);
  assert.equal(reg.permitsMode("probe.ownmaps", "managed", {}), true);
});
