import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cli, ended, lab, parse, ready, temp } from "./util.ts";
import { managedFailure, rpc } from "../src/wire.ts";
import type { Profile } from "../src/common.ts";

function initStandalone(args: string[], env: NodeJS.ProcessEnv) {
  const r = spawnSync(process.execPath, [cli, ...args, "init", "standalone"], {
    encoding: "utf8",
    timeout: 8000,
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  return parse(r.stdout);
}
function profilePath(file: string) {
  return parse(readFileSync(file, "utf8"))["path"];
}
function envWithoutRoot(extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!("AGENT_BUS_TS_ROOT" in extra)) delete env["AGENT_BUS_TS_ROOT"];
  return env;
}

test("default root is pinned to realpath /tmp/agent-bus-ts-<uid>", (t) => {
  const uid = process.getuid?.();
  if (uid === undefined) return t.skip("no uid on this platform");
  const name = `agent-bus-ts-${uid}`,
    pinned = `/tmp/${name}`,
    expected = existsSync(pinned)
      ? realpathSync(pinned)
      : join(realpathSync("/tmp"), name);
  if (existsSync(pinned) && readdirSync(expected).length)
    return t.skip("pinned default root in use");
  t.after(() => rmSync(expected, { recursive: true, force: true }));
  const dir = temp(),
    fakeTmp = join(dir, "tmpdir"),
    profile = join(dir, "prof");
  mkdirSync(fakeTmp, { mode: 0o700 });
  initStandalone(
    ["--profile", profile],
    envWithoutRoot({ TMPDIR: fakeTmp }),
  );
  assert.equal(profilePath(profile), expected);
  assert.deepEqual(readdirSync(fakeTmp), []);
});

// Ticket 34 path-view pin: the /tmp spelling and the realpath
// spelling must name the same file (same dev:inode). On macOS
// /tmp is a symlink to /private/tmp; on Linux the same realpath
// logic collapses both spellings to one path, so the test is
// safe there too. The nonce file sits DIRECTLY under /tmp under
// a unique name, and cleanup unlinks only that file: the shared
// per-user pinned root is never created, entered, or removed.
test("pinned root path-view: /tmp and realpath spellings share dev:inode", (t) => {
  const nonce = `pathview-${process.pid}-${randomBytes(6).toString("hex")}.txt`,
    viaPinned = join("/tmp", nonce),
    viaReal = join(realpathSync("/tmp"), nonce);
  t.after(() => unlinkSync(viaPinned));
  writeFileSync(viaPinned, "nonce-body\n");
  const a = statSync(viaPinned),
    b = statSync(viaReal);
  assert.equal(a.dev, b.dev);
  assert.equal(a.ino, b.ino);
  assert.equal(realpathSync(viaPinned), viaReal);
  assert.equal(readFileSync(viaPinned, "utf8"), "nonce-body\n");
});

test("AGENT_BUS_TS_ROOT overrides the pinned default root", () => {
  const dir = temp(),
    envRoot = join(dir, "envroot"),
    profile = join(dir, "prof");
  initStandalone(
    ["--profile", profile],
    envWithoutRoot({ AGENT_BUS_TS_ROOT: envRoot }),
  );
  assert.equal(profilePath(profile), envRoot);
});

test("--root overrides the pinned default root", () => {
  const dir = temp(),
    flagRoot = join(dir, "flagroot"),
    profile = join(dir, "prof");
  initStandalone(
    ["--root", flagRoot, "--profile", profile],
    envWithoutRoot(),
  );
  assert.equal(profilePath(profile), flagRoot);
});

// Ticket 34 (daemon-realpath): the managed daemon resolves its
// state root canonically. A symlink spelling of the SAME root
// (same dev:inode) starts the daemon and reaches the same state;
// a caller --root/env spelling naming a DIFFERENT root is
// refused fail-closed (profile mismatch) -- the daemon never
// follows caller env to other state.
test("managed: symlink-spelled root is same state; mismatched inode refused", async (t) => {
  const { dir, root, issue } = lab("managed");
  const link = join(dir, "root-link");
  symlinkSync(root, link);
  const a = statSync(link),
    b = statSync(root);
  assert.equal(a.dev, b.dev);
  assert.equal(a.ino, b.ino);
  // Single --root spelling per invocation (parse rejects
  // duplicates), spawned directly rather than via the lab helper.
  const runAs = (args: string[]) => {
    const r = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      timeout: 8000,
      env: envWithoutRoot(),
    });
    assert.equal(r.status, 0, r.stderr);
    return parse(r.stdout);
  };
  const ownerProfile = join(dir, "op");
  const d = spawn(
    process.execPath,
    [cli, "--root", link, "--profile", ownerProfile, "daemon", "start"],
    { env: envWithoutRoot(), stdio: "pipe" },
  );
  t.after(() => {
    if (d.exitCode === null) d.kill("SIGTERM");
  });
  await ready(d);
  const viaLink = runAs(["--root", link, "--profile", ownerProfile, "daemon", "status"]);
  const viaReal = runAs(["--root", root, "--profile", ownerProfile, "daemon", "status"]);
  assert.equal(viaLink["root"], viaReal["root"]);
  issue("a", "pi:a");
  issue("b", "pi:b");
  const sent = runAs([
    "--root",
    link,
    "--profile",
    join(dir, "a"),
    "send",
    "@b",
    "via-symlink-spelling",
  ]);
  assert.equal(typeof sent["id"], "string");
  d.kill("SIGTERM");
  await ended(d);

  // Mismatched inode: another initialized managed root named by
  // --root (or env) against this profile must not start a daemon
  // bound to the wrong state.
  const other = lab("managed");
  for (const args of [
    [cli, "--root", other.root, "--profile", ownerProfile, "daemon", "start"],
    [cli, "--profile", ownerProfile, "daemon", "start"],
  ]) {
    const env =
      args.length === 5
        ? envWithoutRoot({ AGENT_BUS_TS_ROOT: other.root })
        : envWithoutRoot();
    const bad = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 8000,
      env,
    });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /profile mismatch/);
  }
});

test("--root under a symlinked parent canonicalizes (standalone)", () => {
  const dir = temp(),
    realParent = join(dir, "real");
  mkdirSync(realParent, { mode: 0o700 });
  const linkParent = join(dir, "link");
  symlinkSync(realParent, linkParent);
  const profile = join(dir, "prof");
  initStandalone(
    ["--root", join(linkParent, "sub"), "--profile", profile],
    envWithoutRoot(),
  );
  assert.equal(profilePath(profile), join(realpathSync(realParent), "sub"));
});

test("EPERM is reported as blocked by sandbox with relay hint", () => {
  const eperm = Object.assign(new Error("operation not permitted"), {
    code: "EPERM",
  });
  const r = managedFailure("status", false, eperm);
  assert.equal(r.code, 1);
  assert.equal(r.data["error"], "blocked by sandbox");
  const hint = String(r.data["hint"] ?? "");
  assert.match(hint, /MCP relay/);
  assert.match(hint, /excludedCommands/);
  for (const code of ["ENOENT", "ECONNREFUSED"]) {
    const unavailable = managedFailure(
      "status",
      false,
      Object.assign(new Error(code), { code }),
    );
    assert.equal(unavailable.data["error"], "managed unavailable");
    assert.equal("hint" in unavailable.data, false);
  }
  assert.equal(
    managedFailure("status", true, eperm).data["error"],
    "outcome unknown",
  );
});

test("rpc to a missing socket stays managed unavailable", async () => {
  const profile: Profile = {
    root: "rootx",
    path: temp(),
    peer: "x",
    token: "0".repeat(64),
    mode: "managed",
    wire: 1,
    runtime: process.execPath,
    entry: cli,
    kind: "session",
  };
  const r = await rpc(profile, { action: "status", op: "status", args: {} });
  assert.equal(r.code, 1);
  assert.equal(r.data["error"], "managed unavailable");
});
