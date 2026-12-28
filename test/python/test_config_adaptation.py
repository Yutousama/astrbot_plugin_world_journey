"""AstrBot 配置 → 上游 2.23.2 字段的映射与旧发车开关迁移。"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))
from astrbot_plugin_world_journey.config_map import (  # noqa: E402
    FIELD_MAP,
    PANEL_DROPPED_ENGINE_DEFAULTS,
    build_engine_config,
)


class ConfigAdaptationTests(unittest.TestCase):
    def test_old_ask_before_depart_true_becomes_ask_user(self) -> None:
        engine = build_engine_config({"ask_before_depart": True})["engine"]
        self.assertEqual(engine["departMode"], "ask_user")
        # 新默认 auto_accept_invites=True：旧的接邀约确认卡片让位给自动/LLM 决策。
        self.assertIs(engine["askBeforeDepart"], False)
        # 用户显式关掉自动结伴时，旧用户接邀约仍先收到点头卡片。
        engine = build_engine_config({
            "ask_before_depart": True, "auto_accept_invites": False,
        })["engine"]
        self.assertIs(engine["askBeforeDepart"], True)

    def test_default_uses_upstream_pet_decide_not_old_auto(self) -> None:
        engine = build_engine_config({"ask_before_depart": False})["engine"]
        self.assertEqual(engine["departMode"], "pet_decide")
        self.assertIs(engine["askBeforeDepart"], False)
        self.assertNotIn("askBeforeDepart", FIELD_MAP.values())

    def test_explicit_new_mode_wins_and_auto_invites_bypasses_ask_card(self) -> None:
        self.assertEqual(
            build_engine_config({"depart_mode": "auto"})["engine"]["departMode"], "auto"
        )
        engine = build_engine_config({
            "depart_mode": "ask_user", "auto_accept_invites": True,
        })["engine"]
        self.assertEqual(engine["departMode"], "ask_user")
        self.assertIs(engine["askBeforeDepart"], False)
        engine = build_engine_config({
            "depart_mode": "ask_user", "auto_accept_invites": False,
        })["engine"]
        self.assertIs(engine["askBeforeDepart"], True)
        # 未写该键的旧配置按新默认（开）处理，不受旧 askBeforeDepart 卡住。
        engine = build_engine_config({"depart_mode": "ask_user"})["engine"]
        self.assertIs(engine["askBeforeDepart"], False)

    def test_all_new_applicable_fields_are_mapped(self) -> None:
        mapped = {
            "depart_mode": "departMode",
            "return_home_mode": "returnHomeMode",
            "spot_scheduling_mode": "spotSchedulingMode",
            "weekday_spot_mode": "weekdaySpotMode",
            "wait_mode": "waitMode",
            "wait_day_min_minutes": "waitDayMinMinutes",
            "willingness_enabled": "willingnessEnabled",
            "will_stay_floor": "willStayFloor",
            "will_short": "willShort",
            "will_long": "willLong",
            "will_far": "willFar",
            "wake_hour": "wakeHour",
            "sleep_hour": "sleepHour",
            "breakfast_hour": "breakfastHour",
            "lunch_hour": "lunchHour",
            "dinner_hour": "dinnerHour",
            "image_enabled": "imageEnabled",
            "offline_backfill_photo": "offlineBackfillPhoto",
            "update_notice_enabled": "updateNoticeEnabled",
            "hub_url": "hubUrl",
        }
        for plugin_key, engine_key in mapped.items():
            self.assertEqual(FIELD_MAP.get(plugin_key), engine_key, plugin_key)
        config = {
            "depart_mode": "auto", "return_home_mode": "travel",
            "spot_scheduling_mode": "auto", "weekday_spot_mode": "casual",
            "wait_mode": True, "wait_day_min_minutes": 30,
            "willingness_enabled": False, "will_stay_floor": 500,
            "will_short": 2000, "will_long": 5000, "will_far": 9000,
            "wake_hour": 6.5, "sleep_hour": 22.5, "breakfast_hour": 7.0,
            "lunch_hour": 12.0, "dinner_hour": 18.0,
            "image_enabled": False, "offline_backfill_photo": False,
            "update_notice_enabled": False, "hub_url": "https://hub.example.com",
        }
        engine = build_engine_config(config)["engine"]
        for engine_key in mapped.values():
            self.assertIn(engine_key, engine)
        self.assertEqual(engine["returnHomeMode"], "travel")
        self.assertEqual(engine["wakeHour"], 6.5)
        self.assertEqual(engine["hubUrl"], "https://hub.example.com")
        self.assertIs(engine["imageEnabled"], False)
        self.assertIs(engine["updateNoticeEnabled"], False)

    def test_external_prompt_center_is_not_mapped_and_builtin_is_forced(self) -> None:
        self.assertNotIn("image_prompt_source", FIELD_MAP)
        self.assertEqual(PANEL_DROPPED_ENGINE_DEFAULTS["imagePromptSource"], "builtin")
        engine = build_engine_config({})["engine"]
        self.assertEqual(engine["imagePromptSource"], "builtin")
        # extra_config remains the explicit escape hatch and is merged last.
        engine = build_engine_config({
            "extra_config": {"imageEnabled": False, "imagePromptSource": "center"},
        })["engine"]
        self.assertIs(engine["imageEnabled"], False)
        self.assertEqual(engine["imagePromptSource"], "center")

    def test_missing_spot_scheduling_mode_defaults_to_free(self) -> None:
        self.assertEqual(build_engine_config({})["engine"]["spotSchedulingMode"], "free")
        self.assertEqual(
            build_engine_config({"spot_scheduling_mode": "auto"})["engine"]["spotSchedulingMode"],
            "auto",
        )

    def test_hub_url_defaults_to_public_hub_but_explicit_blank_stays_blank(self) -> None:
        public_hub = "https://hub.cooppetsjourney.top"
        self.assertEqual(build_engine_config({})["engine"]["hubUrl"], public_hub)
        self.assertEqual(build_engine_config({"hub_url": ""})["engine"]["hubUrl"], "")
        self.assertEqual(
            build_engine_config({"hub_url": "https://hub.example.com"})["engine"]["hubUrl"],
            "https://hub.example.com",
        )
        self.assertEqual(
            build_engine_config({"extra_config": {"hubUrl": "https://hub.example.com"}})["engine"]["hubUrl"],
            "https://hub.example.com",
        )
        schema_path = ROOT / "plugin" / "astrbot_plugin_world_journey" / "_conf_schema.json"
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        self.assertEqual(schema["hub_url"]["default"], public_hub)
        self.assertIn(public_hub, schema["hub_url"]["hint"])


if __name__ == "__main__":
    unittest.main()
