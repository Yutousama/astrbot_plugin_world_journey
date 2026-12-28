"""free 模式白天空档自主安排：识别提醒、限定工具、不让模型反问主人。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))
from astrbot_plugin_world_journey.spot_decision import (  # noqa: E402
    SPOT_DECISION_SYSTEM_SUFFIX,
    SPOT_DECISION_TOOL_NAMES,
    SPOT_REMINDER_KEY_PREFIX,
    is_spot_scheduling_reminder,
    select_spot_decision_tools,
    spot_decision_prompt,
)


class SpotDecisionTests(unittest.TestCase):
    def test_only_journey_beat_spot_reminders_are_handled(self):
        self.assertEqual(SPOT_REMINDER_KEY_PREFIX, "spot-remind-")
        self.assertTrue(is_spot_scheduling_reminder({
            "type": "journey.beat",
            "key": "spot-remind-2026-12-28-afternoon-xiamen",
            "text": "2026-12-28 下午还空着。",
        }))
        self.assertFalse(is_spot_scheduling_reminder({
            "type": "journey.beat", "key": "beat-2026-12-28-afternoon",
        }))
        self.assertFalse(is_spot_scheduling_reminder({
            "type": "journey.stay", "key": "spot-remind-2026-12-28-afternoon-xiamen",
        }))
        self.assertFalse(is_spot_scheduling_reminder(None))
        self.assertFalse(is_spot_scheduling_reminder("journey.beat"))

    def test_only_daytime_slot_tools_are_exposed(self):
        tools = [
            SimpleNamespace(name="journey_now"),
            SimpleNamespace(name="journey_set_slot"),
            SimpleNamespace(name="journey_go_to"),
            SimpleNamespace(name="journey_photo"),
            SimpleNamespace(name="journey_plan_change"),
            SimpleNamespace(name="other_plugin_tool"),
        ]
        kept = select_spot_decision_tools(tools)
        self.assertEqual({tool.name for tool in kept}, set(SPOT_DECISION_TOOL_NAMES))

    def test_prompt_uses_candidates_and_forbids_asking_owner(self):
        raw = (
            "2026-12-28 下午还空着。本城开放候选：南普陀、环岛路、八市、厦门方特。"
            '想去哪一处，用 journey_set_slot（spot + period="afternoon"）排进下午。'
        )
        prompt = spot_decision_prompt(raw)
        self.assertIn("南普陀", prompt)
        self.assertIn("journey_set_slot", prompt)
        self.assertIn("morning 或 afternoon", prompt)
        for text in (prompt, SPOT_DECISION_SYSTEM_SUFFIX):
            self.assertIn("不要", text)
        self.assertIn("不要问主人", prompt)
        self.assertIn("不要反问", SPOT_DECISION_SYSTEM_SUFFIX)
        self.assertIn("很短的安排说明", prompt)
        self.assertIn("上游到兜底时间会自动补一处", SPOT_DECISION_SYSTEM_SUFFIX)

    def test_prompt_treats_event_text_as_internal_material(self):
        prompt = spot_decision_prompt("（候选）")
        self.assertIn("不是主人发来的问题", prompt)
        self.assertNotIn("请主人", prompt)


if __name__ == "__main__":
    unittest.main()
