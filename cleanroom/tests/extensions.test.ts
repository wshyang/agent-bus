import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { writeFileSync, chmodSync, cpSync, readFileSync } from "node:fs";
import { lab, ready, val, parse, temp } from "./util.ts";
const tool = resolve("bin/extensions.ts");
export function extension(a: string[], input = "", code = 0) {
  const r = spawnSync(process.execPath, [tool, ...a], {
    input,
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(r.status, code, r.stderr);
  return parse(code ? r.stderr : r.stdout);
}
test("out of tree native pull witness and generation retirement", async (t) => {
  const { root, dir, child, call, issue } = lab("managed");
  const d = child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  issue("a", "pi:x");
  issue("b", "claude:y");
  const src = resolve("packages/pi"),
    sha = val(extension(["inspect", src]), "digest");
  extension(["stage", src, dir + "/stage", "bad"], "", 2);
  const path = val(extension(["stage", src, dir + "/stage", sha]), "path");
  const grant = (p: string) =>
    call(
      "op",
      "grant",
      "adapter",
      "pi:x",
      "--project",
      "lab",
      "--package",
      sha,
      "--out",
      dir + "/" + p,
    );
  grant("ad");
  const run = ["run", path, sha, root, dir + "/ad"];
  const event = (action: string, native = "x", args = {}) =>
    JSON.stringify({ action, native, args }) + "\n";
  extension(run, event("heartbeat", "wrong"), 2);
  extension(run, event("heartbeat"));
  const m = call("b", "send", "@a", "only pull");
  assert.match(JSON.stringify(extension(run, event("inbox"))), /only pull/);
  extension(run, event("ack", "x", { id: val(m) }));
  assert.deepEqual(call("a", "inbox"), { messages: [] });
  extension(run, event("claim"), 2);
  grant("ad2");
  extension(run, event("status"), 2);
  chmodSync(path + "/main.ts", 0o600);
  writeFileSync(path + "/main.ts", "throw Error()");
  extension([...run.slice(0, -1), dir + "/ad2"], event("heartbeat"), 2);
  // Demand parse-order: a failed demand RPC (retired adapter gen)
  // surfaces the actual RPC error, not a generic schema error
  // from parsing the missing ticket first.
  const refused = extension(run, event("sample"), 2);
  assert.match(JSON.stringify(refused), /denied/);
  assert.doesNotMatch(JSON.stringify(refused), /schema/);
});
test("grant outside the catalogue is refused", () => {
  // "claim" is in the registry catalogue but outside allowed("adapter");
  // "bogus-action" is nowhere in the catalogue. Both must be refused.
  for (const bogus of ["claim", "bogus-action"]) {
    const dir = temp() + "/pkg";
    cpSync(resolve("packages/pi"), dir, { recursive: true });
    const mp = dir + "/manifest.json";
    const raw = readFileSync(mp, "utf8");
    const tampered = raw.replace(
      '"publish"\n',
      `"publish",\n    "${bogus}"\n`,
    );
    assert.notEqual(tampered, raw);
    writeFileSync(mp, tampered);
    const r = extension(["inspect", dir], "", 2);
    assert.match(JSON.stringify(r), /grant outside catalogue/);
  }
});
test("all deployable directories stage independently", () => {
  for (const h of ["pi", "claude", "agy", "opencode", "web", "handoff-kit"]) {
    const path = resolve("packages", h),
      digest = val(extension(["inspect", path]), "digest");
    extension(["stage", path, temp() + "/stage", digest]);
  }
});
