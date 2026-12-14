import test from "node:test";
import assert from "node:assert/strict";
import { lab, parse, val, ready } from "./util.ts";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
test("staged Pi decoder to browser JSON and revoke in a private root", async (t) => {
  const { child, issue, dir, root, call } = lab("managed"),
    daemon = child("op", "daemon", "start");
  t.after(() => daemon.kill());
  await ready(daemon);
  const inc = val(issue("a", "pi:p"), "inc"),
    tool = resolve("bin/extensions.ts");
  function invoke(args: string[], input = "") {
    const r = spawnSync(process.execPath, [tool, ...args], {
      input,
      timeout: 8000,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return parse(r.stdout);
  }
  function stage(n: string) {
    const path = resolve("packages", n),
      digest = val(invoke(["inspect", path]), "digest");
    const dest = val(invoke(["stage", path, dir + "/stage", digest]), "path");
    call(
      "op",
      "grant",
      ...(n === "web" ? ["view"] : ["adapter", "pi:p"]),
      "--project",
      "lab",
      "--package",
      digest,
      "--out",
      dir + "/" + n,
    );
    return [dest, digest, root, dir + "/" + n];
  }
  const pi = stage("pi"),
    web = stage("web");
  call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  );
  const service = spawn(process.execPath, [tool, "run", ...web]);
  t.after(() => service.kill());
  const [data]: unknown[] = await Promise.race([
    once(service.stdout, "data"),
    once(service, "exit").then(() => {
      throw Error("web exit");
    }),
  ]);
  const url = new URL(val(parse(String(data)), "url"));
  const get = async () =>
    parse(
      await (
        await fetch(url.origin + "/projection?follow=" + inc, {
          headers: { authorization: "Bearer " + url.hash.slice(1) },
        })
      ).text(),
    );
  await get();
  const input =
    JSON.stringify([
      { type: "session", id: "p", version: 3 },
      {
        id: "new",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "excluded" },
            { type: "text", text: "canary phrase" },
          ],
        },
      },
    ]) + "\n";
  invoke(["sample", ...pi], input);
  const out = JSON.stringify(await get());
  assert.match(out, /canary phrase/);
  assert.doesNotMatch(out, /excluded/);
  call("op", "content", "pi:p", "--project", "lab", "--state", "off");
  assert.equal((await get())["content"], "unavailable");
  for (const f of ["store", "store-wal"])
    assert.ok(!readFileSync(root + "/" + f).includes("canary phrase"));
});
test("independent staged data pack reads without ACK", () => {
  const { issue, dir, root, call } = lab();
  issue("a", "pi:p");
  issue("b", "agy:q");
  call("b", "send", "@a", "unread");
  const invoke = (...a: string[]) =>
    parse(
      spawnSync(process.execPath, ["bin/extensions.ts", ...a], {
        encoding: "utf8",
      }).stdout,
    );
  const src = resolve("packages/handoff-kit"),
    digest = val(invoke("inspect", src), "digest"),
    path = val(invoke("stage", src, dir + "/stage", digest), "path");
  const cmd = ["run", path, digest, root, dir + "/a"];
  assert.match(JSON.stringify(invoke(...cmd, "card", "lead")), /epoch/);
  assert.match(JSON.stringify(invoke(...cmd, "inbox")), /unread/);
  assert.match(JSON.stringify(call("a", "inbox")), /unread/);
});
