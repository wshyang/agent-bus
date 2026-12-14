import test from "node:test";
import { resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { writeFileSync, appendFileSync } from "node:fs";
import { once } from "node:events";
import assert from "node:assert/strict";
import { lab, ready, parse, val } from "./util.ts";
test("staged native hooks, stat-only relay, generation revoke", async (t) => {
  const { dir, call, child, issue, root } = lab("managed");
  const daemon = child("op", "daemon", "start");
  t.after(() => daemon.kill());
  await ready(daemon);
  const tool = resolve("bin/extensions.ts");
  const ext = (a: string[], input = "") => {
    const r = spawnSync(process.execPath, [tool, ...a], {
      encoding: "utf8",
      input,
      timeout: 12000,
    });
    assert.equal(r.status, 0, r.stderr);
    return parse(r.stdout);
  };
  for (const h of ["agy", "opencode", "claude", "pi"]) {
    const session = h + ":fixture";
    issue(h, session);
    const src = resolve("packages", h),
      sha = val(ext(["inspect", src]), "digest"),
      path = val(ext(["stage", src, dir + "/stage", sha]), "path");
    call(
      "op",
      "grant",
      "adapter",
      session,
      "--project",
      "lab",
      "--package",
      sha,
      "--out",
      dir + "/hook" + h,
    );
    const args = [path, sha, root, dir + "/hook" + h];
    const r = ext(
      ["run", ...args],
      JSON.stringify({ native: "fixture", action: "inbox", args: {} }) + "\n",
    );
    assert.deepEqual(r, { messages: [] });
    if (h !== "pi") continue;
    const f = dir + "/observation";
    writeFileSync(f, "private");
    call("op", "observe", session, "--project", "lab", "--state", "on");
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
    const monitor = spawn(process.execPath, [tool, "metadata", ...args, f]);
    t.after(() => monitor.kill());
    const [line]: unknown[] = await Promise.race([
      once(monitor.stdout, "data"),
      once(monitor, "exit").then(() => {
        throw Error("metadata relay failed");
      }),
    ]);
    assert.match(String(line), /baseline/);
    appendFileSync(f, "secret");
    const [updated]: unknown[] = await once(monitor.stdout, "data", {
      signal: AbortSignal.timeout(6000),
    });
    assert.match(String(updated), /active/);
    assert.match(JSON.stringify(call("view", "projection")), /fresh/);
    call("op", "observe", session, "--project", "lab", "--state", "off");
    assert.doesNotMatch(JSON.stringify(call("view", "projection")), /fresh/);
  }
});
