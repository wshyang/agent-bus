import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { lab, cli, temp, val, ended, ready } from "./util.ts";
test("no-state paths and immutable foreign tree", () => {
  const d = temp(),
    run = (...a: string[]) =>
      spawnSync(process.execPath, [cli, "--root", d, ...a]);
  for (const a of ["--help", "--version"]) assert.equal(run(a).status, 0);
  assert.deepEqual(readdirSync(d), []);
  writeFileSync(d + "/bus.db", "legacy");
  assert.equal(run("init", "standalone").status, 2);
  assert.deepEqual(readdirSync(d), ["bus.db"]);
  assert.equal(readFileSync(d + "/bus.db", "utf8"), "legacy");
});
test("synthetic CLI goldens, immutable replay, scoped ACK and board", () => {
  const { issue, call, run, root, dir } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  issue("other", "agy:z", "dev", "else");
  assert.deepEqual(call("b", "inbox"), { messages: [] });
  const s = ["send", "@b", "--kind", "leader.changed", "--op", "once"];
  const m = run("a", s, 0, " hello ");
  assert.equal(m["priority"], "normal");
  assert.deepEqual(run("a", s, 0, "hello"), m);
  run("a", s, 2, "changed");
  run("a", ["send", "agy:z", "no"], 2);
  run("a", ["send", "@b", "é".repeat(2049)], 2);
  assert.deepEqual(call("b", "inbox"), call("b", "inbox"));
  run("a", ["ack", val(m)], 2);
  call("b", "ack", val(m));
  assert.deepEqual(call("b", "inbox"), { messages: [] });
  call("a", "post", "@b hello");
  call("a", "post", "`@b`");
  assert.equal(
    Array.from(JSON.stringify(call("b", "inbox")).matchAll(/"subject"/g))
      .length,
    1,
  );
  // Ticket 34: a symlink spelling of the same root (same
  // dev:inode) names the same state -- canonical identity, not
  // string equality -- so status succeeds and answers identically.
  symlinkSync(root, dir + "/link");
  const viaLink = spawnSync(
    process.execPath,
    [cli, "--root", dir + "/link", "--profile", dir + "/a", "status"],
    { encoding: "utf8" },
  );
  assert.equal(viaLink.status, 0, viaLink.stderr);
  const stripSeen = (o: unknown): unknown =>
    Array.isArray(o)
      ? o.map(stripSeen)
      : o && typeof o === "object"
        ? Object.fromEntries(
            Object.entries(o)
              .filter(([k]) => k !== "seen")
              .map(([k, v]) => [k, stripSeen(v)]),
          )
        : o;
  assert.deepEqual(stripSeen(JSON.parse(viaLink.stdout)), stripSeen(call("a", "status")));
});
// R12 (P5 orig-wins, strict): dash-leading separate-token option
// values are refused as missing by parse() (and mirrored in the
// bin prescan); inline `--flag=-5` form and normal values pass
// through to downstream validation unchanged; no negative-number
// exception for option values.
test("R12: dash-leading option values rejected strict", () => {
  const { dir, root, issue, call } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  const cli2 = (args: string[]) =>
    spawnSync(process.execPath, [cli, "--root", root, "--profile", dir + "/a", ...args], {
      encoding: "utf8",
      timeout: 8000,
    });
  const flagAsValue = cli2(["inbox", "--limit", "--offset"]);
  assert.equal(flagAsValue.status, 2);
  assert.match(flagAsValue.stderr, /missing option/);
  const negative = cli2(["inbox", "--limit", "-5"]);
  assert.equal(negative.status, 2);
  assert.match(negative.stderr, /missing option/);
  const inline = cli2(["inbox", "--limit=-5"]);
  assert.equal(inline.status, 2);
  assert.match(inline.stderr, /invalid integer/);
  const missing = cli2(["inbox", "--limit"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /missing option/);
  assert.ok(Array.isArray(call("b", "inbox", "--limit", "5")["messages"]));
  // Verifier-suggested cases (R12 ruling record):
  const viewValue = cli2(["dump-frame", "--view", "--limit", "5"]);
  assert.equal(viewValue.status, 2);
  assert.match(viewValue.stderr, /missing option/);
  const profileValue = spawnSync(
    process.execPath,
    [cli, "--root", root, "--profile", "--root", "x", "status"],
    { encoding: "utf8", timeout: 8000 },
  );
  assert.equal(profileValue.status, 2);
  const passThrough = cli2(["--", "status"]);
  assert.equal(passThrough.status, 0, passThrough.stderr);
});

test("two independent processes race for one role claim", async () => {
  const { issue, call, child } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  issue("c", "agy:z");
  call("a", "send", "queue:any/dev", "job", "--kind", "task.assign");
  assert.deepEqual(
    (await Promise.all(["b", "c"].map((p) => ended(child(p, "claim"))))).sort(),
    [0, 1],
  );
});
test("managed lock survives pause and kill never downgrades", async (t) => {
  const { child, run, root, call } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill("SIGKILL"));
  await ready(d);
  assert.ok(existsSync(root + "/bus.sock"));
  call("op", "status");
  d.kill("SIGSTOP");
  run("op", ["status"], 1);
  run("op", ["daemon", "start"], 1);
  d.kill("SIGKILL");
  await ended(d);
  run("op", ["status"], 1);
  const next = child("op", "daemon", "start");
  t.after(() => next.kill());
  await ready(next);
  call("op", "status");
});
test("crash after commit before hint and response, recover original selection", () => {
  const { issue, run, call, args } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("a", "send", "@b", "first");
  const a = ["inbox", "--auto-ack", "--op", "pick"];
  assert.equal(
    spawnSync(process.execPath, args("b", ...a), {
      env: { ...process.env, AIR_TEST_FAULT: "committed" },
    }).signal,
    "SIGKILL",
  );
  call("a", "send", "@b", "second");
  assert.match(JSON.stringify(call("b", ...a)), /first/);
  assert.doesNotMatch(JSON.stringify(call("b", ...a)), /second/);
  assert.match(JSON.stringify(call("b", "inbox")), /second/);
  run("a", ["daemon", "start"], 2);
});
test("Unix ingress and scoped credential rotation", async (t) => {
  const { child, issue, call, run, dir } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("a", "send", "@b", "one");
  const read = ["inbox", "--auto-ack", "--op", "pick"];
  const first = call("b", ...read);
  call("a", "send", "@b", "two");
  call("op", "rotate", "claude:y", "--project", "lab", "--out", dir + "/new");
  run("b", read, 2);
  assert.deepEqual(call("new", ...read), first);
  call("new", "prune", "pick");
  assert.deepEqual(call("new", ...read), { committed: true, available: false });
  assert.match(JSON.stringify(call("new", "inbox")), /two/);
});
