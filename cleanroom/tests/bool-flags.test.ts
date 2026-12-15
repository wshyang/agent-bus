import test from "node:test";
import assert from "node:assert/strict";
import { BOOL_FLAGS, parse, validate } from "../src/commands.ts";
import { registry } from "../src/registry.ts";
import { mapArgv, type Described } from "../src/describe.ts";

// Task 1.3 tick test: the single-sourced valueless-flag list must be
// exactly derived registry bool flags plus the front-door flags that
// parse() itself consumes (json, no-extensions).
test("BOOL_FLAGS is exactly registry.flags ∪ {json, no-extensions} (task 1.3)", () => {
  assert.deepEqual(
    [...BOOL_FLAGS],
    ["json", "nested", "tui", "auto-ack", "allow-offline", "force", "no-extensions"],
  );
  const derived = new Set<string>(["json", "no-extensions"]);
  for (const d of registry.all())
    for (const f of d.flags ?? []) derived.add(f);
  assert.deepEqual([...BOOL_FLAGS].sort(), [...derived].sort());
});

test("each registry flag parses valueless on its own action (task 1.3)", () => {
  const cases: [string[], string][] = [
    [
      [
        "register",
        "--session", "s",
        "--pid", "1",
        "--project", "p",
        "--role", "r",
        "--vendor", "v",
        "--alias", "a",
        "--nested",
      ],
      "nested",
    ],
    [["send", "--to", "x", "--body", "b", "--allow-offline"], "allow-offline"],
    [["inbox", "--auto-ack"], "auto-ack"],
    [["board", "--tui"], "tui"],
  ];
  for (const [argv, flag] of cases) {
    const { cmd } = parse(argv);
    assert.equal(cmd.args[flag], "true", argv.join(" "));
    validate(cmd);
  }
  // An unknown bare flag is not valueless: parse() demands its value.
  assert.throws(() => parse(["inbox", "--pinned"]), /missing option/);
});

test("mapArgv pass1 honors catalogue bool flags before the action (task 1.3 S2)", () => {
  const cat: Described[] = [
    { action: "thing", positional: ["id"], flags: ["pinned"], access: "read" },
  ];
  const mapped = mapArgv(["--pinned", "thing", "--id", "9"], cat);
  assert.ok(mapped);
  assert.equal(mapped.cmd.action, "thing");
  assert.deepEqual(mapped.cmd.args, { pinned: "true", id: "9" });
});
