/**
 * Headless tests for skill-manager checkbox and preview TUI state.
 *
 * Mechanical 1:1 port of `tests/test_skill_ui.py` (node:test). The TS UI
 * state machine mirrors Python names 1:1 (`apply_ui_key`, `move_cursor`,
 * `toggle_pair`, `render_selector`, `render_plan_screen`, `PlanEntry`).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { parse_definition } from "../src/skill_manager/catalog.ts";
import { PlanEntry, SkillPair } from "../src/skill_manager/manager.ts";
import {
    SkillManagerUIState,
    apply_ui_key,
    move_cursor,
    render_plan_screen,
    render_selector,
    toggle_pair,
} from "../src/skill_manager/ui.ts";

function pair(skillId: string, target: string, selected: boolean): SkillPair {
    const definition = parse_definition({
        schema_version: 1,
        id: skillId,
        name: skillId,
        description: "A test skill.",
        source: { type: "local", path: "~/source" },
        targets: [target],
    });
    return new SkillPair(definition, target, [], selected);
}

test("test_checkbox_selection_and_cursor_bounds", () => {
    const pairs = [pair("agent-bus", "pi", true), pair("ponytail", "claude", false)];
    const state = new SkillManagerUIState(pairs);
    apply_ui_key(state, "KEY_DOWN");
    assert.equal(state.cursor, 1);
    apply_ui_key(state, " ");
    assert.equal(pairs[1]?.selected, true);
    apply_ui_key(state, "KEY_DOWN");
    assert.equal(state.cursor, 1);
    assert.equal(move_cursor(0, -1, 2), 0);
    toggle_pair(pairs, 0);
    assert.equal(pairs[0]?.selected, false);
});

test("test_selection_enters_preview_and_y_only_requests_apply", () => {
    const p = pair("agent-bus", "pi", true);
    const state = new SkillManagerUIState([p]);
    const event = apply_ui_key(state, "KEY_ENTER");
    assert.equal(event, "preview");
    assert.equal(state.screen, "plan");
    const event2 = apply_ui_key(state, "y");
    assert.equal(event2, "apply");
});

test("test_preview_navigation_and_cancel_return_to_selection", () => {
    const state = new SkillManagerUIState([
        pair("skill-a", "pi", true),
        pair("skill-b", "pi", true),
    ]);
    apply_ui_key(state, "KEY_ENTER");
    apply_ui_key(state, "KEY_DOWN");
    assert.equal(state.scroll, 1);
    apply_ui_key(state, "n");
    assert.equal(state.screen, "select");
    assert.equal(state.scroll, 0);
});

test("test_renderers_return_fixed_grids_and_show_checkbox_state", () => {
    const pairs = [pair("agent-bus", "pi", true), pair("ponytail", "claude", false)];
    const frame = render_selector(pairs, 0, 80, 12);
    assert.equal(frame.length, 12);
    assert.ok(frame.every((line) => line.length === 80));
    assert.ok(frame.some((line) => line.includes("[x] agent-bus")));
    assert.ok(frame.some((line) => line.includes("[ ] ponytail")));
    assert.equal(render_selector(pairs, 0, 20, 4).length, 4);
});

test("test_preview_scroll_keeps_bottom_confirmation_visible", () => {
    const p = pair("agent-bus", "pi", true);
    const plan = Array.from({ length: 20 }, (_v, index) => new PlanEntry(p, `action-${index}`, [], "local:source"));
    const frame = render_plan_screen(plan, 50, 8, { offset: 12 });
    assert.equal(frame.length, 8);
    assert.ok(frame.some((line) => line.includes("y apply")));
    assert.ok(frame.some((line) => line.includes("Plan rows")));
});
