"""Headless tests for skill-manager checkbox and preview TUI state."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.skill_manager.catalog import parse_definition  # noqa: E402
from agent_bus.skill_manager.manager import PlanEntry, SkillPair  # noqa: E402
from agent_bus.skill_manager.ui import (
    SkillManagerUIState,
    apply_ui_key,
    move_cursor,
    render_plan_screen,
    render_selector,
    toggle_pair,
)  # noqa: E402


class SkillUITests(unittest.TestCase):
    def pair(self, skill_id: str, target: str, selected: bool) -> SkillPair:
        definition = parse_definition(
            {
                "schema_version": 1, "id": skill_id, "name": skill_id,
                "description": "A test skill.", "source": {"type": "local", "path": "~/source"},
                "targets": [target],
            }
        )
        return SkillPair(definition, target, (), selected)

    def test_checkbox_selection_and_cursor_bounds(self) -> None:
        pairs = [self.pair("agent-bus", "pi", True), self.pair("ponytail", "claude", False)]
        state = SkillManagerUIState(pairs)
        apply_ui_key(state, "KEY_DOWN")
        self.assertEqual(state.cursor, 1)
        apply_ui_key(state, " ")
        self.assertTrue(pairs[1].selected)
        apply_ui_key(state, "KEY_DOWN")
        self.assertEqual(state.cursor, 1)
        self.assertEqual(move_cursor(0, -1, 2), 0)
        toggle_pair(pairs, 0)
        self.assertFalse(pairs[0].selected)

    def test_selection_enters_preview_and_y_only_requests_apply(self) -> None:
        pair = self.pair("agent-bus", "pi", True)
        state = SkillManagerUIState([pair])
        event = apply_ui_key(state, "KEY_ENTER")
        self.assertEqual(event, "preview")
        self.assertEqual(state.screen, "plan")
        event = apply_ui_key(state, "y")
        self.assertEqual(event, "apply")

    def test_preview_navigation_and_cancel_return_to_selection(self) -> None:
        state = SkillManagerUIState([self.pair("skill-a", "pi", True), self.pair("skill-b", "pi", True)])
        apply_ui_key(state, "KEY_ENTER")
        apply_ui_key(state, "KEY_DOWN")
        self.assertEqual(state.scroll, 1)
        apply_ui_key(state, "n")
        self.assertEqual(state.screen, "select")
        self.assertEqual(state.scroll, 0)

    def test_renderers_return_fixed_grids_and_show_checkbox_state(self) -> None:
        pairs = [self.pair("agent-bus", "pi", True), self.pair("ponytail", "claude", False)]
        frame = render_selector(pairs, 0, 80, 12)
        self.assertEqual(len(frame), 12)
        self.assertTrue(all(len(line) == 80 for line in frame))
        self.assertTrue(any("[x] agent-bus" in line for line in frame))
        self.assertTrue(any("[ ] ponytail" in line for line in frame))
        self.assertEqual(len(render_selector(pairs, 0, 20, 4)), 4)

    def test_preview_scroll_keeps_bottom_confirmation_visible(self) -> None:
        pair = self.pair("agent-bus", "pi", True)
        plan = [PlanEntry(pair, f"action-{index}", (), "local:source") for index in range(20)]
        frame = render_plan_screen(plan, 50, 8, offset=12)
        self.assertEqual(len(frame), 8)
        self.assertTrue(any("y apply" in line for line in frame))
        self.assertTrue(any("Plan rows" in line for line in frame))


if __name__ == "__main__":
    unittest.main()
