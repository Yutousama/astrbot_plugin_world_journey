"""自动更新上游：时间解析与下一次触发时刻。"""
from __future__ import annotations

import json
import sys
import unittest
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = ROOT / "plugin" / "astrbot_plugin_world_journey"
sys.path.insert(0, str(ROOT / "plugin"))

from astrbot_plugin_world_journey import upstream_auto  # noqa: E402


class AutoUpdateTimeTests(unittest.TestCase):
    def test_parse_valid_and_invalid_times(self) -> None:
        self.assertEqual(upstream_auto.parse_auto_update_time("01:00"), (1, 0))
        self.assertEqual(upstream_auto.parse_auto_update_time(" 23:59 "), (23, 59))
        self.assertEqual(upstream_auto.parse_auto_update_time("00:00"), (0, 0))
        for bad in ("", None, "24:00", "12:60", "1:00", "01:00:00", "noon", 100):
            with self.subTest(bad=bad):
                self.assertIsNone(upstream_auto.parse_auto_update_time(bad))

    def test_next_time_before_target_is_today(self) -> None:
        now = datetime(2026, 12, 27, 0, 30, 15, 123456)
        self.assertEqual(
            upstream_auto.next_auto_update_at(now, "01:00"),
            datetime(2026, 12, 27, 1, 0, 0),
        )

    def test_next_time_at_exact_target_is_now_and_one_second_after_is_tomorrow(self) -> None:
        exact = datetime(2026, 12, 27, 1, 0, 0)
        self.assertEqual(upstream_auto.next_auto_update_at(exact, "01:00"), exact)
        self.assertEqual(
            upstream_auto.next_auto_update_at(datetime(2026, 12, 27, 1, 0, 1), "01:00"),
            datetime(2026, 12, 28, 1, 0, 0),
        )

    def test_next_time_rolls_over_month_and_year(self) -> None:
        self.assertEqual(
            upstream_auto.next_auto_update_at(datetime(2026, 12, 31, 23, 0), "01:00"),
            datetime(2027, 1, 1, 1, 0, 0),
        )
        self.assertEqual(
            upstream_auto.next_auto_update_at(datetime(2026, 12, 27, 23, 59), "00:00"),
            datetime(2026, 12, 28, 0, 0, 0),
        )

    def test_next_time_invalid_is_none(self) -> None:
        self.assertIsNone(
            upstream_auto.next_auto_update_at(datetime(2026, 12, 27, 0, 0), "25:00")
        )
        self.assertIsNone(
            upstream_auto.next_auto_update_at(datetime(2026, 12, 27, 0, 0), "")
        )

    def test_schema_defaults_are_off_and_one_am(self) -> None:
        schema = json.loads((PLUGIN_DIR / "_conf_schema.json").read_text(encoding="utf-8"))
        enabled = schema["auto_update_upstream"]
        time_value = schema["auto_update_upstream_time"]
        self.assertIs(enabled["default"], False)
        self.assertEqual(time_value["default"], "01:00")
        self.assertEqual(time_value["default"], upstream_auto.DEFAULT_AUTO_UPDATE_TIME)
        self.assertEqual(enabled["type"], "bool")
        self.assertEqual(time_value["type"], "string")
        self.assertTrue(enabled["description"].startswith("【上游更新】"))
        self.assertTrue(time_value["description"].startswith("【上游更新】"))
        self.assertFalse(schema["allow_upstream_update"]["default"])


if __name__ == "__main__":
    unittest.main()
