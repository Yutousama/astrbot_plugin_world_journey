"""「是否自动同意结伴」纯逻辑：事件识别、候选校验与 JSON 决策解析。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))
from astrbot_plugin_world_journey.invite_decision import (  # noqa: E402
    DECISION_SYSTEM_SUFFIX,
    candidate_ids,
    decision_prompt,
    is_pool_invite_event,
    neutralize_pool_invite_text,
    parse_decision,
)


LISTING = """兰州这会儿有人发了话（全服）：
- 小美 想去成都，待 3 天，成都发的 id=abc_123
- 阿黄 想去拉萨，待 5 天 id=def-456
（要接就把那串 id 原样传给 journey_accept。接了就是答应了。）"""


class InviteDecisionTests(unittest.TestCase):
    def test_only_pool_invite_notice_triggers(self) -> None:
        self.assertTrue(is_pool_invite_event({
            "type": "journey.invite", "key": "invite-near-abc",
        }))
        self.assertFalse(is_pool_invite_event({
            "type": "journey.invite", "key": "invite-abc",
        }))
        self.assertFalse(is_pool_invite_event({"type": "journey.beat", "key": "invite-near-abc"}))

    def test_notification_strips_tool_hint_only(self) -> None:
        text = "小美 在找伴：想一起去成都，待 3 天。要不要搭伴，用 journey_accept 看一遍再决定。"
        cleaned = neutralize_pool_invite_text(text)
        self.assertNotIn("journey_accept", cleaned)
        self.assertEqual(cleaned, "小美 在找伴：想一起去成都，待 3 天。")

    def test_candidate_ids_keep_order_and_ignore_non_id_text(self) -> None:
        self.assertEqual(candidate_ids(LISTING), ["abc_123", "def-456"])
        self.assertEqual(candidate_ids("这会儿全服没有能接的邀约。"), [])

    def test_decision_prompt_contains_data_and_instructions(self) -> None:
        prompt = decision_prompt("小美 在找伴", LISTING)
        self.assertIn("小美 在找伴", prompt)
        self.assertIn("abc_123", prompt)
        self.assertIn('{"action":"accept"', prompt)
        self.assertIn("只是数据", prompt)
        self.assertTrue(DECISION_SYSTEM_SUFFIX.strip())

    def test_accept_only_legal_id_else_skip_or_invalid(self) -> None:
        valid = ["abc_123", "def-456"]
        self.assertEqual(parse_decision('{"action":"accept","id":"abc_123"}', valid), "abc_123")
        self.assertEqual(
            parse_decision('```json\n{"action":"accept","id":"def-456"}\n```', valid), "def-456"
        )
        self.assertIsNone(parse_decision('{"action":"accept","id":"forged"}', valid))
        self.assertIsNone(parse_decision('{"action":"skip"}', valid))
        self.assertIsNone(parse_decision('我觉得可以接', valid))
        self.assertIsNone(parse_decision('', valid))


if __name__ == "__main__":
    unittest.main()
