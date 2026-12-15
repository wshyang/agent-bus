import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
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

test("managed: dump-frame via describe-first RPC, reads only", async (t) => {
  const l = lab("managed");
  const d = l.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  const packRef = seed(l);
  checkViews(l, packRef);
});
