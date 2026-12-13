/** Headless-testable checkbox TUI and confirmation dialogs for skill-manager.
 *
 * TypeScript port of `src/agent_bus/skill_manager/ui.py`. The pure state
 * machine and renderers mirror Python 1:1 (same key names, same frame
 * layout, same `_clip` truncation). Python drives the terminal through
 * curses; Node's stdlib has no curses, so `run_skill_manager_tui` drives
 * raw-mode stdin (`readSync` on fd 0, which keeps the confirm callbacks
 * synchronous just like the Python blocking `get_wch`) and ANSI escapes
 * (alternate screen, hide cursor, home+clear per frame).
 *
 * Known divergences from the curses version: window resize is only
 * noticed on the next keypress (curses delivers `KEY_RESIZE`), and
 * Ctrl-C quits/declines gracefully instead of raising KeyboardInterrupt
 * through the drawing loop.
 */

import { readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { SkillDefinition } from "./catalog.ts";
import { _is_printable } from "./catalog.ts";
import { format_preview } from "./commands.ts";
import type { CommandPreview } from "./commands.ts";
import { apply_plan, build_plan, discover_pairs, render_plan } from "./manager.ts";
import type { ApplyResult, PlanEntry, SkillPair } from "./manager.ts";
import { StateStore } from "./state.ts";

function _safe(text: string): string {
    let result = "";
    for (const ch of text) {
        result += _is_printable(ch) ? ch : " ";
    }
    return result.replaceAll("\n", " ").replaceAll("\r", " ");
}

function _clip(text: string, width: number): string {
    if (width <= 0) {
        return "";
    }
    const safe = _safe(text);
    const chars = [...safe];
    if (chars.length <= width) {
        return safe.padEnd(width);
    }
    if (width === 1) {
        return chars.slice(0, 1).join("");
    }
    return `${chars.slice(0, width - 1).join("")}~`;
}

export function move_cursor(cursor: number, delta: number, count: number): number {
    return Math.max(0, Math.min(Math.max(0, count - 1), cursor + delta));
}

export function toggle_pair(pairs: SkillPair[], index: number): void {
    if (index >= 0 && index < pairs.length) {
        const pair = pairs[index];
        if (pair !== undefined) {
            pair.selected = !pair.selected;
        }
    }
}

const _TARGET_NAMES: Readonly<Record<string, string>> = { agy: "Agy", claude: "Claude Code", opencode: "OpenCode", pi: "Pi" };

export function render_selector(
    pairs: readonly SkillPair[],
    cursor: number,
    width: number,
    height: number,
    opts: { scope?: string } = {},
): string[] {
    const scope = opts.scope ?? "user";
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    if (w < 48 || h < 8) {
        return [_clip(`Terminal too small (${w}x${h}; min 48x8)`, w), ...Array.from({ length: h - 1 }, () => " ".repeat(w))];
    }
    const lines: string[] = [
        _clip(" Skill Manager — select skills per harness", w),
        _clip(` Scope: ${scope} | Existing installations start checked. Space toggles; Enter previews.`, w),
        _clip("-".repeat(w), w),
    ];
    const visible = Math.max(1, h - 5);
    const start = Math.max(0, Math.min(Math.max(0, pairs.length - visible), cursor - Math.floor(visible / 2)));
    const end = Math.min(pairs.length, start + visible);
    for (let index = start; index < end; index += 1) {
        const pair = pairs[index] as SkillPair;
        const target_name = _TARGET_NAMES[pair.target] ?? pair.target;
        const marker = pair.selected ? "[x]" : "[ ]";
        const cursor_mark = index === cursor ? ">" : " ";
        lines.push(_clip(`${cursor_mark}${marker} ${pair.definition.name}  ${target_name}  ${pair.status}`, w));
    }
    if (pairs.length === 0) {
        lines.push(_clip("No valid skill definitions found.", w));
    }
    lines.push(_clip("-".repeat(w), w));
    lines.push(_clip("↑/↓ move  Space toggle  Enter preview  q quit", w));
    while (lines.length < h) {
        lines.push(" ".repeat(w));
    }
    return lines;
}

export function render_plan_screen(
    plan: readonly PlanEntry[],
    width: number,
    height: number,
    opts: { status?: string; offset?: number } = {},
): string[] {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const body = render_plan(plan);
    const visible = Math.max(1, h - 4);
    const start = Math.max(0, Math.min(Math.max(0, body.length - visible), opts.offset ?? 0));
    const lines: string[] = [_clip(" Apply skill-manager plan", w), _clip("-".repeat(w), w)];
    for (const line of body.slice(start, start + visible)) {
        lines.push(_clip(line, w));
    }
    lines.push(_clip(`Plan rows ${start + 1}-${Math.min(body.length, start + visible)} of ${body.length}`, w));
    if (opts.status) {
        lines.push(_clip(`Status: ${opts.status}`, w));
    }
    lines.push(_clip("↑/↓ scroll  y apply  n back  q quit", w));
    return [...lines, ...Array.from({ length: h }, () => " ".repeat(w))].slice(0, h);
}

export function render_results(
    results: readonly ApplyResult[],
    width: number,
    height: number,
    opts: { offset?: number } = {},
): string[] {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const body = results.map((item) => `${item.action}: ${item.skill_id} [${item.target}] — ${item.message}`);
    const visible = Math.max(1, h - 4);
    const start = Math.max(0, Math.min(Math.max(0, body.length - visible), opts.offset ?? 0));
    const lines: string[] = [_clip(" Skill-manager results", w), _clip("-".repeat(w), w)];
    for (const line of body.slice(start, start + visible)) {
        lines.push(_clip(line, w));
    }
    lines.push(_clip(`Results ${start + 1}-${Math.min(body.length, start + visible)} of ${body.length}`, w));
    lines.push(_clip("↑/↓ scroll  Enter return to selections  q quit", w));
    return [...lines, ...Array.from({ length: h }, () => " ".repeat(w))].slice(0, h);
}

export class SkillManagerUIState {
    pairs: SkillPair[];
    cursor: number = 0;
    screen: string = "select";
    scroll: number = 0;
    plan: PlanEntry[] = [];
    results: ApplyResult[] = [];
    quit_requested: boolean = false;

    constructor(pairs: SkillPair[]) {
        this.pairs = pairs;
    }
}

export function apply_ui_key(
    state: SkillManagerUIState,
    key: string,
    opts: { home?: string | null | undefined; project_root?: string | null | undefined } = {},
): "preview" | "apply" | null {
    /** Pure key transition; returns 'preview', 'apply', or null. */
    if (key === "q" || key === "Q" || key === "ESC" || key === "\x1b") {
        state.quit_requested = true;
        return null;
    }
    if (state.screen === "select") {
        if (key === "KEY_UP" || key === "k") {
            state.cursor = move_cursor(state.cursor, -1, state.pairs.length);
        } else if (key === "KEY_DOWN" || key === "j") {
            state.cursor = move_cursor(state.cursor, 1, state.pairs.length);
        } else if (key === " ") {
            toggle_pair(state.pairs, state.cursor);
        } else if (key === "\n" || key === "\r" || key === "KEY_ENTER") {
            state.plan = build_plan(state.pairs, { home: opts.home ?? null, project_root: opts.project_root ?? null });
            state.screen = "plan";
            state.scroll = 0;
            return "preview";
        }
    } else if (state.screen === "plan") {
        if (key === "KEY_UP" || key === "k") {
            state.scroll = Math.max(0, state.scroll - 1);
        } else if (key === "KEY_DOWN" || key === "j") {
            state.scroll = Math.min(state.scroll + 1, Math.max(0, render_plan(state.plan).length - 1));
        } else if (key === "n" || key === "N") {
            state.screen = "select";
            state.plan = [];
            state.scroll = 0;
        } else if (key === "y" || key === "Y") {
            return "apply";
        }
    } else if (state.screen === "results") {
        if (key === "KEY_UP" || key === "k") {
            state.scroll = Math.max(0, state.scroll - 1);
        } else if (key === "KEY_DOWN" || key === "j") {
            state.scroll = Math.min(state.scroll + 1, Math.max(0, state.results.length - 1));
        } else if (key === "\n" || key === "\r" || key === "KEY_ENTER" || key === "n" || key === "N") {
            state.screen = "select";
            state.plan = [];
            state.results = [];
            state.scroll = 0;
        }
    }
    return null;
}

function _draw(lines: readonly string[]): void {
    try {
        process.stdout.write(`\x1b[H\x1b[2J${lines.join("\r\n")}`);
    } catch {
        // Drawing failures are swallowed, mirroring the Python curses.error guard.
    }
}

/** Blocking single-key read from stdin; returns Python-curses-style key names. */
function _read_key(): string {
    const buf = Buffer.alloc(32);
    let count: number;
    try {
        count = readSync(0, buf, 0, buf.length, null);
    } catch {
        return "";
    }
    if (count <= 0) {
        return "";
    }
    const first = buf[0] as number;
    if (first === 0x1b) {
        if (count >= 3 && buf[1] === 0x5b) {
            const code = buf[2] as number;
            if (code === 0x41) return "KEY_UP";
            if (code === 0x42) return "KEY_DOWN";
            if (code === 0x43) return "KEY_RIGHT";
            if (code === 0x44) return "KEY_LEFT";
            if (code === 0x48) return "KEY_HOME";
            if (code === 0x46) return "KEY_END";
        }
        return "\x1b";
    }
    if (first === 13 || first === 10) {
        return "\n";
    }
    return String.fromCharCode(first);
}

function _confirm_dialog(title: string, body: readonly string[]): boolean {
    let offset = 0;
    for (;;) {
        const width = Math.max(1, (process.stdout.columns ?? 80) - 1);
        const height = Math.max(1, process.stdout.rows ?? 24);
        const visible = Math.max(1, height - 4);
        const lines: string[] = [_clip(title, width), _clip("-".repeat(width), width)];
        for (const line of body.slice(offset, offset + visible)) {
            lines.push(_clip(line, width));
        }
        lines.push(_clip("↑/↓ scroll  y confirm  n decline", width));
        _draw([...lines, ...Array.from({ length: height }, () => " ".repeat(width))].slice(0, height));
        const key = _read_key();
        if (key === "") {
            continue;
        }
        if (key === "KEY_UP") {
            offset = Math.max(0, offset - 1);
            continue;
        }
        if (key === "KEY_DOWN") {
            offset = Math.min(Math.max(0, body.length - visible), offset + 1);
            continue;
        }
        if (key === "y" || key === "Y") {
            return true;
        }
        if (key === "n" || key === "N" || key === "q" || key === "Q" || key === "\x1b" || key === "\x03") {
            return false;
        }
    }
}

/** Resolve as much of `p` as exists (Python `Path.resolve(strict=False)` analogue). */
function _resolve_lenient(p: string): string {
    const abs = path.resolve(p);
    let current = abs;
    const rest: string[] = [];
    for (;;) {
        try {
            const real = realpathSync(current);
            return rest.length > 0 ? path.join(real, ...rest) : real;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return abs;
            rest.unshift(path.basename(current));
            current = parent;
        }
    }
}

export function run_skill_manager_tui(
    definitions: Iterable<SkillDefinition>,
    opts: {
        home?: string | null | undefined;
        state_store?: StateStore | null | undefined;
        project_root?: string | null | undefined;
    } = {},
): number {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error("skill-manager requires an interactive TTY; use --validate-catalog for a catalog check");
    }
    const home_path = _resolve_lenient(opts.home ?? homedir());
    const project_root = opts.project_root ?? null;
    const store = (opts.state_store ?? new StateStore(home_path)).load();
    const state = new SkillManagerUIState(
        discover_pairs(definitions, { home: home_path, project_root }),
    );

    const stdin = process.stdin;
    try {
        process.stdout.write("\x1b[?1049h\x1b[?25l");
    } catch {
        // alternate-screen entry is best-effort before raw mode engages
    }
    try {
        stdin.setRawMode?.(true);
    } catch {
        // setRawMode unavailable on this stream; reads below still work
    }
    try {
        while (!state.quit_requested) {
            const height = process.stdout.rows ?? 24;
            const width = process.stdout.columns ?? 80;
            let frame: string[];
            if (state.screen === "select") {
                const scope = project_root !== null ? `user + project ${project_root}` : "per-user";
                frame = render_selector(state.pairs, state.cursor, width - 1, height, { scope });
            } else if (state.screen === "plan") {
                frame = render_plan_screen(state.plan, width - 1, height, { offset: state.scroll });
            } else {
                frame = render_results(state.results, width - 1, height, { offset: state.scroll });
            }
            _draw(frame);
            const key = _read_key();
            if (key === "") {
                continue;
            }
            if (key === "\x03") {
                state.quit_requested = true;
                break;
            }
            const event = apply_ui_key(state, key, { home: home_path, project_root });
            if (event === "apply") {
                const command_confirm = (preview: CommandPreview): boolean =>
                    _confirm_dialog("Approve external command", format_preview(preview).split("\n"));
                const write_confirm = (name: string, action: string, destination: string, digest: string): boolean =>
                    _confirm_dialog(`Confirm ${action} for ${name}`, [
                        `destination: ${destination}`,
                        `content sha256: ${digest}`,
                    ]);
                const conflict_confirm = (
                    name: string,
                    target: string,
                    destination: string,
                    current: string,
                    desired: string,
                ): boolean =>
                    _confirm_dialog(`Replace conflicting skill for ${name} [${target}]?`, [
                        `destination: ${destination}`,
                        `current: ${current}`,
                        `source: ${desired}`,
                        "This can replace user edits.",
                    ]);
                state.results = apply_plan(state.plan, {
                    home: home_path,
                    state_store: store,
                    project_root,
                    confirm_command: command_confirm,
                    confirm_write: write_confirm,
                    confirm_conflict: conflict_confirm,
                });
                state.pairs = discover_pairs(definitions, { home: home_path, project_root });
                state.cursor = move_cursor(state.cursor, 0, state.pairs.length);
                state.scroll = 0;
                state.screen = "results";
            }
        }
    } finally {
        try {
            stdin.setRawMode?.(false);
        } catch {
            // stream may already be closed
        }
        try {
            process.stdout.write("\x1b[?25h\x1b[?1049l");
        } catch {
            // terminal restore is best-effort
        }
    }
    return 0;
}
