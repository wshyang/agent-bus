import {
  snapshot as snapshotSchema,
  type Snapshot,
  type UiState,
} from "../../../src/views/render.ts";

export const NOW = Date.UTC(2026, 11, 14, 12, 34, 56);

export function makeSnapshot(opts: { worktrees?: boolean } = {}): Snapshot {
  const base = {
    project: "lab",
    peers: [
      { id: "pi:AAAA", alias: "alice", inc: "i1", seen: NOW - 1000, stopped: 0 },
      { id: "pi:BBBB", alias: "bob", inc: "i2", seen: NOW - 400000, stopped: 0 },
      {
        id: "pi:CCCC",
        alias: "carol",
        inc: "i3",
        seen: NOW - 1000,
        stopped: NOW - 500000,
      },
    ],
    posts: [
      {
        id: "m1",
        at: NOW - 7200000,
        from: "pi:AAAA",
        kind: "post",
        priority: "normal",
        subject: "hello board",
        body: "first board post",
        artifact: "reports/weekly.md",
        provenance: "attested",
        cancelled: false,
        thread: "t1",
      },
      {
        id: "m2",
        at: NOW - 120000,
        from: "pi:BBBB",
        kind: "query",
        priority: "urgent",
        subject: "\x1b[31m紧急警报\x1b[0m this subject is long enough to clip \u0007ok",
        body: "first line\nsecond \x1b[2Jline\nthird",
        artifact: null,
        provenance: "unverified",
        cancelled: false,
        thread: "t2",
      },
      {
        id: "m3",
        at: NOW - 90000000,
        from: "pi:CCCC",
        kind: "risk",
        priority: "normal",
        subject: "muted note",
        body: "muted body",
        artifact: null,
        provenance: "muted",
        cancelled: false,
        thread: "t3",
      },
      {
        id: "m4",
        at: NOW - 60000,
        from: "pi:AAAA",
        kind: "task.assign",
        priority: "low",
        subject: "cancelled thing",
        body: "gone",
        artifact: null,
        provenance: "granted",
        cancelled: true,
        thread: "t4",
      },
    ],
    artifacts: [
      {
        ref: "ctx/base",
        name: "/home/someone/secret/base-pack.json",
        at: NOW - 600000,
        kind: "context",
      },
      { ref: "plain-ref", at: NOW - 86400000 },
    ],
    tasks: [
      { id: "tk1", title: "done one", state: "done", artifact: "out/result.txt", at: NOW - 300000 },
      { id: "tk2", title: "working one", state: "working" },
      { id: "tk3", title: "done two", state: "done" },
    ],
    leader: { inc: "i1", epoch: 3, expires: NOW + 600000 },
    leases: [
      { resource: "board:lab", holder: "i2", expires: NOW + 120000 },
      { resource: "wt/s3", holder: "i9", expires: NOW - 1000 },
    ],
    worktrees:
      opts.worktrees === false
        ? undefined
        : [
            {
              name: "/Users/x/Downloads/agent-bus-wt/s3-frame-render",
              branch: "cleanroom/p1-s3-frame-render",
            },
          ],
  };
  return snapshotSchema.parse(base);
}

export interface FrameCase {
  name: string;
  ui: UiState;
  width: number;
  height: number;
  worktrees?: boolean;
}

export const CASES: FrameCase[] = [
  { name: "board", ui: { view: "board" }, width: 40, height: 12 },
  { name: "board-overview", ui: { view: "board" }, width: 60, height: 24 },
  {
    name: "board-expanded",
    ui: { view: "board", focus: 2, expanded: true },
    width: 50,
    height: 14,
  },
  {
    name: "board-filter",
    ui: { view: "board", filter: "alice" },
    width: 40,
    height: 12,
  },
  { name: "artifacts", ui: { view: "artifacts" }, width: 50, height: 12 },
  { name: "locks", ui: { view: "locks" }, width: 60, height: 12 },
  {
    name: "locks-nowt",
    ui: { view: "locks" },
    width: 60,
    height: 12,
    worktrees: false,
  },
  { name: "too-small", ui: { view: "board" }, width: 20, height: 4 },
  { name: "too-small-39", ui: { view: "board" }, width: 39, height: 12 },
];
