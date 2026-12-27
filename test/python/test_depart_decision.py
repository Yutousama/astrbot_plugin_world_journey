"""pet_decide 自主发车决策的纯逻辑：提醒识别、工具白名单、提示词约束。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))
from astrbot_plugin_world_journey.depart_decision import (  # noqa: E402
    DECISION_TOOL_NAMES,
    DEPART_DECISION_PROMPT,
    DEPART_DECISION_SYSTEM_SUFFIX,
    MAX_DECISION_STEPS,
    decision_event_key,
    decision_reply,
    is_pet_depart_reminder,
    select_decision_tools,
)


class DepartDecisionTests(unittest.TestCase):
    def test_only_depart_reminder_events_are_handled(self):
        self.assertTrue(is_pet_depart_reminder({
            "type": "journey.stay", "key": "depart-reminder-2026-12-27",
        }))
        self.assertTrue(is_pet_depart_reminder({
            "type": "journey.stay", "key": "depart-reminder-2026-12-27-changsha",
        }))
        self.assertFalse(is_pet_depart_reminder({
            "type": "journey.stay", "key": "stay-abc",
        }))
        self.assertFalse(is_pet_depart_reminder({
            "type": "journey.beat", "key": "depart-reminder-2026-12-27",
        }))
        self.assertFalse(is_pet_depart_reminder({
            "type": "journey.ask", "key": "depart-reminder-2026-12-27",
        }))
        self.assertFalse(is_pet_depart_reminder(None))
        self.assertFalse(is_pet_depart_reminder("journey.stay"))

    def test_decision_key_is_scoped_by_target(self):
        event = {"key": "depart-reminder-2026-12-27"}
        a = decision_event_key(event, "platform:FriendMessage:one")
        b = decision_event_key(event, "platform:FriendMessage:two")
        self.assertNotEqual(a, b)
        self.assertEqual(decision_event_key(event, ""), "")
        self.assertEqual(decision_event_key({}, "target"), "")

    def test_only_small_decision_tool_set_is_exposed(self):
        tools = [
            SimpleNamespace(name="journey_now"),
            SimpleNamespace(name="journey_go_to"),
            SimpleNamespace(name="journey_stay"),
            SimpleNamespace(name="journey_return_home"),
            SimpleNamespace(name="journey_photo"),
            SimpleNamespace(name="journey_eat"),
            SimpleNamespace(name="other_plugin_tool"),
        ]
        kept = select_decision_tools(tools)
        self.assertEqual({tool.name for tool in kept}, set(DECISION_TOOL_NAMES))
        self.assertNotIn("journey_photo", [tool.name for tool in kept])
        self.assertNotIn("other_plugin_tool", [tool.name for tool in kept])
        self.assertGreaterEqual(MAX_DECISION_STEPS, 4)

    def test_prompts_tell_llm_to_decide_itself_and_then_talk_to_owner(self):
        for text in (DEPART_DECISION_PROMPT, DEPART_DECISION_SYSTEM_SUFFIX):
            self.assertIn("journey_go_to", text)
            self.assertIn("自己", text)
            self.assertIn("主人", text)
        # 不让模型照抄旧提醒、反问主人；出发必须真的调工具。
        self.assertIn("不要问主人", DEPART_DECISION_SYSTEM_SUFFIX)
        self.assertIn("必须实际调用 `journey_go_to`", DEPART_DECISION_SYSTEM_SUFFIX)
        self.assertIn("以你自己的口吻", DEPART_DECISION_SYSTEM_SUFFIX)
        # 留在原地不需要也不应该调用 journey_stay（没有已定行程时它不延长休息）。
        self.assertIn("不要调用 `journey_stay`", DEPART_DECISION_SYSTEM_SUFFIX)
        self.assertIn("不要照抄", DEPART_DECISION_PROMPT)

    def test_decision_reply_uses_llm_final_text_only(self):
        self.assertEqual(decision_reply(SimpleNamespace(completion_text=" 我决定再留一天。 ")), "我决定再留一天。")
        self.assertEqual(decision_reply(SimpleNamespace(completion_text="")), "")
        self.assertEqual(decision_reply(None), "")


if __name__ == "__main__":
    unittest.main()
