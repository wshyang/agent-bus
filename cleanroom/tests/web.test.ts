import test from "node:test";
import assert from "node:assert/strict";
import { lab, ready, val, parse } from "./util.ts";
import { arrange } from "../adapters/web/layout.ts";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync, appendFileSync } from "node:fs";
import { activity } from "../adapters/sdk/activity.ts";
test("twenty panes, stable pins, pause and gap", () => {
  const peers = Array.from({ length: 20 }, (_, i) => ({
    inc: String(i),
    signal: i,
  }));
  const order = peers.map((p) => p.inc);
  const moved = arrange(order, peers, ["2"], false);
  assert.equal(moved[2], "2");
  assert.equal(moved[0], "19");
  assert.deepEqual(arrange(order, peers, [], true), order);
  assert.equal(
    arrange(
      order,
      peers.map((x) => ({ ...x, signal: 0 })),
      [],
      false,
    )[0],
    "0",
  );
});
test("actual file growth, metadata only, replacement and shrink", () => {
  const { dir } = lab(),
    file = dir + "/signal";
  writeFileSync(file, "private");
  const sample = activity(file);
  assert.equal(sample(), "baseline");
  appendFileSync(file, "more");
  assert.equal(sample(), "active");
  assert.equal(sample(), "quiet");
  writeFileSync(file, "");
  assert.equal(sample(), "gap");
});
test("independent browser, read grant, denied writes, revocation", async (t) => {
  const { dir, call, issue, run, child, root } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  call("a", "send", "@b", "secret body", "--kind", "blocker");
  const src = resolve("packages/web"),
    tool = resolve("bin/extensions.ts");
  function invoke(args: string[]) {
    return parse(
      spawnSync(process.execPath, [tool, ...args], { encoding: "utf8" }).stdout,
    );
  }
  const sha = val(invoke(["inspect", src]), "digest"),
    path = val(invoke(["stage", src, dir + "/stage", sha]), "path");
  call(
    "op",
    "grant",
    "view",
    "--project",
    "lab",
    "--package",
    sha,
    "--out",
    dir + "/view",
  );
  run("view", ["send", "@a", "forbidden"], 2);
  const web = spawn(process.execPath, [
    tool,
    "run",
    path,
    sha,
    root,
    dir + "/view",
  ]);
  t.after(() => web.kill());
  const [data]: unknown[] = await once(web.stdout, "data");
  const url = new URL(val(parse(String(data)), "url")),
    headers = {
      authorization: "Bearer " + url.hash.slice(1),
      origin: url.origin,
    };
  const page = url.origin + "/projection";
  assert.equal((await fetch(page)).status, 403);
  assert.equal((await fetch(page, { method: "POST", headers })).status, 403);
  const snapshot = await (await fetch(page, { headers })).text();
  assert.match(snapshot, /blocker/);
  assert.doesNotMatch(snapshot, /secret body/);
  assert.match(JSON.stringify(call("b", "inbox")), /secret body/);
  call("op", "view", "revoke", "--project", "lab");
  assert.notEqual((await fetch(page, { headers })).status, 200);
});
