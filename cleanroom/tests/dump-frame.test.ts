import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import type { Command, Data, Reply } from "../src/common.ts";
import {
  buildSnapshot,
  dumpFrame,
  VIEW_READS,
  type ReadFn,
} from "../src/views/dump.ts";
import { cellWidth, type ViewName } from "../src/views/render.ts";
import { lab, ready, val } from "./util.ts";

// Tasks 7.1/7.3 (ticket 31 ponytail one-shot): per-view read sets as
// data, exact commands issued per frame (spy below), `wait` never
// issued, and dual-mode (standalone + managed) dump-frame through the
// normal front door. Reads are not audited (service.ts audits writes
// only), so the dual-mode tests prove each read was consumed by
// seeding a distinguishable marker per read and asserting it renders;
// the spy tests pin the exact issued action sequences, and both modes
// run this same dumpFrame code path (only the transport differs).

const NOW = Date.UTC(2026, 11, 14, 12, 34, 56);
const MONO = 5_000_000;

function canned(): Record<string, Data> {
  return {
    board: {
      messages: [
        {
          id: "m1",
          at: NOW - 60000,
          from: "pi:AAAA",
          kind: "post",
          priority: "normal",
          subject: "hello dump",
          to: "board:lab",
          thread: "t1",
          cancelled: false,
          provenance: "attested",
          data: { untrustedText: "first body", artifact: "reports/weekly.md" },
        },
      ],
    },
    peers: {
      peers: [
        { id: "pi:AAAA", alias: "alice", inc: "i1", seen: NOW - 1000 },
        { id: "pi:BBBB", alias: "bob", inc: "i2", seen: NOW - 400000 },
      ],
    },
    "tasks.list": {
      run: "demo",
      tasks: [
        { id: "tk1", title: "done one", state: "done" },
        { id: "tk2", title: "working one", state: "working" },
      ],
    },
    "context.list": { items: ["ctx/base"] },
    "leader.status": {
      epoch: 3,
      holder: "pi:AAAA",
      expires: MONO + 60000,
      checkpoint: "",
    },
    "lease.list": {
      leases: [
        { resource: "board:lab", holder: "i2", expires: MONO + 120000 },
      ],
    },
  };
}

function spy(
  replies: Record<string, Data>,
  issued: string[],
): ReadFn {
  return async (cmd: Command): Promise<Reply> => {
    issued.push(cmd.action);
    const data = replies[cmd.action];
    assert.ok(data !== undefined, `unexpected read ${cmd.action}`);
    return { code: 0, data };
  };
}

const VIEWS: ViewName[] = ["board", "artifacts", "locks"];

test("read sets cover exactly the three views", () => {
  assert.deepEqual(Object.keys(VIEW_READS).sort(), [...VIEWS].sort());
});

for (const view of VIEWS) {
  test(`read set: ${view} issues exactly its reads, never wait`, async () => {
    const issued: string[] = [];
    const frame = await dumpFrame(
      spy(canned(), issued),
      view,
      60,
      24,
      () => NOW,
      () => MONO,
    );
    assert.deepEqual(issued, [...VIEW_READS[view]]);
    assert.ok(!issued.includes("wait"));
    const lines = frame.split("\n");
    assert.equal(lines.length, 24);
    for (const line of lines) assert.equal(cellWidth(line), 60);
    assert.ok(lines[0]?.startsWith(`${view} ·`), lines[0]);
  });
}

test("builder mapping: project, leader inc/expiry conversion, packs", () => {
  const replies = canned();
  const board = buildSnapshot("board", replies, NOW, MONO);
  assert.equal(board.project, "lab");
  assert.equal(board.posts[0]?.body, "first body");
  assert.equal(board.posts[0]?.artifact, "reports/weekly.md");
  // peers reply has no stopped field: closest mapping is 0.
  assert.equal(board.peers[0]?.stopped, 0);
  const locks = buildSnapshot("locks", replies, NOW, MONO);
  // locks set has no board read, so project falls back to "".
  assert.equal(locks.project, "");
  assert.deepEqual(locks.leader, {
    inc: "i1",
    epoch: 3,
    expires: NOW + 60000,
  });
  assert.equal(locks.leases[0]?.expires, NOW + 120000);
  const artifacts = buildSnapshot("artifacts", replies, NOW, MONO);
  assert.deepEqual(artifacts.artifacts, [{ ref: "ctx/base" }]);
  assert.deepEqual(
    artifacts.tasks.map((t) => t.state),
    ["done", "working"],
  );
});

test("invalid view/dimensions fail before any read is issued", async () => {
  const issued: string[] = [];
  const fn = spy(canned(), issued);
  await assert.rejects(
    dumpFrame(fn, "nope", 60, 24, () => NOW),
    /invalid view/,
  );
  await assert.rejects(
    dumpFrame(fn, "board", 19, 24, () => NOW),
    /invalid dimensions/,
  );
  await assert.rejects(
    dumpFrame(fn, "board", 60, 101, () => NOW),
    /invalid dimensions/,
  );
  assert.deepEqual(issued, []);
});

test("paging forwards to the single board read, exact action set", async () => {
  const posts = ["page1", "page2", "page3"].map((subject, i) => ({
    id: `m${i + 1}`,
    at: NOW - 60000,
    from: "pi:AAAA",
    kind: "post",
    priority: "normal",
    subject,
    to: "board:lab",
    thread: "t1",
    cancelled: false,
    provenance: "attested",
    data: { untrustedText: "body", artifact: null },
  }));
  const issued: { action: string; args: Record<string, string> }[] = [];
  const fn: ReadFn = async (cmd) => {
    issued.push({ action: cmd.action, args: { ...cmd.args } });
    if (cmd.action === "board") {
      const off = Number(cmd.args["offset"] ?? "0"),
        lim = Number(cmd.args["limit"] ?? "20");
      return { code: 0, data: { messages: posts.slice(off, off + lim) } };
    }
    return { code: 0, data: canned()[cmd.action] ?? {} };
  };
  const frame = await dumpFrame(fn, "board", 60, 24, () => NOW, () => MONO, {
    offset: "1",
    limit: "1",
  });
  assert.deepEqual(
    issued.map((i) => i.action),
    [...VIEW_READS["board"]],
  );
  assert.deepEqual(issued[0]?.args, { offset: "1", limit: "1" });
  assert.deepEqual(issued[1]?.args, {});
  assert.deepEqual(issued[2]?.args, {});
  assert.ok(frame.includes("page2"), frame);
  assert.ok(!frame.includes("page1"), frame);
  assert.ok(!frame.includes("page3"), frame);
});

test("invalid paging fails before any read is issued", async () => {
  for (const paging of [
    { offset: "x" },
    { offset: "-1" },
    { offset: "100001" },
    { limit: "0" },
    { limit: "21" },
    { limit: "1.5" },
  ]) {
    const issued: string[] = [];
    await assert.rejects(
      dumpFrame(spy(canned(), issued), "board", 60, 24, () => NOW, () => MONO, paging),
      /invalid integer/,
    );
    assert.deepEqual(issued, []);
  }
});

test("read failure propagates its code and stops the read set", async () => {
  const issued: string[] = [];
  const fn: ReadFn = async (cmd) => {
    issued.push(cmd.action);
    return cmd.action === "peers"
      ? { code: 1, data: { error: "boom" } }
      : { code: 0, data: canned()[cmd.action] ?? {} };
  };
  await assert.rejects(dumpFrame(fn, "board", 60, 24, () => NOW), /boom/);
  assert.deepEqual(issued, ["board", "peers"]);
});

type Lab = ReturnType<typeof lab>;

function seed(l: Lab): string {
  l.issue("a", "pi:x");
  l.issue("b", "pi:y");
  l.call("a", "post", "hello dump", "--subject", "hello dump");
  assert.equal(l.call("a", "leader", "claim")["epoch"], 1);
  l.call("a", "lease", "acquire", "src/**");
  l.call("a", "swarm", "init", "demo", "--epoch", "1");
  l.call("a", "tasks", "add", "x", "--epoch", "1");
  return val(l.call("a", "context", "create", "pack-body-xyz"));
}

function frameOf(
  l: Lab,
  view: ViewName,
  dim: string,
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(
    process.execPath,
    l.args("a", "board", "--dump-frame", dim, "--view", view),
    { encoding: "utf8", timeout: 8000 },
  );
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function checkViews(l: Lab, packRef: string): void {
  // board: board post + peers (count/alias) + tasks.list (progress).
  const board = frameOf(l, "board", "60x24");
  assert.equal(board.status, 0, board.stderr);
  const boardLines = board.stdout.replace(/\n$/, "").split("\n");
  assert.equal(boardLines.length, 24);
  for (const line of boardLines) assert.equal(cellWidth(line), 60);
  assert.ok(boardLines[0]?.startsWith("board · lab · "), boardLines[0]);
  assert.ok(board.stdout.includes("hello dump"));
  assert.ok(board.stdout.includes("progress 0/1 · peers 2"), board.stdout);
  assert.ok(board.stdout.includes("stalls 0"), board.stdout);
  // artifacts: + context.list pack ref.
  const artifacts = frameOf(l, "artifacts", "60x24");
  assert.equal(artifacts.status, 0, artifacts.stderr);
  assert.ok(artifacts.stdout.startsWith("artifacts · lab ·"));
  // pack refs are 64-char ids; the frame clips the line at 60 cells.
  assert.ok(artifacts.stdout.includes(packRef.slice(0, 40)), artifacts.stdout);
  // locks: leader.status (holder/epoch, mono expiry converted) + lease.list.
  const locks = frameOf(l, "locks", "60x12");
  assert.equal(locks.status, 0, locks.stderr);
  const lockLines = locks.stdout.replace(/\n$/, "").split("\n");
  assert.equal(lockLines.length, 12);
  for (const line of lockLines) assert.equal(cellWidth(line), 60);
  assert.ok(lockLines[0]?.startsWith("locks ·"), lockLines[0]);
  assert.match(locks.stdout, /Project Master: \S+ \(a\) · epoch 1/);
  assert.ok(locks.stdout.includes("src/**"), locks.stdout);
  assert.ok(!locks.stdout.includes("expired"), locks.stdout);
}

test("standalone: dump-frame renders snapshot views, reads only", () => {
  const l = lab();
  const packRef = seed(l);
  checkViews(l, packRef);
  // Below the 40x12 floor: too-small frame, clock-free/deterministic.
  const small = frameOf(l, "board", "20x4");
  assert.equal(small.status, 0, small.stderr);
  assert.equal(small.stdout, frameOf(l, "board", "20x4").stdout);
  assert.ok(small.stdout.includes("too small"));
  // Invalid dimensions/view refused at the front door.
  assert.equal(frameOf(l, "board", "-5x0").status, 2);
  const badView = spawnSync(
    process.execPath,
    l.args("a", "board", "--dump-frame", "60x24", "--view", "nope"),
    { encoding: "utf8", timeout: 8000 },
  );
  assert.equal(badView.status, 2, badView.stderr);
});

// R13 (P6 orig-wins): integer argv accepts a leading "+" via
// num() — dump-frame dimensions and inbox limit — while junk
// and negative values stay refused. R14 paired here: a
// non-integer epoch is refused (never silently accepted).
test("R13: +5-style integer argv accepted; junk/negative/non-integer-epoch refused", () => {
  const l = lab();
  seed(l);
  const plus = frameOf(l, "board", "+80x24");
  assert.equal(plus.status, 0, plus.stderr);
  assert.equal(plus.stdout.replace(/\n$/, "").split("\n").length, 24);
  const inbox = l.call("b", "inbox", "--limit", "+5");
  assert.ok(Array.isArray(inbox["messages"]));
  l.run("b", ["inbox", "--limit", "5x"], 2);
  l.run("b", ["inbox", "--limit", "-1"], 2);
  // Epoch acceptance-only numeric compare (coordinator ruling):
  // "+1"/"01" spellings of the live epoch 1 are accepted.
  l.run("a", ["leader", "checkpoint", "cp-plus", "--epoch", "+1"]);
  l.run("a", ["leader", "checkpoint", "cp-zero", "--epoch", "01"]);
  // Non-integer epoch: refused as stale epoch (domain code 6).
  l.run("a", ["leader", "checkpoint", "cp", "--epoch", "abc"], 6);
  l.run("a", ["leader", "checkpoint", "cp", "--epoch", "1x"], 6);
});

test("managed: dump-frame via describe-first RPC, reads only", async (t) => {
  const l = lab("managed");
  const d = l.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  const packRef = seed(l);
  checkViews(l, packRef);
});

// Tier-2 HIGH regression: `-builtin:views` must register (not be
// "unknown builtin") and refuse both dump spellings in both modes,
// while plain board JSON (builtin:messaging) still works.
function viewsOffHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ext-views-")));
  chmodSync(home, 0o700);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ extensions: ["-builtin:views"] }),
    { mode: 0o600 },
  );
  return home;
}

async function exerciseViewsOff(t: TestContext, mode: string) {
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = viewsOffHome();
  t.after(() => {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  });
  const l = lab(mode);
  if (mode === "managed") {
    const d = l.child("op", "daemon", "start");
    t.after(() => d.kill());
    await ready(d);
  }
  l.issue("a", "pi:x");
  l.issue("b", "pi:y");
  l.call("a", "post", "hello dump", "--subject", "hello dump");
  // Registered, not unknown: the writer's load report lists it disabled.
  const status = z
    .object({
      extensions: z.array(
        z.object({ name: z.string(), state: z.string() }),
      ),
    })
    .parse(l.call("op", "extensions", "status"));
  const views = status.extensions.find((e) => e.name === "builtin:views");
  assert.ok(views, "builtin:views missing from load report");
  assert.equal(views.state, "disabled");
  // Both dump spellings refused before any read renders a frame.
  for (const extra of [["--dump-frame", "60x24"], ["--tui"]]) {
    const r = spawnSync(process.execPath, l.args("a", "board", ...extra), {
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /builtin:views disabled/);
    assert.equal(r.stdout, "");
  }
  // Plain board reads still work.
  const board = l.call("a", "board");
  assert.match(JSON.stringify(board), /hello dump/);
}

test("standalone: -builtin:views refuses dump, board JSON ok", async (t) => {
  await exerciseViewsOff(t, "standalone");
});

test("managed: -builtin:views refuses dump, board JSON ok", async (t) => {
  await exerciseViewsOff(t, "managed");
});

test("standalone: dump-frame honours board offset/limit paging", () => {
  const l = lab();
  l.issue("a", "pi:x");
  for (const s of ["page1", "page2", "page3"])
    l.call("a", "post", s, "--subject", s);
  const r = spawnSync(
    process.execPath,
    l.args(
      "a",
      "board",
      "--dump-frame",
      "60x24",
      "--view",
      "board",
      "--offset",
      "1",
      "--limit",
      "1",
    ),
    { encoding: "utf8", timeout: 8000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("page2"), r.stdout);
  assert.ok(!r.stdout.includes("page1"), r.stdout);
  assert.ok(!r.stdout.includes("page3"), r.stdout);
  // Invalid paging refused at the front door, no frame.
  const bad = spawnSync(
    process.execPath,
    l.args("a", "board", "--dump-frame", "60x24", "--offset", "x"),
    { encoding: "utf8", timeout: 8000 },
  );
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /invalid integer/);
  assert.equal(bad.stdout, "");
});
