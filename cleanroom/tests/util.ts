import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
// Spawned bus processes inherit this: allow running off the pinned
// Linux/Node 24.22.3 runtime for cross-platform tests (see PORTING.md).
process.env["AIRLOCK_ALLOW_UNPINNED_RUNTIME"] ??= "1";
export const cli = join(process.cwd(), "bin/bus.ts");
export const obj = z.record(z.string(), z.unknown());
export function parse(s: string) {
  return obj.parse(JSON.parse(s));
}
export function val(o: ReturnType<typeof parse>, k = "id") {
  return z.string().parse(o[k]);
}
// realpath: storage rejects roots whose path != realpath (e.g. macOS /tmp).
export const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "air-")));
export function lab(mode = "standalone") {
  const dir = temp(),
    root = join(dir, "r"),
    args = (p: string, ...a: string[]) => [
      cli,
      "--root",
      root,
      "--profile",
      join(dir, p),
      // Diagnostic harness knob (8.1): spawned buses run kernel-only.
      ...(process.env["AIRLOCK_TEST_NO_EXTENSIONS"] === "1" &&
      !a.includes("--no-extensions")
        ? ["--no-extensions"]
        : []),
      ...a,
    ];
  function run(p: string, a: string[], exit = 0, input = "") {
    const r = spawnSync(process.execPath, args(p, ...a), {
      encoding: "utf8",
      input,
      timeout: 8000,
    });
    assert.equal(r.status, exit, a.join(" ") + " " + r.stderr);
    assert.equal(exit ? r.stdout : r.stderr, "");
    return parse(exit ? r.stderr : r.stdout);
  }
  function call(p: string, ...a: string[]) {
    return run(p, a);
  }
  function issue(p: string, id: string, role = "dev", project = "lab") {
    return call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      project,
      "--role",
      role,
      "--alias",
      p,
      "--out",
      join(dir, p),
    );
  }
  const init = call("op", "init", mode);
  const child = (p: string, ...a: string[]) =>
    spawn(process.execPath, args(p, ...a), { stdio: "pipe" });
  return { root, dir, child, call, run, issue, init, args };
}
export function ready(c: ReturnType<typeof spawn>) {
  return new Promise<void>((resolve, reject) => {
    c.stdout?.once("data", (b) =>
      String(b).includes("ready") ? resolve() : reject(Error("bad startup")),
    );
    c.once("exit", () => reject(Error("early exit")));
  });
}
export function ended(c: ReturnType<typeof spawn>) {
  return new Promise<number | null>((r) => {
    if (c.exitCode !== null || c.signalCode) r(c.exitCode);
    else c.once("exit", r);
  });
}
