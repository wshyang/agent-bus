/** Headless-testable interactive terminal board: pure state + character-grid renderer + ANSI/raw-stdin loop.
 *
 * TS port of src/agent_bus/tui.py. Public names mirror Python 1:1; Python
 * keyword-only arguments become one options object. The curses loop in
 * Python (run_board_tui) is replaced by Node stdlib raw-mode stdin plus
 * ANSI clear/redraw, escape-sequence key decoding to the same key names
 * apply_key consumes, a 500 ms poll matching curses timeout(500), and a
 * PRAGMA data_version check each iteration for live refresh.
 *
 * Known divergences from the curses version: Ctrl-C (0x03 in raw mode)
 * quits gracefully instead of raising KeyboardInterrupt; SIGINT/SIGTERM
 * also quit gracefully (return 0); escape sequences split across stdin
 * chunks are not reassembled (terminals send them atomically in
 * practice); SIGWINCH supplies KEY_RESIZE so resize is noticed even
 * without a keypress.
 */

import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DatabaseSync } from "node:sqlite";

import { list_context_packs } from "./context_packs.ts";
import { open_db } from "./db.ts";
import { FirewallError, _py_repr, _py_str } from "./firewall.ts";
import { detect_identity } from "./identity.ts";
import { get_swarm_status } from "./ledger.ts";
import { list_board_posts, post_board_message, reply_message } from "./messaging.ts";
import { analyze_stalls } from "./monitor.ts";
import { detect_project, normalize_project } from "./paths.ts";
import { build_status } from "./watch.ts";
import { detect_worktree_conflicts, list_worktrees } from "./worktrees.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;
/** Snapshot dict returned by load_board_snapshot (Python `dict[str, Any]`). */
export type BoardSnapshot = Dict;

export const ALLOWED_TUI_VIEWS: readonly string[] = ["board", "artifacts", "locks"];
export const ALLOWED_PANES: readonly string[] = ["roster", "posts", "inspector"];

// ---------------------------------------------------------------------------
// Local helpers (house style, cf. watch.ts / headless.ts)
// ---------------------------------------------------------------------------

function _isDict(v: unknown): v is Dict {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function _dictVal(v: unknown): Dict {
    return _isDict(v) ? v : {};
}

function _listVal(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

function _dictList(v: unknown): Dict[] {
    const out: Dict[] = [];
    for (const item of _listVal(v)) {
        if (_isDict(item)) {
            out.push(item);
        }
    }
    return out;
}

function _truthy(v: unknown): boolean {
    // Python truthiness for the scalar/container shapes DB rows carry.
    if (v === null || v === undefined) return false;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "bigint") return v !== 0n;
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
}

function _intVal(v: unknown): number {
    if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : 0;
    if (typeof v === "bigint") return Number(v);
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string") {
        const n = Number(v.trim());
        return Number.isFinite(n) ? Math.trunc(n) : 0;
    }
    return 0;
}

function _valueEqualsString(v: unknown, target: string): boolean {
    return v !== null && v !== undefined && _py_str(v) === target;
}

function _splitlines(text: string): string[] {
    // Python str.splitlines() for the \n / \r\n / \r shapes bodies carry.
    if (text === "") return [];
    const parts = text.split(/\r\n|\r|\n/);
    if (parts.length > 0 && parts[parts.length - 1] === "") {
        parts.pop();
    }
    return parts;
}

function _pathName(s: string): string {
    // Python Path(s).name; JS basename("") is "." so guard the empty case.
    if (s === "") return "";
    return path.basename(s);
}

export function _clip(text: string, width: number): string {
    if (width <= 0) {
        return "";
    }
    const clean = text.replaceAll("\n", " ").replaceAll("\r", " ");
    const chars = [...clean];
    if (chars.length <= width) {
        return clean + " ".repeat(width - chars.length);
    }
    if (width === 1) {
        return chars.slice(0, 1).join("");
    }
    return chars.slice(0, width - 1).join("") + "~";
}

// ---------------------------------------------------------------------------
// Snapshot loading
// ---------------------------------------------------------------------------

export interface LoadBoardSnapshotOptions {
    project?: string | null | undefined;
    now?: number | null | undefined;
}

export function load_board_snapshot(
    conn: DbConn,
    opts: LoadBoardSnapshotOptions = {},
): BoardSnapshot {
    const proj = opts.project ? normalize_project(opts.project) : detect_project();
    const ts = opts.now ?? Math.floor(Date.now() / 1000);
    const status = build_status(conn, { project: proj, include_offline: false, now: ts });
    const swarm = get_swarm_status(conn, { project: proj });
    const board = list_board_posts(conn, { project: proj, limit: 100 });
    const worktrees = list_worktrees(conn, { project: proj, include_removed: false, now: ts });
    const wt_conflicts = detect_worktree_conflicts(conn, { project: proj });
    const packs = list_context_packs(conn, { project: proj, limit: 50 });
    const stalls = analyze_stalls(conn, { project: proj, now: ts });

    // Chronological Artifact & Context Pack timeline
    const timeline: Dict[] = [];
    for (const post of _dictList(board["posts"])) {
        for (const art of _listVal(post["artifacts"])) {
            const artStr = _py_str(art);
            timeline.push({
                ts: _intVal(post["created_at"]),
                kind: "post_artifact",
                name: _pathName(artStr),
                path: artStr,
                owner: post["from_session"] ?? null,
                ref: post["id"] ?? null,
                state: post["kind"] === undefined ? "notice" : post["kind"],
            });
        }
    }
    for (const pk of packs) {
        const arts = _listVal(pk["artifacts"]);
        const firstArt = arts.length > 0 ? arts[0] : undefined;
        timeline.push({
            ts: _intVal(pk["created_at"]),
            kind: "context_pack",
            name: `${_py_str(pk["name"])} (${arts.length} file(s))`,
            path: firstArt !== undefined ? _py_str(firstArt) : (pk["id"] ?? null),
            owner: pk["creator_session"] ?? null,
            ref: pk["id"] ?? null,
            state: `${_py_str(pk["summary_bytes"])}B`,
        });
    }
    if (swarm !== null && _truthy(swarm)) {
        for (const t of _dictList(swarm["tasks"])) {
            if (_truthy(t["artifact_path"])) {
                const artStr = _py_str(t["artifact_path"]);
                timeline.push({
                    ts: _intVal(t["updated_at"]),
                    kind: "slice_artifact",
                    name: _pathName(artStr),
                    path: artStr,
                    owner: _truthy(t["owner_session_id"]) ? t["owner_session_id"] : "-",
                    ref: t["id"] ?? null,
                    state: t["state"] ?? null,
                });
            }
        }
    }
    timeline.sort((a: Dict, b: Dict): number => {
        const ta = _intVal(a["ts"]);
        const tb = _intVal(b["ts"]);
        if (ta !== tb) return tb - ta;
        const ra = _py_str(a["ref"]);
        const rb = _py_str(b["ref"]);
        if (ra === rb) return 0;
        return ra < rb ? 1 : -1;
    });

    const leaders = _dictVal(status["leaders"]);
    const leaderVal = leaders[proj];
    return {
        project: proj,
        timestamp: ts,
        leader: leaderVal === undefined ? null : leaderVal,
        sessions: _listVal(status["sessions"]),
        leases: _listVal(status["leases"]),
        queues: _listVal(status["queues"]),
        escalations: _listVal(status["escalations"]),
        swarm,
        posts: _listVal(board["posts"]),
        senders: _dictVal(board["senders"]),
        worktrees,
        worktree_conflicts: wt_conflicts,
        context_packs: packs,
        artifacts_timeline: timeline,
        stalls,
    };
}

// ---------------------------------------------------------------------------
// App state + pure key handling
// ---------------------------------------------------------------------------

export interface BoardAppStateOptions {
    active_view?: string | undefined;
    active_pane?: string | undefined;
    roster_cursor?: number | undefined;
    post_cursor?: number | undefined;
    artifact_cursor?: number | undefined;
    lock_cursor?: number | undefined;
    expanded_ids?: Set<string> | undefined;
    inspector_open?: boolean | undefined;
    filter_session?: string | null | undefined;
    follow_thread?: string | null | undefined;
    zoom_overview?: boolean | undefined;
    compose_mode?: string | null | undefined;
    compose_buffer?: string | undefined;
    compose_parent_id?: string | null | undefined;
    status_line?: string | undefined;
    quit_requested?: boolean | undefined;
}

export class BoardAppState {
    active_view: string = "board";
    active_pane: string = "posts";
    roster_cursor: number = 0;
    post_cursor: number = 0;
    artifact_cursor: number = 0;
    lock_cursor: number = 0;
    expanded_ids: Set<string> = new Set<string>();
    inspector_open: boolean = false;
    filter_session: string | null = null;
    follow_thread: string | null = null;
    zoom_overview: boolean = false;
    compose_mode: string | null = null; // None | 'post' | 'reply'
    compose_buffer: string = "";
    compose_parent_id: string | null = null;
    status_line: string = "";
    quit_requested: boolean = false;

    constructor(opts: BoardAppStateOptions = {}) {
        if (opts.active_view !== undefined) this.active_view = opts.active_view;
        if (opts.active_pane !== undefined) this.active_pane = opts.active_pane;
        if (opts.roster_cursor !== undefined) this.roster_cursor = opts.roster_cursor;
        if (opts.post_cursor !== undefined) this.post_cursor = opts.post_cursor;
        if (opts.artifact_cursor !== undefined) this.artifact_cursor = opts.artifact_cursor;
        if (opts.lock_cursor !== undefined) this.lock_cursor = opts.lock_cursor;
        if (opts.expanded_ids !== undefined) this.expanded_ids = opts.expanded_ids;
        if (opts.inspector_open !== undefined) this.inspector_open = opts.inspector_open;
        if (opts.filter_session !== undefined) this.filter_session = opts.filter_session;
        if (opts.follow_thread !== undefined) this.follow_thread = opts.follow_thread;
        if (opts.zoom_overview !== undefined) this.zoom_overview = opts.zoom_overview;
        if (opts.compose_mode !== undefined) this.compose_mode = opts.compose_mode;
        if (opts.compose_buffer !== undefined) this.compose_buffer = opts.compose_buffer;
        if (opts.compose_parent_id !== undefined) this.compose_parent_id = opts.compose_parent_id;
        if (opts.status_line !== undefined) this.status_line = opts.status_line;
        if (opts.quit_requested !== undefined) this.quit_requested = opts.quit_requested;
    }
}

export interface ComposeSubmission {
    action: string;
    text: string;
    parent_id?: string | null | undefined;
}

export function filtered_posts(state: BoardAppState, snapshot: BoardSnapshot): Dict[] {
    let posts: Dict[] = _dictList(snapshot["posts"]);
    if (state.filter_session) {
        const fs = state.filter_session;
        let aliasMatch: string | null = null;
        for (const s of _dictList(snapshot["sessions"])) {
            if (_valueEqualsString(s["session_id"], fs) && _truthy(s["alias"])) {
                aliasMatch = `@${_py_str(s["alias"])}`;
                break;
            }
        }
        const aliasFinal: string | null = aliasMatch;
        posts = posts.filter((p: Dict): boolean => {
            const mentions = _listVal(p["mentions"]);
            return (
                _valueEqualsString(p["from_session"], fs) ||
                mentions.some((m: unknown): boolean => _valueEqualsString(m, fs)) ||
                (aliasFinal !== null &&
                    mentions.some((m: unknown): boolean => _valueEqualsString(m, aliasFinal)))
            );
        });
    }
    if (state.follow_thread) {
        const ft = state.follow_thread;
        posts = posts.filter((p: Dict): boolean => _valueEqualsString(p["thread_id"], ft));
    }
    return posts;
}

export function _clamp_cursors(state: BoardAppState, snapshot: BoardSnapshot): void {
    const sessions = _listVal(snapshot["sessions"]);
    const posts = filtered_posts(state, snapshot);
    const arts = _listVal(snapshot["artifacts_timeline"]);
    const locks = [..._listVal(snapshot["leases"]), ..._listVal(snapshot["worktrees"])];
    state.roster_cursor = Math.max(0, Math.min(state.roster_cursor, Math.max(0, sessions.length - 1)));
    state.post_cursor = Math.max(0, Math.min(state.post_cursor, Math.max(0, posts.length - 1)));
    state.artifact_cursor = Math.max(0, Math.min(state.artifact_cursor, Math.max(0, arts.length - 1)));
    state.lock_cursor = Math.max(0, Math.min(state.lock_cursor, Math.max(0, locks.length - 1)));
}

export function apply_key(
    state: BoardAppState,
    snapshot: BoardSnapshot,
    key: string,
): [BoardAppState, ComposeSubmission | null] {
    // Pure state transition for a key event; returns (state, optional compose submission).
    _clamp_cursors(state, snapshot);
    const posts = filtered_posts(state, snapshot);
    const sessions = _listVal(snapshot["sessions"]);

    // Compose bar input handling
    if (state.compose_mode !== null) {
        if (key === "ESC" || key === "\x1b") {
            state.compose_mode = null;
            state.compose_buffer = "";
            state.compose_parent_id = null;
            state.status_line = "Compose cancelled";
            return [state, null];
        }
        if (key === "\n" || key === "\r" || key === "KEY_ENTER") {
            const text = state.compose_buffer.trim();
            const mode = state.compose_mode;
            const parentId = state.compose_parent_id;
            state.compose_mode = null;
            state.compose_buffer = "";
            state.compose_parent_id = null;
            if (!text) {
                state.status_line = "Compose cancelled (empty)";
                return [state, null];
            }
            return [state, { action: mode, text, parent_id: parentId }];
        }
        if (key === "KEY_BACKSPACE" || key === "\x7f" || key === "\b") {
            state.compose_buffer = [...state.compose_buffer].slice(0, -1).join("");
            return [state, null];
        }
        if ([...key].length === 1 && key >= " ") {
            state.compose_buffer += key;
        }
        return [state, null];
    }

    if (key === "q" || key === "Q" || key === "ESC" || key === "\x1b") {
        state.quit_requested = true;
        return [state, null];
    }

    if (key === "a") {
        state.active_view = state.active_view === "artifacts" ? "board" : "artifacts";
        return [state, null];
    }
    if (key === "l") {
        state.active_view = state.active_view === "locks" ? "board" : "locks";
        return [state, null];
    }
    if (key === "b") {
        state.active_view = "board";
        return [state, null];
    }

    if (key === "\t") {
        const order: readonly string[] = state.inspector_open ? ["roster", "posts", "inspector"] : ["roster", "posts"];
        const idx = order.indexOf(state.active_pane);
        const cur = idx === -1 ? 0 : idx;
        state.active_pane = order[(cur + 1) % order.length] ?? state.active_pane;
        return [state, null];
    }
    if (key === "KEY_BTAB" || key === "SHIFT_TAB") {
        const order: readonly string[] = state.inspector_open ? ["roster", "posts", "inspector"] : ["roster", "posts"];
        const idx = order.indexOf(state.active_pane);
        const cur = idx === -1 ? 0 : idx;
        state.active_pane = order[(cur - 1 + order.length) % order.length] ?? state.active_pane;
        return [state, null];
    }

    if (key === "z") {
        state.zoom_overview = !state.zoom_overview;
        return [state, null];
    }

    if (key === "p") {
        if (sessions.length > 0 && state.roster_cursor >= 0 && state.roster_cursor < sessions.length) {
            const sess = _dictVal(sessions[state.roster_cursor]);
            const sid = _py_str(sess["session_id"]);
            state.filter_session = state.filter_session === sid ? null : sid;
            state.post_cursor = 0;
        }
        return [state, null];
    }

    if (key === "f") {
        if (posts.length > 0 && state.post_cursor >= 0 && state.post_cursor < posts.length) {
            const post = posts[state.post_cursor];
            const tid = post !== undefined ? _py_str(post["thread_id"]) : "";
            state.follow_thread = state.follow_thread === tid ? null : tid;
            state.post_cursor = 0;
        } else if (state.follow_thread !== null) {
            state.follow_thread = null;
        }
        return [state, null];
    }

    if (key === " ") {
        if (state.active_view === "board" && posts.length > 0 && state.post_cursor >= 0 && state.post_cursor < posts.length) {
            const post = posts[state.post_cursor];
            if (post !== undefined) {
                const mid = _py_str(post["id"]);
                if (state.expanded_ids.has(mid)) {
                    state.expanded_ids.delete(mid);
                } else {
                    state.expanded_ids.add(mid);
                }
            }
        }
        return [state, null];
    }

    if (key === "\n" || key === "\r" || key === "KEY_ENTER") {
        if (state.active_view === "board") {
            state.inspector_open = !state.inspector_open;
            if (!state.inspector_open && state.active_pane === "inspector") {
                state.active_pane = "posts";
            }
        }
        return [state, null];
    }

    if (key === "[") {
        if (posts.length > 0) {
            state.post_cursor = Math.max(0, state.post_cursor - 1);
        }
        return [state, null];
    }
    if (key === "]") {
        if (posts.length > 0) {
            state.post_cursor = Math.min(posts.length - 1, state.post_cursor + 1);
        }
        return [state, null];
    }

    if (key === "c" || key === "C") {
        state.compose_mode = "post";
        state.compose_buffer = "";
        state.compose_parent_id = null;
        return [state, null];
    }
    if (key === "r" || key === "R") {
        if (posts.length > 0 && state.post_cursor >= 0 && state.post_cursor < posts.length) {
            const post = posts[state.post_cursor];
            state.compose_mode = "reply";
            state.compose_buffer = "";
            state.compose_parent_id = post !== undefined ? _py_str(post["id"]) : null;
        } else {
            state.status_line = "No post selected to reply to";
        }
        return [state, null];
    }

    // Cursor movement
    let delta = 0;
    let jump: string | null = null;
    if (key === "j" || key === "KEY_DOWN") {
        delta = 1;
    } else if (key === "k" || key === "KEY_UP") {
        delta = -1;
    } else if (key === "g") {
        jump = "top";
    } else if (key === "G") {
        jump = "bottom";
    }

    if (delta !== 0 || jump !== null) {
        if (state.active_view === "artifacts") {
            const n = _listVal(snapshot["artifacts_timeline"]).length;
            if (jump === "top") {
                state.artifact_cursor = 0;
            } else if (jump === "bottom") {
                state.artifact_cursor = Math.max(0, n - 1);
            } else {
                state.artifact_cursor = Math.max(0, Math.min(Math.max(0, n - 1), state.artifact_cursor + delta));
            }
        } else if (state.active_view === "locks") {
            const n = _listVal(snapshot["leases"]).length + _listVal(snapshot["worktrees"]).length;
            if (jump === "top") {
                state.lock_cursor = 0;
            } else if (jump === "bottom") {
                state.lock_cursor = Math.max(0, n - 1);
            } else {
                state.lock_cursor = Math.max(0, Math.min(Math.max(0, n - 1), state.lock_cursor + delta));
            }
        } else if (state.active_pane === "roster") {
            const n = sessions.length;
            if (jump === "top") {
                state.roster_cursor = 0;
            } else if (jump === "bottom") {
                state.roster_cursor = Math.max(0, n - 1);
            } else {
                state.roster_cursor = Math.max(0, Math.min(Math.max(0, n - 1), state.roster_cursor + delta));
            }
        } else {
            const n = posts.length;
            if (jump === "top") {
                state.post_cursor = 0;
            } else if (jump === "bottom") {
                state.post_cursor = Math.max(0, n - 1);
            } else {
                state.post_cursor = Math.max(0, Math.min(Math.max(0, n - 1), state.post_cursor + delta));
            }
        }
    }

    return [state, null];
}

// ---------------------------------------------------------------------------
// Character-grid renderer
// ---------------------------------------------------------------------------

export function render_screen(
    state: BoardAppState,
    snapshot: BoardSnapshot,
    width: number,
    height: number,
): string[] {
    // Render an exact `height` x `width` character grid for the current TUI state.
    const w = Math.max(1, Math.trunc(width));
    const h = Math.max(1, Math.trunc(height));
    if (w < 40 || h < 12) {
        const lines: string[] = [_clip(`Terminal too small (${w}x${h}; min 40x12)`, w)];
        while (lines.length < h) {
            lines.push(" ".repeat(w));
        }
        return lines.slice(0, h);
    }

    _clamp_cursors(state, snapshot);
    const projRaw = snapshot["project"];
    const proj = projRaw === undefined ? "_global" : _py_str(projRaw);
    const ldrRaw = snapshot["leader"];
    const ldr: Dict | null = _isDict(ldrRaw) && Object.keys(ldrRaw).length > 0 ? ldrRaw : null;
    const sessions = _dictList(snapshot["sessions"]);
    const stalls = _dictList(snapshot["stalls"]);
    const swarmRaw = snapshot["swarm"];
    const swarm: Dict | null = _isDict(swarmRaw) && Object.keys(swarmRaw).length > 0 ? swarmRaw : null;

    const lines: string[] = [];

    // Top title bar
    const masterStr =
        ldr !== null && _truthy(ldr["alive"])
            ? `master=${_py_str(ldr["holder_session_id"])}(e${_py_str(ldr["epoch"])})`
            : "master=(none)";
    const filters: string[] = [];
    if (state.filter_session) {
        filters.push(`member=${state.filter_session}`);
    }
    if (state.follow_thread) {
        filters.push(`thread=${state.follow_thread}`);
    }
    const filterStr = filters.length > 0 ? ` [${filters.join(" ")}]` : "";
    lines.push(_clip(` agent-bus [${proj}] view=${state.active_view} ${masterStr}${filterStr}`, w));

    // Collapsible Overview header
    const showOverview = (h >= 24 && !state.zoom_overview) || (state.zoom_overview && h >= 18);
    if (showOverview) {
        if (swarm !== null) {
            const sm = _dictVal(swarm["summary"]);
            const byWorkstream = _dictVal(sm["by_workstream"]);
            const wsParts: string[] = [];
            for (const ws of Object.keys(byWorkstream).sort()) {
                const info = _dictVal(byWorkstream[ws]);
                wsParts.push(`${ws}:${_py_str(info["done"])}/${_py_str(info["total"])}`);
            }
            lines.push(
                _clip(
                    ` Swarm: ${_py_str(swarm["title"])} | ${_py_str(sm["done"])}/${_py_str(sm["active_total"])} done ` +
                        `(work=${_py_str(sm["working"])} rev=${_py_str(sm["in_review"])} blk=${_py_str(sm["blocked"])})`,
                    w,
                ),
            );
            if (wsParts.length > 0) {
                lines.push(_clip(" Slices: " + wsParts.join(" | "), w));
            }
        } else {
            lines.push(
                _clip(
                    ` Sessions: ${sessions.length} | Leases: ${_listVal(snapshot["leases"]).length} ` +
                        `| Worktrees: ${_listVal(snapshot["worktrees"]).length} | Escalations: ${_listVal(snapshot["escalations"]).length}`,
                    w,
                ),
            );
        }
        if (stalls.length > 0) {
            const codes = stalls.slice(0, 3).map((s: Dict): string => `${_py_str(s["code"])}`);
            lines.push(_clip(` ! STALLS (${stalls.length}): ` + codes.join("; "), w));
        }
    } else {
        const stallBit = stalls.length > 0 ? ` STALLS=${stalls.length}` : "";
        let progBit = "";
        if (swarm !== null) {
            const sm2 = _dictVal(swarm["summary"]);
            progBit = ` ${_py_str(sm2["done"])}/${_py_str(sm2["active_total"])}`;
        }
        lines.push(_clip(` [Overview collapsed]${progBit}${stallBit}`, w));
    }

    lines.push("-".repeat(w));

    // Footer (1 or 2 lines)
    const footerLines: string[] = [];
    if (state.compose_mode !== null) {
        const promptLbl = state.compose_mode === "post" ? "Post: " : `Reply(${_py_str(state.compose_parent_id)}): `;
        footerLines.push(_clip(promptLbl + state.compose_buffer + "_", w));
    } else if (state.status_line) {
        footerLines.push(_clip(" " + state.status_line, w));
    }
    footerLines.push(
        _clip(
            " [Tab]pane [j/k]nav [Enter]inspect [Space]expand [p]member [f]thread [a]artifacts [l]locks [c/r]post/reply [z]zoom [q]quit",
            w,
        ),
    );

    const bodyHeight = Math.max(1, h - lines.length - footerLines.length);

    if (state.active_view === "artifacts") {
        const arts = _dictList(snapshot["artifacts_timeline"]);
        lines.push(_clip(` Artifact & Context Pack Timeline (${arts.length})`, w));
        const rem = bodyHeight - 1;
        const start = Math.max(0, state.artifact_cursor - Math.max(0, Math.floor(rem / 2)));
        for (let idx = 0; idx < rem; idx++) {
            const ai = start + idx;
            const item: Dict | undefined = ai < arts.length ? arts[ai] : undefined;
            if (item !== undefined) {
                const mark = ai === state.artifact_cursor ? ">" : " ";
                lines.push(
                    _clip(
                        `${mark} [${_py_str(item["kind"])}] ${_py_str(item["name"])} (${_py_str(item["state"])}) by ${_py_str(item["owner"])} -> ${_py_str(item["path"])}`,
                        w,
                    ),
                );
            } else {
                lines.push(" ".repeat(w));
            }
        }
    } else if (state.active_view === "locks") {
        const leases = _dictList(snapshot["leases"]);
        const wts = _dictList(snapshot["worktrees"]);
        const wtConflicts = _dictList(snapshot["worktree_conflicts"]);
        const items: string[] = [
            ldr !== null
                ? `Project Master: ${_py_str(ldr["holder_session_id"])} epoch=${_py_str(ldr["epoch"])} alive=${_py_str(ldr["alive"])}`
                : "Project Master: (none)",
        ];
        for (const c of wtConflicts) {
            const wtNames = _listVal(c["worktrees"]).map((v: unknown): string => _py_str(v));
            items.push(`! WORKTREE OVERLAP: ${_py_str(c["file"])} in ${wtNames.join(", ")}`);
        }
        for (const lse of leases) {
            items.push(
                `[lease] ${_py_str(lse["kind"])}:${_py_str(lse["pattern"])} holder=${_py_str(lse["holder_session_id"])} ttl=${_py_str(lse["ttl_remaining"])}s`,
            );
        }
        for (const wt of wts) {
            const dirtyTag = _truthy(wt["clean"]) ? "clean" : `dirty(${_listVal(wt["dirty_files"]).length})`;
            items.push(
                `[worktree] ${_py_str(wt["name"])} (${_py_str(wt["mode"])}) owner=${_py_str(wt["owner_session_id"])} ${dirtyTag} ${_py_str(wt["path"])}`,
            );
        }
        for (let idx = 0; idx < bodyHeight; idx++) {
            const item: string | undefined = idx < items.length ? items[idx] : undefined;
            if (item !== undefined) {
                const mark = idx === state.lock_cursor ? ">" : " ";
                lines.push(_clip(`${mark} ${item}`, w));
            } else {
                lines.push(" ".repeat(w));
            }
        }
    } else {
        // Board View: Roster (left) + Posts (right) + optional Inspector (bottom)
        const inspH =
            state.inspector_open && bodyHeight >= 8
                ? Math.min(Math.max(4, Math.floor(bodyHeight / 3)), bodyHeight - 3)
                : 0;
        const topH = bodyHeight - inspH;

        const rosterW = Math.max(24, Math.min(42, Math.trunc(w * 0.4)));
        const postsW = Math.max(10, w - rosterW - 3);

        const posts = filtered_posts(state, snapshot);
        const rHead = _clip(`${state.active_pane === "roster" ? "*" : " "}Roster (${sessions.length})`, rosterW);
        const pHead = _clip(`${state.active_pane === "posts" ? "*" : " "}Posts (${posts.length})`, postsW);
        lines.push(`${rHead} | ${pHead}`);

        const postRows: string[] = [];
        let selectedPostLine = 0;
        for (let pi = 0; pi < posts.length; pi++) {
            const p = posts[pi];
            if (p === undefined) continue;
            const mark = pi === state.post_cursor ? ">" : " ";
            if (pi === state.post_cursor) {
                selectedPostLine = postRows.length;
            }
            const mentions = _listVal(p["mentions"]);
            const mStr = mentions.length > 0 ? ` -> ${mentions.map((m: unknown): string => _py_str(m)).join(" ")}` : "";
            postRows.push(`${mark} [${_py_str(p["kind"])}] ${_py_str(p["from_session"])}${mStr}: ${_py_str(p["subject"])}`);
            if (state.expanded_ids.has(_py_str(p["id"]))) {
                for (const bline of _splitlines(_py_str(p["body"])).slice(0, 3)) {
                    postRows.push(`    ${bline}`);
                }
            }
        }

        const listRows = Math.max(0, topH - 1);
        const rStart = Math.max(0, state.roster_cursor - Math.max(0, Math.floor(listRows / 2)));
        const pStart = Math.max(0, selectedPostLine - Math.max(0, Math.floor(listRows / 2)));

        for (let rowI = 0; rowI < listRows; rowI++) {
            const ri = rStart + rowI;
            let rTxt = "";
            const s: Dict | undefined = ri < sessions.length ? sessions[ri] : undefined;
            if (s !== undefined) {
                const rmark = ri === state.roster_cursor ? ">" : " ";
                const alias = _truthy(s["alias"]) ? `@${_py_str(s["alias"])}` : _py_str(s["session_id"]);
                const modelTag = _truthy(s["model"]) ? ` ${_py_str(s["model"])}` : "";
                const doingTag = _truthy(s["doing"]) ? ` · ${_py_str(s["doing"])}` : "";
                rTxt = `${rmark} ${alias} [${_py_str(s["harness"])}/${_py_str(s["status"])}${modelTag}]${doingTag}`;
            }
            const piLine = pStart + rowI;
            const pTxt: string = piLine < postRows.length ? (postRows[piLine] ?? "") : "";
            lines.push(`${_clip(rTxt, rosterW)} | ${_clip(pTxt, postsW)}`);
        }

        if (inspH > 0) {
            lines.push("-".repeat(w));
            const sel: Dict | null =
                posts.length > 0 && state.post_cursor >= 0 && state.post_cursor < posts.length
                    ? (posts[state.post_cursor] ?? null)
                    : null;
            const inspLines: string[] = [];
            if (sel === null) {
                inspLines.push(" Inspector: (no post selected)");
            } else {
                inspLines.push(
                    ` Inspector [${_py_str(sel["id"])}] thread=${_py_str(sel["thread_id"])} from=${_py_str(sel["from_session"])} (${_py_str(sel["subject"])})`,
                );
                const selArts = _listVal(sel["artifacts"]);
                if (selArts.length > 0) {
                    inspLines.push(" Artifacts: " + selArts.map((a: unknown): string => _py_str(a)).join(", "));
                }
                for (const bline of _splitlines(_py_str(sel["body"]))) {
                    inspLines.push(" " + bline);
                }
            }
            for (let idx = 0; idx < inspH - 1; idx++) {
                const entry: string | undefined = idx < inspLines.length ? inspLines[idx] : undefined;
                lines.push(_clip(entry ?? "", w));
            }
        }
    }

    lines.push(...footerLines);
    return lines.slice(0, h);
}

// ---------------------------------------------------------------------------
// dump / compose submission
// ---------------------------------------------------------------------------

export interface DumpBoardFrameOptions {
    project?: string | null | undefined;
    width?: number | undefined;
    height?: number | undefined;
    view?: string | undefined;
}

export function dump_board_frame(conn: DbConn, opts: DumpBoardFrameOptions = {}): string {
    const view = opts.view ?? "board";
    if (!ALLOWED_TUI_VIEWS.includes(view)) {
        throw new Error(`Invalid view ${_py_repr(view)}. Allowed: ${ALLOWED_TUI_VIEWS.join(", ")}`);
    }
    const snapshot = load_board_snapshot(conn, { project: opts.project });
    const state = new BoardAppState({ active_view: view });
    return render_screen(state, snapshot, opts.width ?? 100, opts.height ?? 28).join("\n");
}

export interface SubmitComposeOptions {
    project: string;
    submission: ComposeSubmission;
    root?: string | null | undefined;
}

export function _submit_compose(conn: DbConn, opts: SubmitComposeOptions): string {
    const identityResult = detect_identity({ allow_human_fallback: true });
    const actor = identityResult[0];
    const text = _py_str(opts.submission.text);
    const root = opts.root ?? null;
    if (opts.submission.action === "reply" && _truthy(opts.submission.parent_id)) {
        const res = reply_message(conn, {
            from_session: actor,
            parent_msg_id: _py_str(opts.submission.parent_id),
            kind: "reply",
            body: text,
            root,
        });
        return `Replied ${_py_str(res["id"])}`;
    }

    let subj: string;
    let body: string;
    const colonIdx = text.indexOf(":");
    const firstSegment = colonIdx >= 0 ? text.slice(0, colonIdx) : "";
    const firstTrimmed = firstSegment.trim();
    if (colonIdx >= 0 && firstTrimmed !== "" && [...firstTrimmed].length <= 60) {
        subj = firstTrimmed;
        body = text.slice(colonIdx + 1).trim() || subj;
    } else {
        subj = [...text].slice(0, 60).join("");
        body = text;
    }
    const res = post_board_message(conn, {
        from_session: actor,
        subject: subj,
        body,
        project: opts.project,
        kind: "query",
        priority: "normal",
        root,
    });
    return `Posted ${_py_str(res["id"])}`;
}

// ---------------------------------------------------------------------------
// Interactive loop (curses replacement: raw stdin + ANSI redraw)
// ---------------------------------------------------------------------------

export interface RunBoardTuiOptions {
    project?: string | null | undefined;
    root?: string | null | undefined;
}

const _TTY_MESSAGE =
    "`agent-bus board --tui` requires an interactive TTY. " +
    "Use `agent-bus board` or `agent-bus board --dump-frame 100x28` instead.";

function _dataVersion(conn: DbConn): number {
    const row = conn.prepare("PRAGMA data_version").get();
    if (row === undefined) return 0;
    return _intVal(row["data_version"]);
}

function _decodeKeys(text: string, queue: string[]): void {
    // Decode one stdin chunk into Python-curses-style key names.
    // Escape sequences: ESC [ ... final (0x40-0x7e), ESC O A/B (SS3 arrows).
    // Unknown sequences are consumed and ignored, mirroring Python's
    // key_map.get(key_val, "") skip for unmapped curses codes.
    const chars = [...text];
    let i = 0;
    while (i < chars.length) {
        const ch = chars[i];
        if (ch === undefined) break;
        if (ch === "\x1b") {
            const n1 = chars[i + 1];
            const n2 = chars[i + 2];
            if (n1 === "[") {
                if (n2 !== undefined) {
                    let j = i + 2;
                    let final = "";
                    while (j < chars.length) {
                        const c = chars[j] ?? "";
                        const code = c.codePointAt(0) ?? 0;
                        if (code >= 0x40 && code <= 0x7e) {
                            final = c;
                            break;
                        }
                        j++;
                    }
                    if (final === "A") queue.push("KEY_UP");
                    else if (final === "B") queue.push("KEY_DOWN");
                    else if (final === "Z") queue.push("KEY_BTAB");
                    i = final === "" ? chars.length : j + 1;
                    continue;
                }
                queue.push("\x1b");
                i += 1;
                continue;
            }
            if (n1 === "O" && n2 !== undefined) {
                if (n2 === "A") queue.push("KEY_UP");
                else if (n2 === "B") queue.push("KEY_DOWN");
                i += 3;
                continue;
            }
            queue.push("\x1b");
            i += 1;
            continue;
        }
        queue.push(ch);
        i += 1;
    }
}

function _drawFrame(lines: readonly string[]): void {
    try {
        process.stdout.write(`\x1b[H\x1b[2J${lines.join("\r\n")}`);
    } catch {
        // Drawing failures are swallowed, mirroring the Python curses.error guard.
    }
}

export async function run_board_tui(opts: RunBoardTuiOptions = {}): Promise<number> {
    if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
        throw new Error(_TTY_MESSAGE);
    }
    const effProj = opts.project ? normalize_project(opts.project) : detect_project();
    const root = opts.root ?? null;
    const conn = open_db(root);

    const keyQueue: string[] = [];
    const decoder = new StringDecoder("utf8");
    let externalQuit = false;
    let wakeResolve: (() => void) | null = null;

    const notify = (): void => {
        const resolve = wakeResolve;
        wakeResolve = null;
        if (resolve !== null) resolve();
    };

    const waitForKey = async (): Promise<void> => {
        if (keyQueue.length > 0 || externalQuit) return;
        await new Promise<void>((resolve: () => void): void => {
            let timer: ReturnType<typeof setTimeout> | undefined = undefined;
            const done = (): void => {
                if (timer !== undefined) clearTimeout(timer);
                if (wakeResolve === done) wakeResolve = null;
                resolve();
            };
            wakeResolve = done;
            timer = setTimeout(done, 500);
        });
    };

    const onData = (chunk: Buffer): void => {
        _decodeKeys(decoder.write(chunk), keyQueue);
        notify();
    };
    const onEnd = (): void => {
        externalQuit = true;
        notify();
    };
    const onResize = (): void => {
        keyQueue.push("KEY_RESIZE");
        notify();
    };
    const onSignal = (): void => {
        externalQuit = true;
        notify();
    };

    try {
        process.stdout.write("\x1b[?1049h\x1b[?25l");
    } catch {
        // Alternate-screen entry is best-effort before raw mode engages.
    }
    try {
        process.stdin.setRawMode?.(true);
    } catch {
        // setRawMode unavailable on this stream; reads below still work.
    }
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.on("SIGWINCH", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.stdin.resume();

    try {
        let lastVer = _dataVersion(conn);
        let snapshot = load_board_snapshot(conn, { project: effProj });
        let state = new BoardAppState();
        while (!state.quit_requested && !externalQuit) {
            const h = process.stdout.rows ?? 24;
            const w = process.stdout.columns ?? 80;
            const frame = render_screen(state, snapshot, Math.max(1, w - 1), Math.max(1, h));
            _drawFrame(frame);
            await waitForKey();
            if (externalQuit) break;

            const keyStr = keyQueue.shift();
            if (keyStr !== undefined && keyStr !== "KEY_RESIZE") {
                if (keyStr === "\x03") {
                    state.quit_requested = true;
                    break;
                }
                const [nextState, submission] = apply_key(state, snapshot, keyStr);
                state = nextState;
                if (submission !== null) {
                    try {
                        state.status_line = _submit_compose(conn, {
                            project: effProj,
                            submission,
                            root,
                        });
                        snapshot = load_board_snapshot(conn, { project: effProj });
                    } catch (err: unknown) {
                        if (err instanceof FirewallError || err instanceof Error) {
                            state.status_line = `Error: ${err.message}`;
                        } else {
                            throw err;
                        }
                    }
                }
            }

            const curVer = _dataVersion(conn);
            if (curVer !== lastVer) {
                lastVer = curVer;
                snapshot = load_board_snapshot(conn, { project: effProj });
            }
        }
        return 0;
    } finally {
        process.stdin.removeListener("data", onData);
        process.stdin.removeListener("end", onEnd);
        process.removeListener("SIGWINCH", onResize);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        try {
            process.stdin.setRawMode?.(false);
        } catch {
            // Stream may already be closed.
        }
        try {
            process.stdin.pause();
        } catch {
            // Stream may already be closed.
        }
        try {
            process.stdout.write("\x1b[?25h\x1b[?1049l");
        } catch {
            // Terminal restore is best-effort.
        }
        conn.close();
    }
}
