"""主动图优先级回归：不连接真实生图或聊天服务。"""
from __future__ import annotations

import logging
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugin"))
from astrbot_plugin_world_journey import event_pump  # noqa: E402


def report(**fields):
    return {"seq": 10, "type": "journey.beat", "text": "活动汇报", "sceneKey": "scene-a",
            "ts": "2026-12-05T01:41:57Z", **fields}


def auto(**fields):
    return {"seq": 11, "type": "journey.photo", "text": "自动照", "sceneKey": "scene-a",
            "ts": "2026-12-05T01:42:39Z", "photoOrigin": "automatic", "photo": {"file": "auto.png"},
            **fields}


class EventPumpImageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.events = []
        self.inflight = []
        self.deliver = AsyncMock(side_effect=lambda target, text, image: bool(image))
        self.factory = AsyncMock(return_value=(b"report", ""))
        self.bridge = AsyncMock()
        self.bridge.media.return_value = b"auto"
        self.bridge.events.side_effect = lambda after, limit: {
            "events": [item for item in self.events if item["seq"] > after],
            "eventLogId": "log", "automaticPhotoSceneKeys": self.inflight,
        }
        self.target = "session"
        self.state = {"event_log_id": "log", "last_seq": 9}
        self.pump = event_pump.EventPump(
            bridge=self.bridge, state=self.state, save_state=lambda: None,
            log=logging.getLogger(__name__), enabled=True, debounce_seconds=0,
            target="", fallback_umo=lambda: self.target, deliver=self.deliver, image_factory=self.factory,
        )

    async def test_ready_auto_behind_report(self):
        self.events = [report(trigger="debounce"), auto(trigger="debounce")]
        await self.pump._tick()  # 报告进入防抖队列
        await self.pump._tick()  # 到期：只发汇报文字
        self.assertEqual(self.state["last_seq"], 10)
        self.deliver.assert_awaited_once_with("session", "活动汇报", None)
        await self.pump._tick()  # 自动照进入防抖队列
        await self.pump._tick()  # 到期：正常发图
        self.assertEqual(self.state["last_seq"], 11)
        self.deliver.assert_awaited_with("session", "自动照", b"auto")
        self.factory.assert_not_awaited()

    async def test_auto_in_flight_finishes_while_waiting(self):
        self.inflight = ["scene-a"]

        def complete(after, limit):
            if self.bridge.events.await_count == 2:
                self.events = [auto()]
                self.inflight = []
            return {"eventLogId": "log", "events": self.events, "automaticPhotoSceneKeys": self.inflight}

        self.bridge.events.side_effect = complete
        with patch.object(event_pump, "AUTO_PHOTO_POLL_SECONDS", 0.02):
            await self.pump._send_event(report())
        self.factory.assert_not_awaited()
        self.deliver.assert_awaited_once_with("session", "活动汇报", None)

    async def test_inflight_failure_falls_back_without_waiting_full_window(self):
        self.bridge.events.side_effect = [
            {"eventLogId": "log", "events": [], "automaticPhotoSceneKeys": ["scene-a"]},
            {"eventLogId": "log", "events": [], "automaticPhotoSceneKeys": []},
            {"eventLogId": "log", "events": [], "automaticPhotoSceneKeys": []},
        ]
        with patch.object(event_pump, "AUTO_PHOTO_POLL_SECONDS", 0.02):
            await self.pump._send_event(report())
        self.factory.assert_awaited_once()
        self.deliver.assert_awaited_once_with("session", "活动汇报", b"report")

    async def test_inflight_timeout_falls_back_then_hides_late_auto(self):
        self.inflight = ["scene-a"]
        with patch.object(event_pump, "AUTO_PHOTO_WAIT_SECONDS", 0):
            await self.pump._send_event(report())
        self.factory.assert_awaited_once()
        await self.pump._send_event(auto(ts="2026-12-05T01:46:39Z", sceneTs="2026-12-05T01:41:57Z"))
        self.deliver.assert_awaited_once_with("session", "活动汇报", b"report")
        await self.pump._send_event(auto(photoOrigin="manual"))
        self.deliver.assert_awaited_with("session", "自动照", b"auto")

    async def test_auto_finishes_during_report_generation(self):
        def generate(event):
            self.events = [auto()]
            return b"report", ""

        self.factory.side_effect = generate
        await self.pump._send_event(report())
        self.factory.assert_awaited_once()
        self.deliver.assert_awaited_once_with("session", "活动汇报", None)

    async def test_failed_auto_and_unreadable_attachment_fall_back(self):
        self.events = [auto()]
        self.bridge.media.side_effect = RuntimeError("missing")
        await self.pump._send_event(report())
        self.deliver.assert_awaited_once_with("session", "活动汇报", b"report")

    async def test_previously_delivered_auto_only_matches_same_target_and_window(self):
        await self.pump._send_event(auto(seq=8))
        await self.pump._send_event(report())
        self.deliver.assert_awaited_with("session", "活动汇报", None)
        self.factory.assert_not_awaited()
        await self.pump._send_event(report(ts="2026-12-05T01:50:00Z"))
        self.deliver.assert_awaited_with("session", "活动汇报", b"report")
        self.target = "another"
        await self.pump._send_event(report())
        self.deliver.assert_awaited_with("another", "活动汇报", b"report")

    async def test_manual_unknown_and_other_scene_never_block_report(self):
        self.events = [auto(photoOrigin="manual"), auto(seq=12, photoOrigin=None), auto(seq=13, sceneKey="other")]
        await self.pump._send_event(report())
        self.factory.assert_awaited_once()
        self.deliver.assert_awaited_once_with("session", "活动汇报", b"report")

    async def test_unconfirmed_delivery_does_not_block_automatic(self):
        self.deliver.side_effect = None
        self.deliver.return_value = False
        await self.pump._send_event(report())
        await self.pump._send_event(auto())
        self.deliver.assert_awaited_with("session", "自动照", b"auto")
        self.assertEqual(self.deliver.await_count, 2)

    async def test_mailtrip_event_is_dropped_without_delivery_or_image(self):
        event = report(type="journey.mailtrip", key="mail-trip-1", text="来信约你去成都。")
        await self.pump._send_event(event)
        self.deliver.assert_not_awaited()
        self.factory.assert_not_awaited()

    async def test_update_event_only_goes_to_chat_context(self):
        remember = AsyncMock()
        self.pump.remember_report = remember
        event = report(type="journey.update", key="update-1", text="扩展有新版：发现新旅程")
        await self.pump._send_event(event)
        remember.assert_awaited_once_with("session", "扩展有新版：发现新旅程")
        self.deliver.assert_not_awaited()
        self.factory.assert_not_awaited()

    async def test_pool_invite_text_is_cleaned_and_delivered_hook_runs_once(self):
        seen = []
        self.pump.on_delivered = lambda event, target: seen.append((event.get("key"), target))
        self.deliver.return_value = False
        event = report(
            type="journey.invite",
            key="invite-near-abc",
            text="小美 在找伴：想一起去成都，待 3 天。要不要搭伴，用 journey_accept 看一遍再决定。",
        )
        await self.pump._send_event(event)
        self.deliver.assert_awaited_once()
        delivered_text = self.deliver.await_args.args[1]
        self.assertNotIn("journey_accept", delivered_text)
        self.assertIn("小美 在找伴", delivered_text)
        self.factory.assert_not_awaited()
        self.assertEqual(seen, [("invite-near-abc", "session")])

    async def test_silent_auto_mode_still_offers_pool_invite_to_decision_hook(self):
        seen = []
        self.pump.deliver_enabled = lambda: False
        self.pump.on_delivered = lambda event, target: seen.append((event.get("key"), target))
        await self.pump._send_event(report(type="journey.beat", key="beat-1"))
        await self.pump._send_event(report(
            type="journey.invite", key="invite-near-silent",
            text="小美 在找伴：想一起去成都，待 3 天。要不要搭伴，用 journey_accept 看一遍再决定。",
        ))
        self.deliver.assert_not_awaited()
        self.factory.assert_not_awaited()
        self.assertEqual(seen, [("invite-near-silent", "session")])

    async def test_event_handler_can_take_over_pet_decide_reminder(self):
        seen = []
        handler = AsyncMock(return_value=True)
        self.pump.event_handler = handler
        self.pump.on_delivered = lambda event, target: seen.append((event.get("key"), target))
        event = report(
            type="journey.stay", key="depart-reminder-2026-12-27",
            text="在长沙歇够了。想去哪儿跟我说一声。", trigger="debounce",
        )
        self.events = [event]
        await self.pump._tick()  # 进入防抖队列
        await self.pump._tick()  # 到期后先交给接管钩子
        handler.assert_awaited_once_with(event, "session")
        self.deliver.assert_not_awaited()
        self.factory.assert_not_awaited()
        self.assertEqual(self.state["last_seq"], 10)
        self.assertEqual(seen, [("depart-reminder-2026-12-27", "session")])

    async def test_event_handler_can_take_over_spot_scheduling_reminder(self):
        seen = []
        handler = AsyncMock(return_value=True)
        self.pump.event_handler = handler
        self.pump.on_delivered = lambda event, target: seen.append((event.get("key"), target))
        event = report(
            type="journey.beat", key="spot-remind-2026-12-28-afternoon-xiamen",
            text='2026-12-28 下午还空着。本城开放候选：南普陀、环岛路。想去哪一处，用 journey_set_slot 排进下午。',
        )
        await self.pump._send_event(event)
        handler.assert_awaited_once_with(event, "session")
        # 内部候选提醒不再原样发给主人，也不触发起图。
        self.deliver.assert_not_awaited()
        self.factory.assert_not_awaited()
        self.assertEqual(seen, [("spot-remind-2026-12-28-afternoon-xiamen", "session")])

    async def test_event_handler_returning_false_keeps_normal_delivery(self):
        handler = AsyncMock(return_value=False)
        self.pump.event_handler = handler
        self.pump.image_factory = None
        event = report(type="journey.stay", key="stay-other", text="普通停留事件")
        self.events = [event]
        await self.pump._send_event(event)
        handler.assert_awaited_once_with(event, "session")
        self.deliver.assert_awaited_once_with("session", "普通停留事件", None)

    async def test_event_handler_failure_falls_back_to_normal_delivery(self):
        handler = AsyncMock(side_effect=RuntimeError("boom"))
        self.pump.event_handler = handler
        self.pump.image_factory = None
        event = report(type="journey.stay", key="stay-other", text="普通停留事件")
        await self.pump._send_event(event)
        handler.assert_awaited_once()
        self.deliver.assert_awaited_once_with("session", "普通停留事件", None)

    async def test_disabled_proactive_does_not_hand_reminder_to_llm(self):
        handler = AsyncMock(return_value=True)
        self.pump.event_handler = handler
        self.pump.deliver_enabled = lambda: False
        await self.pump._send_event(report(
            type="journey.stay", key="depart-reminder-2026-12-27", text="旧提醒",
        ))
        handler.assert_not_awaited()
        self.deliver.assert_not_awaited()
