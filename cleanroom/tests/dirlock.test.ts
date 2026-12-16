import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { dirLock } from "../src/common.ts";
import { temp } from "./util.ts";

interface RunResult {
  code: number;
  out: string;
  err: string;
}

const common = new URL("../src/common.ts", import.meta.url).href;

function worker(
  t: TestContext,
  script: string,
  env: Record<string, string>,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      try {
        p.kill("SIGKILL");
      } catch {}
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += String(d)));
    p.stderr.on("data", (d) => (err += String(d)));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

async function waitForLine(
  t: TestContext,
  script: string,
  env: Record<string, string>,
  line: string,
): Promise<{ p: ChildProcess; out: () => string }> {
  const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      p.kill("SIGKILL");
    } catch {}
  });
  let out = "";
  let err = "";
  p.stdout?.on("data", (d) => (out += String(d)));
  p.stderr?.on("data", (d) => (err += String(d)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(new Error("worker timeout; stdout=" + out + " stderr=" + err)),
      30_000,
    );
    p.stdout?.on("data", () => {
      if (out.includes(line)) {
        clearTimeout(timer);
        resolve();
      }
    });
    p.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("worker exited " + code + " before ready; stderr=" + err));
    });
  });
  return { p, out: () => out };
}

const lockPath = (dir: string) => dir + ".lock";

function probeScript(wait: boolean): string {
  return `
    import { dirLock } from ${JSON.stringify(common)};
    try {
      const release = dirLock(process.env.LOCK_DIR, ${wait});
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
}

async function probe(
  t: TestContext,
  dir: string,
  wait: boolean,
): Promise<string> {
  const r = await worker(t, probeScript(wait), { LOCK_DIR: dir });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  return r.out.trim();
}

test("dirLock multi-process contention: no raw errors, no double holders, stable lock file", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const seed = dirLock(dir);
  seed();
  const before = process.platform === "darwin" ? statSync(lockPath(dir)) : null;
  const script = `
    import { dirLock } from ${JSON.stringify(common)};
    import { unlinkSync, writeFileSync } from "node:fs";
    const dir = process.env.LOCK_DIR;
    for (let i = 0; i < Number(process.env.LOCK_CYCLES); i++) {
      const release = dirLock(dir);
      try {
        writeFileSync(dir + "/inside", String(process.pid), { flag: "wx" });
        const until = performance.now() + 0.05;
        while (performance.now() < until) {}
        unlinkSync(dir + "/inside");
      } finally {
        release();
      }
    }
  `;
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      worker(t, script, { LOCK_DIR: dir, LOCK_CYCLES: "400" }),
    ),
  );
  for (const r of results) {
    assert.equal(r.code, 0, "worker failed: " + r.err);
    assert.doesNotMatch(r.err, /ENOENT|EEXIST|EAGAIN|EWOULDBLOCK/);
  }
  assert.equal(existsSync(dir + "/inside"), false);
  assert.equal(existsSync(dir + ".lockdir"), false);
  if (process.platform === "darwin") {
    const after = statSync(lockPath(dir));
    assert.equal(after.ino, before?.ino);
    assert.equal(after.dev, before?.dev);
    assert.equal(after.mode & 0o777, 0o600);
    assert.equal(existsSync(lockPath(dir)), true);
  }
});

test("dirLock releases on close and on holder crash, without unlinking lock file", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const seed = dirLock(dir);
  seed();
  const before = process.platform === "darwin" ? statSync(lockPath(dir)) : null;
  const stop = join(temp(), "stop");
  const holderScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { existsSync } from "node:fs";
    const release = dirLock(process.env.LOCK_DIR);
    console.log("locked");
    while (!existsSync(process.env.STOP))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    release();
    console.log("released");
  `;
  const holder = await waitForLine(
    t,
    holderScript,
    { LOCK_DIR: dir, STOP: stop },
    "locked",
  );
  assert.equal(await probe(t, dir, false), "failed:root busy");
  if (process.platform === "darwin") {
    assert.equal(existsSync(lockPath(dir)), true);
    assert.equal(statSync(lockPath(dir)).ino, before?.ino);
  }
  writeFileSync(stop, "");
  await once(holder.p, "exit");
  assert.match(holder.out(), /released/);
  assert.equal(await probe(t, dir, false), "acquired");

  const crashStop = join(temp(), "crash-stop");
  const crashScript = `
    import { dirLock } from ${JSON.stringify(common)};
    const release = dirLock(process.env.LOCK_DIR);
    console.log("locked");
    setInterval(() => {}, 1000);
  `;
  const crashed = await waitForLine(
    t,
    crashScript,
    { LOCK_DIR: dir, STOP: crashStop },
    "locked",
  );
  assert.equal(await probe(t, dir, false), "failed:root busy");
  const exited = once(crashed.p, "exit");
  crashed.p.kill("SIGKILL");
  await exited;
  assert.equal(await probe(t, dir, false), "acquired");
  if (process.platform === "darwin") {
    const after = statSync(lockPath(dir));
    assert.equal(after.ino, before?.ino);
    assert.equal(after.dev, before?.dev);
    assert.equal(after.mode & 0o777, 0o600);
  }
});

test("dirLock stalled owner >2s is not reaped or displaced; contenders cannot acquire; no overlap", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const stop = join(temp(), "stop");
  const waiterOut: string[] = [];
  const log = join(temp(), "order.log");
  const holderScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
    const release = dirLock(process.env.LOCK_DIR);
    writeFileSync(process.env.LOCK_DIR + "/inside", String(process.pid), { flag: "wx" });
    console.log("locked");
    while (!existsSync(process.env.STOP))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    unlinkSync(process.env.LOCK_DIR + "/inside");
    appendFileSync(process.env.LOG, "holder-release\\n");
    release();
    console.log("released");
  `;
  const holder = await waitForLine(
    t,
    holderScript,
    { LOCK_DIR: dir, STOP: stop, LOG: log },
    "locked",
  );
  const waiterScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
    const release = dirLock(process.env.LOCK_DIR, true);
    writeFileSync(process.env.LOCK_DIR + "/inside", String(process.pid), { flag: "wx" });
    appendFileSync(process.env.LOG, "waiter-acquire\\n");
    unlinkSync(process.env.LOCK_DIR + "/inside");
    release();
    console.log("acquired");
  `;
  const waiter = spawn(process.execPath, ["--input-type=module", "-e", waiterScript], {
    env: { ...process.env, LOCK_DIR: dir, LOG: log },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      waiter.kill("SIGKILL");
    } catch {}
  });
  waiter.stdout.on("data", (d) => waiterOut.push(String(d)));
  let waiterCode: number | null = null;
  waiter.on("exit", (code) => (waiterCode = code ?? -1));
  const holderClosed = once(holder.p, "close");
  const waiterClosed = once(waiter, "close");

  // Hold past the old 2s stale threshold; the live owner must stay untouched.
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(holder.p.exitCode, null);
  assert.equal(existsSync(dir + "/inside"), true);
  assert.equal(waiterOut.join("").includes("acquired"), false);
  assert.equal(waiterCode, null);
  assert.equal(await probe(t, dir, false), "failed:root busy");
  assert.equal(existsSync(dir + "/inside"), true);
  assert.equal(holder.p.exitCode, null);

  writeFileSync(stop, "");
  await holderClosed;
  await waiterClosed;
  assert.match(holder.out(), /released/);
  assert.equal(waiterCode, 0);
  assert.match(waiterOut.join(""), /acquired/);
  assert.deepEqual(
    (await import("node:fs")).readFileSync(log, "utf8").trim().split("\n"),
    ["holder-release", "waiter-acquire"],
  );
  assert.equal(existsSync(dir + "/inside"), false);
  assert.equal(existsSync(dir + ".lockdir"), false);
  if (process.platform === "darwin") {
    assert.equal(existsSync(lockPath(dir)), true);
    assert.equal(statSync(lockPath(dir)).mode & 0o777, 0o600);
  }
});
