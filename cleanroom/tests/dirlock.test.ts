import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { temp } from "./util.ts";

const common = new URL("../src/common.ts", import.meta.url).href;

interface RunResult {
  code: number;
  out: string;
  err: string;
}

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

async function waitLine(
  t: TestContext,
  script: string,
  env: Record<string, string>,
  line: string,
): Promise<ReturnType<typeof spawn>> {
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
  p.stderr?.on("data", (d) => (err += String(d)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("worker timeout; stdout=" + out + " stderr=" + err)),
      30_000,
    );
    p.stdout?.on("data", (d) => {
      out += String(d);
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
  return p;
}

test("dirLock multi-process contention: no raw errors, no double holders", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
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
      worker(t, script, { LOCK_DIR: dir, LOCK_CYCLES: "1000" }),
    ),
  );
  for (const r of results) {
    assert.equal(r.code, 0, "worker failed: " + r.err);
    assert.doesNotMatch(r.err, /ENOENT/);
  }
  assert.equal(existsSync(dir + "/inside"), false);
  assert.equal(existsSync(dir + ".lockdir"), false);
});

test("dirLock stale steal: exactly one concurrent stealer acquires; live holder kept", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const holderScript = `
    import { dirLock } from ${JSON.stringify(common)};
    const release = dirLock(process.env.LOCK_DIR);
    console.log("locked");
    setInterval(() => {}, 1000);
  `;
  const dead = await waitLine(t, holderScript, { LOCK_DIR: dir }, "locked");
  const deadPid = dead.pid;
  const deadExited = once(dead, "exit");
  dead.kill("SIGKILL");
  await deadExited;
  assert.equal(existsSync(dir + ".lockdir/pid"), true);
  assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(deadPid));

  const readyDir = temp();
  const startPath = join(readyDir, "start");
  const stealScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { existsSync, unlinkSync, writeFileSync } from "node:fs";
    writeFileSync(process.env.READY + "/" + process.pid, "");
    while (!existsSync(process.env.START))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      writeFileSync(process.env.LOCK_DIR + "/inside", String(process.pid), { flag: "wx" });
      console.log("acquired");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      unlinkSync(process.env.LOCK_DIR + "/inside");
      release();
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
  const stealers = Array.from({ length: 8 }, () =>
    worker(t, stealScript, {
      LOCK_DIR: dir,
      READY: readyDir,
      START: startPath,
    }),
  );
  const readyDeadline = Date.now() + 30_000;
  while (readdirSync(readyDir).length < 8 && Date.now() < readyDeadline)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(readdirSync(readyDir).length, 8);
  writeFileSync(startPath, "");
  const results = await Promise.all(stealers);
  const acquired = results.filter((r) => r.out.includes("acquired"));
  assert.equal(acquired.length, 1, results.map((r) => r.out + r.err).join("\n"));
  for (const r of results) {
    assert.doesNotMatch(r.err, /ENOENT|EEXIST/);
    if (r !== acquired[0])
      assert.match(r.out, /failed:root busy/);
  }
  assert.equal(existsSync(dir + "/inside"), false);
  assert.equal(existsSync(dir + ".lockdir"), false);

  // Live holder must not be stolen even when the lockdir is old.
  const liveStop = join(temp(), "release");
  const liveScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { existsSync, writeFileSync } from "node:fs";
    const release = dirLock(process.env.LOCK_DIR);
    writeFileSync(process.env.LOCK_DIR + "/holderpid", String(process.pid));
    console.log("locked");
    while (!existsSync(process.env.STOP))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    release();
  `;
  const live = await waitLine(
    t,
    liveScript,
    { LOCK_DIR: dir, STOP: liveStop },
    "locked",
  );
  const holderPid = readFileSync(dir + "/holderpid", "utf8");
  const old = new Date(Date.now() - 5000);
  utimesSync(dir + ".lockdir", old, old);
  const challenger = await worker(
    t,
    `
      import { dirLock } from ${JSON.stringify(common)};
      try {
        dirLock(process.env.LOCK_DIR, false);
        console.log("acquired");
      } catch (e) {
        console.log("failed:" + (e instanceof Error ? e.message : String(e)));
      }
    `,
    { LOCK_DIR: dir },
  );
  assert.equal(challenger.out.trim(), "failed:root busy");
  assert.equal(existsSync(dir + ".lockdir"), true);
  assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), holderPid);
  writeFileSync(liveStop, "");
  await once(live, "exit");
  assert.equal(existsSync(dir + ".lockdir"), false);

  // Deterministic stale-removal race: a competing stealer removes the stale
  // lockdir between our EEXIST and pid read. Old code surfaced raw ENOENT.
  const raceDir = join(temp(), "race");
  mkdirSync(raceDir);
  mkdirSync(raceDir + ".lockdir", { mode: 0o700 });
  writeFileSync(raceDir + ".lockdir/pid", String(deadPid));
  const raceScript = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const lockPath = process.env.LOCK_DIR + ".lockdir";
    const origMkdir = fs.mkdirSync;
    fs.mkdirSync = (p, ...rest) => {
      try {
        return origMkdir(p, ...rest);
      } catch (e) {
        if (p === lockPath && e instanceof Error && "code" in e && e.code === "EEXIST")
          fs.rmSync(lockPath, { recursive: true, force: true });
        throw e;
      }
    };
    syncBuiltinESMExports();
    const { dirLock } = await import(${JSON.stringify(common)});
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
  const race = await worker(t, raceScript, { LOCK_DIR: raceDir });
  assert.equal(race.code, 0, race.err);
  assert.equal(race.err, "");
  assert.equal(race.out.trim(), "acquired");
  assert.equal(existsSync(raceDir + ".lockdir"), false);
});

test("dirLock stale steal restores a live replacement when verification fails (deterministic)", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const dead = await worker(t, "console.log(process.pid);", {});
  const deadPid = Number(dead.out.trim());
  mkdirSync(dir + ".lockdir", { mode: 0o700 });
  writeFileSync(dir + ".lockdir/pid", String(deadPid));
  const old = new Date(Date.now() - 5000);
  utimesSync(dir + ".lockdir", old, old);
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const lockPath = process.env.LOCK_DIR + ".lockdir";
    const livePid = Number(process.env.LIVE_PID);
    const origRename = fs.renameSync;
    let injected = false, restored = false;
    fs.renameSync = (src, dst) => {
      if (!injected && src === lockPath && String(dst).startsWith(lockPath + ".stale-")) {
        injected = true;
        fs.rmSync(src, { recursive: true, force: true });
        fs.mkdirSync(src, { mode: 0o700 });
        fs.writeFileSync(src + "/pid", String(livePid));
        return origRename(src, dst);
      }
      if (injected && String(src).startsWith(lockPath + ".stale-") && dst === lockPath)
        restored = true;
      return origRename(src, dst);
    };
    syncBuiltinESMExports();
    const { dirLock } = await import(${JSON.stringify(common)});
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)) + ":restored=" + restored);
    }
  `;
  const r = await worker(t, script, {
    LOCK_DIR: dir,
    LIVE_PID: String(process.pid),
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.equal(r.out.trim(), "failed:root busy:restored=true");
  assert.equal(existsSync(dir + ".lockdir"), true);
  assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(process.pid));
});

test("dirLock stale steal fails conflict when a live replacement occupies lockdir (deterministic)", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const dead = await worker(t, "console.log(process.pid);", {});
  const deadPid = Number(dead.out.trim());
  mkdirSync(dir + ".lockdir", { mode: 0o700 });
  writeFileSync(dir + ".lockdir/pid", String(deadPid));
  const old = new Date(Date.now() - 5000);
  utimesSync(dir + ".lockdir", old, old);
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const lockPath = process.env.LOCK_DIR + ".lockdir";
    const livePid = Number(process.env.LIVE_PID);
    const origRename = fs.renameSync;
    let injected = false;
    fs.renameSync = (src, dst) => {
      if (!injected && src === lockPath && String(dst).startsWith(lockPath + ".stale-")) {
        injected = true;
        fs.rmSync(src, { recursive: true, force: true });
        fs.mkdirSync(src, { mode: 0o700 });
        fs.writeFileSync(src + "/pid", String(livePid));
        origRename(src, dst);
        fs.mkdirSync(lockPath, { mode: 0o700 });
        fs.writeFileSync(lockPath + "/pid", String(livePid));
        return;
      }
      return origRename(src, dst);
    };
    syncBuiltinESMExports();
    const { dirLock } = await import(${JSON.stringify(common)});
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
  const r = await worker(t, script, {
    LOCK_DIR: dir,
    LIVE_PID: String(process.pid),
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.equal(r.out.trim(), "failed:lock steal conflict");
  assert.equal(existsSync(dir + ".lockdir"), true);
  assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(process.pid));
});

test("dirLock planted dead-pid churn: no overlapping holders, no raw errors", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const dead = await worker(t, "console.log(process.pid);", {});
  assert.equal(dead.code, 0);
  const deadPid = Number(dead.out.trim());
  assert.throws(() => process.kill(deadPid, 0));
  const logPath = join(temp(), "events.log");
  const stopPath = join(temp(), "stop");
  const readyPath = join(temp(), "planted");
  const workerScript = `
    import { dirLock } from ${JSON.stringify(common)};
    import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
    const dir = process.env.LOCK_DIR;
    const log = process.env.LOG;
    const id = process.env.WORKER;
    const acquire = () => {
      const deadline = Date.now() + 30000;
      for (;;) {
        try {
          return dirLock(dir);
        } catch (e) {
          if (
            e instanceof Error &&
            e.message === "root busy" &&
            Date.now() < deadline
          ) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
            continue;
          }
          throw e;
        }
      }
    };
    for (let i = 0; i < Number(process.env.CYCLES); i++) {
      const release = acquire();
      try {
        writeFileSync(dir + "/inside", id, { flag: "wx" });
        appendFileSync(log, "enter " + id + " " + i + "\\n");
        const until = performance.now() + 2;
        while (performance.now() < until) {}
        appendFileSync(log, "exit " + id + " " + i + "\\n");
        unlinkSync(dir + "/inside");
      } finally {
        release();
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  `;
  const planterScript = `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    const lock = process.env.LOCK_DIR + ".lockdir";
    const dead = Number(process.env.DEAD_PID);
    let planted = 0;
    while (!existsSync(process.env.STOP)) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        try {
          writeFileSync(lock + "/pid", String(dead));
          planted++;
          if (planted === 1) writeFileSync(process.env.READY, "");
        } catch {}
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    console.log("planted:" + planted);
  `;
  const planter = worker(t, planterScript, {
    LOCK_DIR: dir,
    DEAD_PID: String(deadPid),
    STOP: stopPath,
    READY: readyPath,
  });
  const readyDeadline = Date.now() + 30_000;
  while (!existsSync(readyPath) && Date.now() < readyDeadline)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(existsSync(readyPath), true, "planter did not plant initial dead lock");
  const runs = Array.from({ length: 4 }, (_, i) =>
    worker(t, workerScript, {
      LOCK_DIR: dir,
      LOG: logPath,
      WORKER: String(i),
      CYCLES: "30",
    }),
  );
  const results = await Promise.all(runs);
  writeFileSync(stopPath, "");
  const planted = await planter;
  for (const r of [...results, planted]) {
    assert.equal(r.code, 0, "worker failed: " + r.err);
    assert.equal(r.err, "");
  }
  const match = /planted:(\d+)/.exec(planted.out);
  assert.ok(match && Number(match[1]) > 0, planted.out);
  const lines = readFileSync(logPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 240);
  let active = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const [kind, id, cycle] = line.split(" ");
    if (i % 2 === 0) {
      assert.equal(kind, "enter", (lines[i - 1] ?? "") + " / " + line);
      active = id + " " + cycle;
    } else {
      assert.equal(kind, "exit", line);
      assert.equal(id + " " + cycle, active, "overlapping enter/exit");
    }
  }
  assert.equal(existsSync(dir + "/inside"), false);
});

test("dirLock pidless stale lockdir: fresh is not stolen, old is safely stolen", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  mkdirSync(dir + ".lockdir", { mode: 0o700 });
  const probe = `
    import { dirLock } from ${JSON.stringify(common)};
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
  const fresh = await worker(t, probe, { LOCK_DIR: dir });
  assert.equal(fresh.code, 0, fresh.err);
  assert.equal(fresh.err, "");
  assert.equal(fresh.out.trim(), "failed:root busy");
  assert.equal(existsSync(dir + ".lockdir"), true);

  const old = new Date(Date.now() - 5000);
  utimesSync(dir + ".lockdir", old, old);
  const stale = await worker(t, probe, { LOCK_DIR: dir });
  assert.equal(stale.code, 0, stale.err);
  assert.equal(stale.err, "");
  assert.equal(stale.out.trim(), "acquired");
  assert.equal(existsSync(dir + ".lockdir"), false);
  assert.equal(
    readdirSync(dirname(dir)).filter((n) => n.includes(".new-")).length,
    0,
  );
});

test("dirLock creation publishes pid atomically and cleans its temp dir", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const { dirLock } = await import("../src/common.ts");
  const release = dirLock(dir);
  try {
    assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(process.pid));
    const r = await worker(
      t,
      `
        import { dirLock } from ${JSON.stringify(common)};
        try {
          dirLock(process.env.LOCK_DIR, false);
          console.log("acquired");
        } catch (e) {
          console.log("failed:" + (e instanceof Error ? e.message : String(e)));
        }
      `,
      { LOCK_DIR: dir },
    );
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, "");
    assert.equal(r.out.trim(), "failed:root busy");
    assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(process.pid));
    assert.equal(
      readdirSync(dirname(dir)).filter((n) => n.includes(".new-")).length,
      0,
    );
  } finally {
    release();
  }
  assert.equal(existsSync(dir + ".lockdir"), false);
});

test("dirLock clearGuard preserves a freshly replaced guard file (deterministic)", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const guard = dir + ".lockdir.steal";
  const dead = await worker(t, "console.log(process.pid);", {});
  const deadPid = Number(dead.out.trim());
  writeFileSync(guard, String(deadPid));
  const old = new Date(Date.now() - 5000);
  utimesSync(guard, old, old);
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const guard = process.env.GUARD;
    const livePid = Number(process.env.LIVE_PID);
    const origRename = fs.renameSync, origUnlink = fs.unlinkSync;
    let replaced = false;
    const replace = () => {
      fs.rmSync(guard, { force: true });
      fs.writeFileSync(guard, String(livePid));
    };
    fs.renameSync = (src, dst) => {
      if (!replaced && src === guard && String(dst).includes(".drop-")) {
        replaced = true;
        replace();
      }
      return origRename(src, dst);
    };
    fs.unlinkSync = (src) => {
      if (!replaced && src === guard) {
        replaced = true;
        replace();
      }
      return origUnlink(src);
    };
    syncBuiltinESMExports();
    const { dirLock } = await import(${JSON.stringify(common)});
    try {
      const release = dirLock(process.env.LOCK_DIR, false);
      release();
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)) + ":replaced=" + replaced);
    }
  `;
  const r = await worker(t, script, {
    LOCK_DIR: dir,
    GUARD: guard,
    LIVE_PID: String(process.pid),
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.equal(r.out.trim(), "failed:root busy:replaced=true");
  assert.equal(existsSync(guard), true);
  assert.equal(readFileSync(guard, "utf8").trim(), String(process.pid));

  const clearDir = join(temp(), "clear");
  mkdirSync(clearDir);
  const staleGuard = clearDir + ".lockdir.steal";
  writeFileSync(staleGuard, String(deadPid));
  utimesSync(staleGuard, old, old);
  const clearScript = `
    const { dirLock } = await import(${JSON.stringify(common)});
    try {
      dirLock(process.env.LOCK_DIR, false);
      console.log("acquired");
    } catch (e) {
      console.log("failed:" + (e instanceof Error ? e.message : String(e)));
    }
  `;
  const cleared = await worker(t, clearScript, { LOCK_DIR: clearDir });
  assert.equal(cleared.code, 0, cleared.err);
  assert.equal(cleared.err, "");
  assert.equal(cleared.out.trim(), "failed:root busy");
  assert.equal(existsSync(staleGuard), false);
});

test("dirLock release checks ownership of a replaced lockdir", async (t) => {
  const dir = join(temp(), "root");
  mkdirSync(dir);
  const { dirLock } = await import("../src/common.ts");
  const oldRelease = dirLock(dir);
  rmSync(dir + ".lockdir", { recursive: true, force: true });
  const holderScript = `
    import { dirLock } from ${JSON.stringify(common)};
    const release = dirLock(process.env.LOCK_DIR);
    console.log("locked");
    setInterval(() => {}, 1000);
  `;
  const live = await waitLine(t, holderScript, { LOCK_DIR: dir }, "locked");
  assert.equal(existsSync(dir + ".lockdir/pid"), true);
  oldRelease();
  assert.equal(existsSync(dir + ".lockdir/pid"), true);
  assert.equal(readFileSync(dir + ".lockdir/pid", "utf8").trim(), String(live.pid));
  const liveExited = once(live, "exit");
  live.kill("SIGKILL");
  await liveExited;
});
