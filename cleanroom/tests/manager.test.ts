import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { temp, parse, val } from "./util.ts";
import { hash } from "../src/common.ts";
test("local skill plan pins source, installation and drift separately", () => {
  const dir = temp(),
    f = dir + "/catalog",
    source = dir + "/SKILL.md",
    dest = dir + "/target.md";
  const catalog = {
    version: 1,
    source: "SKILL.md",
    digest: hash("policy"),
    target: "target.md",
  };
  writeFileSync(source, "policy");
  function call(code: number, ...a: string[]) {
    const r = spawnSync(process.execPath, ["bin/skill-manager.ts", f, ...a], {
      encoding: "utf8",
    });
    assert.equal(r.status, code);
    return parse(code ? r.stderr : r.stdout);
  }
  writeFileSync(f, JSON.stringify({ ...catalog, shell: "no" }));
  call(2, "plan");
  writeFileSync(f, JSON.stringify(catalog));
  const key = val(call(0, "plan"), "plan");
  call(2, "install", key);
  call(0, "install", key, "approve-write");
  const old = val(call(0, "plan"), "plan");
  writeFileSync(dest, "edit");
  call(2, "install", old, "approve-write", "replace");
  assert.equal(readFileSync(dest, "utf8"), "edit");
  const changed = val(call(0, "plan"), "plan");
  call(2, "install", changed, "approve-write");
  call(0, "install", changed, "approve-write", "replace");
  assert.equal(readFileSync(dest, "utf8"), "policy");
});
