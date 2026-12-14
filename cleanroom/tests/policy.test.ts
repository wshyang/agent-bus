import test from "node:test";
import assert from "node:assert/strict";
import { lab, val } from "./util.ts";
test("deny precedence and low mail, owner rotation, immutable evidence", () => {
  const { call, issue, run, dir } = lab();
  issue("a", "pi:q");
  issue("b", "opencode:r");
  call("b", "block", "add", "pi:q");
  run("a", ["send", "@b", "no"], 2);
  call("b", "block", "remove", "pi:q");
  call("b", "allowlist", "set", "agy:x");
  assert.equal(call("a", "send", "@b", "quiet")["priority"], "low");
  const ref = val(call("a", "context", "create", "evidence"));
  assert.equal(call("b", "context", "show", ref)["body"], "evidence");
  call("op", "rotate", "pi:q", "--project", "lab", "--out", dir + "/new");
  run("a", ["status"], 2);
  call("new", "inbox");
});
test("fenced lead, atomic leases, rollback of invalid fanout and dependencies", () => {
  const { call, issue, run } = lab();
  issue("a", "pi:q");
  issue("b", "claude:r");
  call("a", "leader", "claim");
  run("b", ["leader", "claim"], 5);
  call("a", "lease", "acquire", "src/**");
  run("b", ["lease", "acquire", "other,src/a"], 4);
  call("a", "lease", "acquire", "other");
  call("a", "leader", "transfer", "@b", "--epoch", "1");
  run("a", ["leader", "release", "--epoch", "1"], 6);
  run(
    "a",
    [
      "fanout",
      JSON.stringify([
        { to: "@b", body: "x" },
        { to: "@gone", body: "y" },
      ]),
    ],
    2,
  );
  assert.deepEqual(call("b", "inbox"), { messages: [] });
  call("b", "swarm", "init", "demo", "--epoch", "2");
  call("b", "tasks", "add", "x", "--epoch", "2");
  call("b", "tasks", "add", "y", "--epoch", "2", "--depends-on", "x");
  run("b", ["tasks", "update", "x", "--epoch", "2", "--depends-on", "y"], 2);
});
