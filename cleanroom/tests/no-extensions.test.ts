import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lab, ready, parse } from "./util.ts";
import { defs } from "../src/registry.ts";

// 8.1 plumbing: `--no-extensions` must reach the managed daemon
// worker (kernel-only load there, not just standalone), and
// AGENT_BUS_NO_EXTENSIONS=1 is an env fallback for the prescan.

const statusOut = z.object({
  extensions: z.array(
    z.looseObject({
      name: z.string(),
      kind: z.string(),
      state: z.string(),
      reason: z.string().optional(),
      capabilities: z.array(z.string()),
    }),
  ),
  commands: z.number(),
});

function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "noext-home-")));
  chmodSync(home, 0o700);
  return home;
}

function assertKernelOnly(data: unknown) {
  const payload = statusOut.parse(data);
  const kernelCount = defs.filter((d) => d.owner === "kernel").length;
  // builtin:views owns no defs but registers in the loader, so the
  // kernel-only report lists it (disabled) alongside def owners.
  const builtinNames = [
    ...new Set(
      defs
        .filter((d) => d.owner.startsWith("builtin:"))
        .map((d) => d.owner),
    ),
    "builtin:views",
  ].sort();
  assert.equal(payload.commands, kernelCount, "commands must be kernel set");
  assert.deepEqual(
    payload.extensions.map((e) => e.name).sort(),
    builtinNames,
  );
  for (const e of payload.extensions) {
    assert.equal(e.kind, "builtin", e.name);
    assert.equal(e.state, "disabled", e.name);
    assert.match(e.reason ?? "", /kernel only/, e.name);
  }
}

test("standalone: AGENT_BUS_NO_EXTENSIONS=1 status is kernel-only", () => {
  const home = freshHome();
  const { args } = lab("standalone");
  // Spawned directly so the env (not argv) is what sets the prescan
  // flag; under AIRLOCK_TEST_NO_EXTENSIONS=1 util.args() also injects
  // argv, which masks the env path in that diagnostic run only.
  const r = spawnSync(process.execPath, args("op", "extensions", "status"), {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      AGENT_BUS_TS_HOME: home,
      AGENT_BUS_NO_EXTENSIONS: "1",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assertKernelOnly(parse(r.stdout));
});

test("managed: daemon start --no-extensions loads kernel-only", async (t) => {
  const home = freshHome();
  process.env["AGENT_BUS_TS_HOME"] = home;
  const mlab = lab("managed");
  const d = mlab.child("op", "daemon", "start", "--no-extensions");
  t.after(() => d.kill());
  await ready(d);
  // Front door never loads in managed mode: this status is the
  // daemon worker's own load report over RPC.
  assertKernelOnly(mlab.call("op", "extensions", "status"));
});
