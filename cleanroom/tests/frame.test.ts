import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  cellWidth,
  DUMP_MAX_HEIGHT,
  DUMP_MAX_WIDTH,
  DUMP_MIN_HEIGHT,
  DUMP_MIN_WIDTH,
  FRAME_MIN_HEIGHT,
  FRAME_MIN_WIDTH,
  renderFrame,
  type UiState,
} from "../src/views/render.ts";
import { CASES, makeSnapshot, NOW } from "./fixtures/frames/scenarios.ts";

const clock = (): number => NOW;
const snap = makeSnapshot();

function fixtureText(name: string): Promise<string> {
  const url = new URL(`./fixtures/frames/${name}.txt`, import.meta.url);
  return readFile(url, "utf8").then((s) => s.replace(/\n$/, ""));
}

for (const c of CASES) {
  test(`golden frame: ${c.name} (${c.width}x${c.height})`, async () => {
    const frame = renderFrame(
      makeSnapshot(c.worktrees === false ? { worktrees: false } : {}),
      c.ui,
      c.width,
      c.height,
      clock,
    );
    assert.equal(frame, await fixtureText(c.name));
  });
}

test("every frame is exactly height lines of exactly width cells", () => {
  const views: UiState[] = [
    { view: "board" },
    { view: "board", focus: 2, expanded: true },
    { view: "artifacts", focus: 1 },
    { view: "locks" },
  ];
  const sizes: Array<[number, number]> = [
    [40, 12],
    [41, 13],
    [60, 23],
    [60, 24],
    [80, 30],
    [20, 4],
    [39, 12],
    [40, 11],
    [7, 3],
    [1, 1],
  ];
  for (const ui of views) {
    for (const [w, h] of sizes) {
      const lines = renderFrame(snap, ui, w, h, clock).split("\n");
      assert.equal(lines.length, h, `${ui.view} ${w}x${h} line count`);
      for (const line of lines) {
        assert.equal(cellWidth(line), w, `${ui.view} ${w}x${h}: ${JSON.stringify(line)}`);
      }
    }
  }
});

test("malformed sizes throw", () => {
  for (const [w, h] of [
    [0, 12],
    [40, 0],
    [-1, 12],
    [40.5, 12],
    [Number.NaN, 12],
  ] as const) {
    assert.throws(
      () => renderFrame(snap, { view: "board" }, w, h, clock),
      RangeError,
    );
  }
});

test("too small below the 40x12 floor, normal at it", () => {
  const small = renderFrame(snap, { view: "board" }, 20, 4, clock).split("\n");
  assert.equal(small.length, 4);
  assert.ok(small.some((l) => l.includes("too small")));
  const atFloor = renderFrame(snap, { view: "board" }, 40, 12, clock);
  assert.ok(!atFloor.includes("too small"));
  assert.ok(atFloor.startsWith("board · lab · 12:34:56"));
});

test("deterministic for identical inputs; clock is the only time source", () => {
  const a = renderFrame(snap, { view: "board" }, 60, 24, clock);
  const b = renderFrame(snap, { view: "board" }, 60, 24, clock);
  assert.equal(a, b);
  const later = renderFrame(snap, { view: "board" }, 60, 24, () => NOW + 61000);
  assert.notEqual(a, later);
  assert.ok(later.startsWith("board · lab · 12:35:57"));
});

test("control and escape sequences never reach the frame", () => {
  const frame = renderFrame(snap, { view: "board", focus: 2, expanded: true }, 50, 14, clock);
  assert.ok(!frame.includes("\x1b"));
  assert.ok(!frame.includes("\u0007"));
  assert.ok(frame.includes("red alert!") || frame.includes("紧急"));
});

test("hostile peer alias is stripped in board and locks frames", () => {
  const hostile = makeSnapshot();
  const alice = hostile.peers.find((p) => p.id === "pi:AAAA");
  assert.ok(alice !== undefined);
  alice.alias = "\x1b[2Jevil\u2028\u2066\u0007";
  const board = renderFrame(hostile, { view: "board" }, 60, 24, clock);
  assert.ok(!board.includes("\x1b"), "board ESC");
  assert.ok(!board.includes("\u2028"), "board U+2028");
  assert.ok(!board.includes("\u2066"), "board U+2066");
  assert.ok(!board.includes("\u0007"), "board BEL");
  assert.ok(board.includes("evil"), "board keeps visible alias text");
  const locks = renderFrame(hostile, { view: "locks" }, 60, 12, clock);
  assert.ok(!locks.includes("\x1b"), "locks ESC");
  assert.ok(!locks.includes("\u2028"), "locks U+2028");
  assert.ok(locks.includes("evil"), "locks keeps visible alias text");
});

test("sizes above dump bounds throw", () => {
  assert.throws(
    () => renderFrame(snap, { view: "board" }, DUMP_MAX_WIDTH + 1, 12, clock),
    RangeError,
  );
  assert.throws(
    () => renderFrame(snap, { view: "board" }, 40, DUMP_MAX_HEIGHT + 1, clock),
    RangeError,
  );
});

test("malformed snapshot is rejected before render", () => {
  const bad = { ...snap, bogus: 1 };
  assert.throws(() => renderFrame(bad, { view: "board" }, 60, 24, clock));
});

test("provenance markers shown; muted posts not hidden", () => {
  const frame = renderFrame(snap, { view: "board" }, 60, 24, clock);
  for (const marker of ["[attested]", "[unverified]", "[muted]", "[granted]"]) {
    assert.ok(frame.includes(marker), marker);
  }
  assert.ok(frame.includes("muted note"));
  assert.ok(frame.includes("[cancelled]"));
});

test("overview strip collapses below 24 rows", () => {
  const narrow = renderFrame(snap, { view: "board" }, 60, 23, clock);
  assert.ok(!narrow.includes("stalls"));
  const tall = renderFrame(snap, { view: "board" }, 60, 24, clock);
  assert.ok(tall.includes("stalls 1 · progress 2/3 · peers 3"));
});

test("host paths never render in artifacts or locks", () => {
  const artifacts = renderFrame(snap, { view: "artifacts" }, 50, 12, clock);
  assert.ok(!artifacts.includes("/home/someone"));
  assert.ok(artifacts.includes("base-pack.json"));
  assert.ok(artifacts.includes("weekly.md"));
  assert.ok(artifacts.includes("result.txt"));
  const locks = renderFrame(snap, { view: "locks" }, 60, 12, clock);
  assert.ok(!locks.includes("/Users/x"));
  assert.ok(locks.includes("s3-frame-render"));
  assert.ok(locks.includes("Project Master: i1 (alice) · epoch 3"));
});

test("focus clamps to the last item", () => {
  const clamped = renderFrame(snap, { view: "board", focus: 99 }, 40, 12, clock);
  const last = renderFrame(snap, { view: "board", focus: 3 }, 40, 12, clock);
  assert.equal(clamped, last);
});

test("dump bounds follow ticket 22", () => {
  assert.equal(DUMP_MIN_WIDTH, 20);
  assert.equal(DUMP_MAX_WIDTH, 240);
  assert.equal(DUMP_MIN_HEIGHT, 4);
  assert.equal(DUMP_MAX_HEIGHT, 100);
  assert.equal(FRAME_MIN_WIDTH, 40);
  assert.equal(FRAME_MIN_HEIGHT, 12);
});
