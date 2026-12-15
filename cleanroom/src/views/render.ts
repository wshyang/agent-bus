import { z } from "zod";

// Pure frame renderer (ticket 22, task 7.2). The frame is a pure function of
// (snapshot, UI state, width, height, clock): no ANSI, no I/O, no ambient
// time. Every line is exactly `width` terminal cells; the frame is exactly
// `height` lines. All snapshot text is untrusted: control and escape
// sequences are stripped before layout, and clipping is grapheme- and
// width-safe (wide characters are never split).

export const FRAME_MIN_WIDTH = 40;
export const FRAME_MIN_HEIGHT = 12;
export const DUMP_MIN_WIDTH = 20;
export const DUMP_MAX_WIDTH = 240;
export const DUMP_MIN_HEIGHT = 4;
export const DUMP_MAX_HEIGHT = 100;
const OVERVIEW_MIN_HEIGHT = 24;
const STALL_MS = 300000;

const time = z.int().nonnegative();
const text = z.string();

export const viewName = z.enum(["board", "artifacts", "locks"]);
export type ViewName = z.infer<typeof viewName>;

const peerRow = z.strictObject({
  id: text,
  alias: text,
  inc: text,
  seen: time,
  stopped: time,
});
const postRow = z.strictObject({
  id: text,
  at: time,
  from: text,
  kind: text,
  priority: z.enum(["urgent", "normal", "low"]),
  subject: text,
  body: text,
  artifact: text.nullable(),
  provenance: z.enum(["attested", "granted", "muted", "unverified"]),
  cancelled: z.boolean(),
  thread: text,
});
const packRow = z.strictObject({
  ref: text,
  name: text.optional(),
  at: time.optional(),
  kind: text.optional(),
});
const taskRow = z.strictObject({
  id: text,
  title: text,
  state: z.enum([
    "pending",
    "working",
    "in_review",
    "waiting_on_peer",
    "blocked",
    "done",
    "failed",
    "cancelled",
  ]),
  artifact: text.optional(),
  at: time.optional(),
});
const leaseRow = z.strictObject({
  resource: text,
  holder: text,
  expires: time,
});
const worktreeRow = z.strictObject({ name: text, branch: text });

export const snapshot = z.strictObject({
  project: text,
  peers: peerRow.array(),
  posts: postRow.array(),
  artifacts: packRow.array(),
  tasks: taskRow.array(),
  leader: z
    .strictObject({ inc: text, epoch: time, expires: time })
    .nullable(),
  leases: leaseRow.array(),
  worktrees: worktreeRow.array().optional(),
});
export type Snapshot = z.infer<typeof snapshot>;
type PeerRow = z.infer<typeof peerRow>;

export const uiState = z.strictObject({
  view: viewName,
  focus: z.int().nonnegative().optional(),
  filter: text.nullable().optional(),
  expanded: z.boolean().optional(),
});
export type UiState = z.infer<typeof uiState>;
export type Clock = () => number;

// --- text hygiene -----------------------------------------------------------

const ESCAPES =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*(?:\x1b\\)|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]/g;
// C0 (except tab, handled first), DEL, C1, and bidi controls.
const CONTROLS =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u206f]/g;

export function stripControls(value: string): string {
  return value
    .replaceAll("\t", " ")
    .replace(ESCAPES, "")
    .replace(CONTROLS, "");
}

// --- grapheme width ---------------------------------------------------------

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    (cp >= 0x1f000 && cp <= 0x1f02f) ||
    (cp >= 0x1f0a0 && cp <= 0x1f0ff) ||
    (cp >= 0x1f100 && cp <= 0x1f1ff) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) ||
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06ed) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200b ||
    cp === 0x2060 ||
    cp === 0xfeff
  );
}

function graphemeWidth(cluster: string): number {
  let width = 0;
  for (const ch of cluster) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isWide(cp)) width = Math.max(width, 2);
    else if (!isZeroWidth(cp)) width = Math.max(width, 1);
    if (cp === 0xfe0f) width = Math.max(width, 2);
  }
  return width;
}

/** Terminal cell width of a string, counted per grapheme cluster. */
export function cellWidth(value: string): number {
  let width = 0;
  for (const part of segmenter.segment(value)) width += graphemeWidth(part.segment);
  return width;
}

function graphemes(value: string): string[] {
  return Array.from(segmenter.segment(value), (p) => p.segment);
}

// --- grid -------------------------------------------------------------------

type Grid = string[][];

function blankGrid(width: number, height: number): Grid {
  return Array.from({ length: height }, () =>
    Array.from({ length: width }, () => " "),
  );
}

/** Writes one logical line at (row, col); returns the next free column. */
function putLine(
  grid: Grid,
  row: number,
  col: number,
  value: string,
  width: number,
): { col: number; clipped: boolean } {
  const cells = grid[row];
  if (cells === undefined) return { col, clipped: false };
  let clipped = false;
  for (const cluster of graphemes(value)) {
    const cw = graphemeWidth(cluster);
    if (cw === 0) continue;
    if (col + cw > width) {
      clipped = true;
      continue;
    }
    cells[col] = cluster;
    if (cw === 2) cells[col + 1] = "";
    col += cw;
  }
  if (clipped) markClipped(cells, width);
  return { col, clipped };
}

function markClipped(cells: string[], width: number): void {
  let e = width - 1;
  while (e > 0 && cells[e] === "") e -= 1;
  const at = cells[e] ?? " ";
  if (e === width - 2 && graphemeWidth(at) === 2) {
    cells[e] = " ";
    cells[width - 1] = "…";
  } else {
    cells[e] = "…";
  }
}

/** Hard-wraps text to `width` cells using grapheme-safe breaks. */
function wrap(value: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  let lineWidth = 0;
  for (const cluster of graphemes(value)) {
    const cw = graphemeWidth(cluster);
    if (cw === 0) continue;
    if (lineWidth + cw > width) {
      lines.push(line);
      line = "";
      lineWidth = 0;
      if (cw > width) continue;
    }
    line += cluster;
    lineWidth += cw;
  }
  lines.push(line);
  return lines;
}

function gridText(grid: Grid): string[] {
  return grid.map((row) => row.join(""));
}

// --- formatting helpers -----------------------------------------------------

function age(now: number, at: number): string {
  const ms = now - at;
  if (ms < 60000) return "now";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function duration(now: number, expires: number): string {
  if (expires <= now) return "expired";
  const span = age(expires, now);
  return span === "now" ? "in <1m" : `in ${span}`;
}

function clockText(now: number): string {
  return new Date(now).toISOString().slice(11, 19);
}

/** Display form of a ref: basename only, so host paths never render. */
function displayRef(ref: string): string {
  const clean = stripControls(ref).trim();
  const parts = clean.split(/[/\\]/).filter((p) => p.length > 0);
  const base = parts[parts.length - 1] ?? "";
  return base.length > 0 ? base : "(unnamed)";
}

function aliasOf(peers: PeerRow[], id: string): string {
  const peer = peers.find((p) => p.id === id);
  return stripControls(peer === undefined ? id : peer.alias);
}

function stalls(peers: PeerRow[], now: number): number {
  return peers.filter((p) => p.stopped === 0 && now - p.seen > STALL_MS).length;
}

// --- view line builders -----------------------------------------------------

function boardLines(
  snap: Snapshot,
  ui: UiState,
  now: number,
  width: number,
): { lines: string[]; focusLine: number; focusItem: number; total: number } {
  const filter = ui.filter == null ? null : stripControls(ui.filter);
  const posts = snap.posts
    .filter((p) => filter === null || aliasOf(snap.peers, p.from) === filter)
    .slice()
    .reverse();
  const focus = Math.min(ui.focus ?? 0, Math.max(0, posts.length - 1));
  const lines: string[] = [];
  let focusLine = -1;
  posts.forEach((post, i) => {
    if (i === focus) focusLine = lines.length;
    const cursor = i === focus ? ">" : " ";
    const subject = stripControls(post.subject).trim() || "(no subject)";
    const tags =
      `[${post.provenance}]` +
      (post.priority === "urgent" ? " [urgent]" : "") +
      (post.cancelled ? " [cancelled]" : "");
    lines.push(
      `${cursor}${tags} ${aliasOf(snap.peers, post.from)} (${stripControls(post.kind)}) ${subject} (${age(now, post.at)})`,
    );
    if (i === focus && ui.expanded === true) {
      for (const raw of post.body.split(/\r\n|\r|\n/)) {
        for (const wrapped of wrap(stripControls(raw), width - 2)) {
          lines.push(`  ${wrapped}`);
        }
      }
    }
  });
  if (posts.length === 0) lines.push("(no posts)");
  return {
    lines,
    focusLine: Math.max(0, focusLine),
    focusItem: focus,
    total: posts.length,
  };
}

interface ArtifactEntry {
  label: string;
  source: "post" | "pack" | "task";
  at: number;
  order: number;
}

function artifactEntries(snap: Snapshot): ArtifactEntry[] {
  const entries: ArtifactEntry[] = [];
  let order = 0;
  for (const post of snap.posts) {
    const ref = post.artifact;
    if (ref !== null && ref.trim().length > 0) {
      entries.push({ label: displayRef(ref), source: "post", at: post.at, order: order++ });
    }
  }
  for (const pack of snap.artifacts) {
    entries.push({
      label: displayRef(pack.name ?? pack.ref),
      source: "pack",
      at: pack.at ?? 0,
      order: order++,
    });
  }
  for (const task of snap.tasks) {
    if (task.artifact !== undefined && task.artifact.trim().length > 0) {
      entries.push({
        label: displayRef(task.artifact),
        source: "task",
        at: task.at ?? 0,
        order: order++,
      });
    }
  }
  const rank = (s: ArtifactEntry["source"]): number =>
    s === "post" ? 0 : s === "pack" ? 1 : 2;
  return entries.sort(
    (a, b) => b.at - a.at || rank(a.source) - rank(b.source) || a.order - b.order,
  );
}

function artifactsLines(
  snap: Snapshot,
  ui: UiState,
  now: number,
): { lines: string[]; focusLine: number; focusItem: number; total: number } {
  const entries = artifactEntries(snap);
  const focus = Math.min(ui.focus ?? 0, Math.max(0, entries.length - 1));
  const lines = entries.map((entry, i) => {
    const cursor = i === focus ? ">" : " ";
    const when = entry.at > 0 ? ` · ${age(now, entry.at)}` : "";
    return `${cursor}${entry.label} · ${entry.source}${when}`;
  });
  if (lines.length === 0) lines.push("(no artifacts)");
  return { lines, focusLine: focus, focusItem: focus, total: entries.length };
}

function locksLines(
  snap: Snapshot,
  now: number,
): { lines: string[]; focusLine: number; focusItem: number; total: number } {
  const lines: string[] = [];
  const leader = snap.leader;
  if (leader === null) {
    lines.push("Project Master: (none)");
  } else {
    const peer = snap.peers.find((p) => p.inc === leader.inc);
    const who =
      peer === undefined
        ? stripControls(leader.inc)
        : `${stripControls(leader.inc)} (${stripControls(peer.alias)})`;
    lines.push(
      `Project Master: ${who} · epoch ${leader.epoch} · ${duration(now, leader.expires)}`,
    );
  }
  lines.push("");
  if (snap.leases.length === 0) {
    lines.push("leases: (none)");
  } else {
    lines.push("leases:");
    for (const lease of snap.leases) {
      lines.push(
        `  ${stripControls(lease.resource)} · ${stripControls(lease.holder)} · ${duration(now, lease.expires)}`,
      );
    }
  }
  const worktrees = snap.worktrees ?? [];
  if (worktrees.length > 0) {
    lines.push("");
    lines.push("worktrees:");
    for (const wt of worktrees) {
      lines.push(`  ${stripControls(wt.branch)} @ ${displayRef(wt.name)}`);
    }
  }
  return { lines, focusLine: 0, focusItem: 0, total: lines.length };
}

function footerText(
  snap: Snapshot,
  ui: UiState,
  focusItem: number,
  total: number,
): string {
  if (ui.view === "locks") {
    const epoch = snap.leader === null ? 0 : snap.leader.epoch;
    return `view=locks epoch ${epoch}`;
  }
  const base = `view=${ui.view} focus ${total === 0 ? 0 : focusItem + 1}/${total}`;
  if (ui.view !== "board") return base;
  const filter = ui.filter ?? null;
  return filter === null ? base : `${base} · filter ${stripControls(filter)}`;
}

// --- entry point ------------------------------------------------------------

function tooSmallFrame(width: number, height: number): string {
  const grid = blankGrid(width, height);
  const label = "too small";
  const row = Math.floor((height - 1) / 2);
  const col = Math.max(0, Math.floor((width - label.length) / 2));
  putLine(grid, row, col, label, width);
  return gridText(grid).join("\n");
}

/**
 * Renders one frame. `width`/`height` are terminal cells; the result is
 * exactly `height` lines of exactly `width` cells joined by "\n" (no
 * trailing newline). Sizes below the 40x12 floor render the "too small"
 * frame. Non-positive or non-integer sizes throw, as do sizes above the
 * dump bounds (240x100). Malformed snapshot/ui state throws (zod parse).
 */
export function renderFrame(
  snap: Snapshot,
  ui: UiState,
  width: number,
  height: number,
  clock: Clock,
): string {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new RangeError(`frame size must be positive integers, got ${width}x${height}`);
  }
  if (width > DUMP_MAX_WIDTH || height > DUMP_MAX_HEIGHT) {
    throw new RangeError(
      `frame size exceeds dump bounds ${DUMP_MIN_WIDTH}-${DUMP_MAX_WIDTH}x${DUMP_MIN_HEIGHT}-${DUMP_MAX_HEIGHT}, got ${width}x${height}`,
    );
  }
  snap = snapshot.parse(snap);
  ui = uiState.parse(ui);
  if (width < FRAME_MIN_WIDTH || height < FRAME_MIN_HEIGHT) {
    return tooSmallFrame(width, height);
  }
  const now = clock();
  const built =
    ui.view === "board"
      ? boardLines(snap, ui, now, width)
      : ui.view === "artifacts"
        ? artifactsLines(snap, ui, now)
        : locksLines(snap, now);
  const overview = height >= OVERVIEW_MIN_HEIGHT;
  const bodyHeight = height - 2 - (overview ? 1 : 0);
  const done = snap.tasks.filter((t) => t.state === "done").length;
  const header = `${ui.view} · ${stripControls(snap.project)} · ${clockText(now)}`;
  const strip = `stalls ${stalls(snap.peers, now)} · progress ${done}/${snap.tasks.length} · peers ${snap.peers.length}`;
  const footer = footerText(snap, ui, built.focusItem, built.total);

  let start = 0;
  if (built.focusLine >= bodyHeight) {
    start = Math.floor(built.focusLine / bodyHeight) * bodyHeight;
  }
  const body = built.lines.slice(start, start + bodyHeight);

  const grid = blankGrid(width, height);
  putLine(grid, 0, 0, header, width);
  let row = 1;
  if (overview) {
    putLine(grid, row, 0, strip, width);
    row += 1;
  }
  body.forEach((line, i) => {
    putLine(grid, row + i, 0, line, width);
  });
  putLine(grid, height - 1, 0, footer, width);
  return gridText(grid).join("\n");
}
