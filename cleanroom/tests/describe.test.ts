import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "../src/commands.ts";
import {
  catalogueFor,
  mapArgv,
  needsDescribe,
  type Described,
} from "../src/describe.ts";
// Task 5.5: kernel `describe` scope-filtered catalogue + managed
// positional mapping for external actions. Task F2/H3: the managed
// relay queries `describe` fail-closed before parsing (first-party
// and external alike); `needsDescribe` only records static-catalogue
// membership for the standalone parse.
test("static catalogue covers kernel actions", () => {
  for (const action of ["peers", "status", "describe", "send", "inbox"])
    assert.equal(needsDescribe(action), false, action);
  assert.equal(needsDescribe("ctx.store"), true);
  // Static parse succeeds for kernel argv without any catalogue fetch.
  assert.equal(parse(["peers"]).cmd.action, "peers");
  assert.equal(parse(["status"]).cmd.action, "status");
  assert.equal(parse(["describe"]).cmd.action, "describe");
});
test("describe catalogue is scope-filtered by caller kind", () => {
  const session = catalogueFor("session"),
    adapter = catalogueFor("adapter"),
    view = catalogueFor("view");
  const has = (list: Described[], action: string) =>
    list.some((d) => d.action === action);
  assert.ok(has(session, "send") && has(session, "describe"));
  assert.ok(has(adapter, "inbox") && has(adapter, "describe"));
  assert.ok(!has(adapter, "register"), "owner/session-only excluded");
  assert.ok(!has(view, "send"), "session messaging excluded for view");
  assert.ok(has(view, "describe"));
  const send = session.find((d) => d.action === "send");
  assert.ok(send);
  assert.deepEqual(send.positional.slice(0, 2), ["to", "body"]);
  assert.equal(send.access, "write");
  assert.equal(send.tool, "send");
});
test("mapArgv maps external positionals and flags from the catalogue", () => {
  const cat: Described[] = [
    {
      action: "ctx.store",
      positional: ["value"],
      flags: ["pinned"],
      access: "write",
      tool: "ctx_store",
    },
    { action: "ctx.read", positional: [], flags: [], access: "read" },
  ];
  const two = mapArgv(["ctx", "store", "hello", "--op", "op1", "--pinned"], cat);
  assert.ok(two);
  assert.equal(two.cmd.action, "ctx.store");
  assert.equal(two.cmd.op, "op1");
  assert.deepEqual(two.cmd.args, { value: "hello", pinned: "true" });
  const dotted = mapArgv(["ctx.store", "hello"], cat);
  assert.ok(dotted);
  assert.deepEqual(dotted.cmd.args, { value: "hello" });
  const read = mapArgv(["ctx", "read"], cat);
  assert.ok(read);
  assert.equal(read.cmd.action, "ctx.read");
  assert.deepEqual(read.cmd.args, {});
  assert.equal(mapArgv(["nope", "x"], cat), undefined);
  assert.throws(
    () => mapArgv(["ctx", "store", "a", "b"], cat),
    /unexpected argument/,
  );
  assert.throws(
    () => mapArgv(["ctx", "store", "a", "--bogus", "x"], cat),
    /unsupported flag/,
  );
});

// Slice G: managed mapArgv parity with standalone parse() —
// R12 dash-leading separate-token values refused, boolean flags
// must be exactly "true", internal fields (tokenHash) refused
// as flags and never positional-filled. Same argv accepted or
// refused by both surfaces.
test("mapArgv parity with standalone parse (slice G)", () => {
  const cat = catalogueFor("session");
  const bothThrow = (argv: string[], re: RegExp) => {
    assert.throws(() => parse(argv), re, "parse: " + argv.join(" "));
    assert.throws(() => mapArgv(argv, cat), re, "mapArgv: " + argv.join(" "));
  };
  // Reviewer case: --subject would swallow --priority as its value.
  bothThrow(
    ["send", "--to", "pi:b", "--body", "hi", "--subject", "--priority", "urgent"],
    /missing option/,
  );
  bothThrow(["send", "--to", "pi:b", "--body", "hi", "--limit", "-5"], /missing option/);
  // Internal field as a flag.
  bothThrow(
    [
      "register", "--session", "s", "--pid", "1", "--project", "p",
      "--role", "r", "--vendor", "v", "--alias", "a", "--tokenHash", "x",
    ],
    /unsupported flag tokenHash/,
  );
  // Boolean flag with a non-"true" inline value.
  bothThrow(
    ["send", "--to", "pi:b", "--body", "hi", "--allow-offline=false"],
    /missing option/,
  );
  // Bare positional token never fills the internal tokenHash slot;
  // it lands on the next non-internal field (model).
  const regArgv = ["register", "s", "1", "p", "r", "v", "a", "true", "MODELX"];
  const reg = mapArgv(regArgv, cat);
  assert.ok(reg);
  assert.equal(reg.cmd.args["tokenHash"], undefined);
  assert.equal(reg.cmd.args["model"], "MODELX");
  const regStandalone = parse(regArgv);
  assert.equal(regStandalone.cmd.args["tokenHash"], undefined);
  assert.equal(regStandalone.cmd.args["model"], "MODELX");
  // Happy path parity: same argv maps to the same args both ways.
  const argv = ["send", "@b", "hi", "--kind", "notice"];
  assert.deepEqual(mapArgv(argv, cat)?.cmd.args, parse(argv).cmd.args);
});
