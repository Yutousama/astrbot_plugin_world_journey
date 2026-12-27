"""足迹只读汇总与地图地址校验的纯逻辑测试。"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))

from astrbot_plugin_world_journey import config_web as cfg  # noqa: E402
from astrbot_plugin_world_journey import config_map  # noqa: E402
from astrbot_plugin_world_journey import content_web as cw  # noqa: E402


class FootprintsPlugin:
    def __init__(self, root: Path, **config) -> None:
        self.data_dir = root
        self.plugin_dir = ROOT / "plugin" / "astrbot_plugin_world_journey"
        self.engine_dir = root / "engine"
        self.engine_dir.mkdir(parents=True, exist_ok=True)
        self.cfg = {"footprint_map_base_url": "https://map.example.com///", **config}
        self.diary_dir = root / "diary"
        self.memory_dir = root / "memory"

    def _diary_dirs(self):
        return [self.diary_dir]

    def _effective_memory_dir(self):
        return self.memory_dir if self.memory_dir.is_dir() else None


def write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def write_jsonl(path: Path, items: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(item, ensure_ascii=False) for item in items), encoding="utf-8")


class MapUrlTests(unittest.TestCase):
    def test_valid_values_and_empty(self) -> None:
        self.assertEqual(cfg.normalize_footprint_map_base_url(""), "")
        self.assertEqual(cfg.normalize_footprint_map_base_url("  "), "")
        self.assertEqual(
            cfg.normalize_footprint_map_base_url(" HTTPS://Map.Example.com/base/// "),
            "https://map.example.com/base",
        )
        self.assertEqual(cfg.normalize_footprint_map_base_url("http://127.0.0.1:8080/"), "http://127.0.0.1:8080")

    def test_invalid_values_rejected(self) -> None:
        for value in (
            "map.example.com", "ftp://map.example.com", "https://map.example.com/?token=x",
            "https://map.example.com/#part", "https://user:pass@map.example.com",
            "https://map.example.com/a b", "https://:bad",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                cfg.normalize_footprint_map_base_url(value)

    def test_config_normalize_strips_slash_and_rejects_bad_protocol(self) -> None:
        schema = {"footprint_map_base_url": {"description": "【旅行】足迹瓦片地图地址", "type": "string", "default": ""}}
        result = cfg.normalize_changes(schema, {}, {"footprint_map_base_url": "https://map.example.com/"})
        self.assertEqual(result["footprint_map_base_url"], "https://map.example.com")
        with self.assertRaises(cfg.ConfigValidationError):
            cfg.normalize_changes(schema, {}, {"footprint_map_base_url": "javascript:alert(1)"})

    def test_map_url_does_not_go_to_upstream_engine(self) -> None:
        self.assertNotIn("footprint_map_base_url", config_map.FIELD_MAP)


class FootprintPayloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.plugin = FootprintsPlugin(self.root)
        self.addCleanup(self._tmp.cleanup)

    def test_photo_city_id_is_optional_and_string(self) -> None:
        photos = cw.normalize_photo_items({"items": [
            {"handle": "log:a.png", "cityId": "xian", "cityName": "西安"},
            {"handle": "log:b.png", "cityName": "旧索引", "cityId": None},
        ]})
        self.assertEqual([photo["city_id"] for photo in photos], ["xian", ""])
        self.assertEqual(photos[1]["city"], "旧索引")

    def test_route_home_memory_photos_and_diary(self) -> None:
        write_json(self.plugin.engine_dir / "state.json", {
            "homeId": "xian", "hereId": "tokyo",
            "everVisited": ["lanzhou", "xian", "tokyo", "lanzhou", "lost-city"],
        })
        write_json(self.plugin.engine_dir / "travel-memory.json", {
            "everVisited": ["paris", "tokyo", "xian"],
        })
        write_json(self.plugin.memory_dir / "travel-memory.json", {
            "everVisited": ["paris", "venice"],
        })
        write_json(self.plugin.engine_dir / "photos.json", {"items": [
            {"handle": "log:a.png", "cityId": "xian", "cityName": "不是西安", "dateKey": "2026-12-20"},
            {"handle": "log:b.png", "cityName": "兰州", "dateKey": "2026-12-21"},
            {"handle": "log:c.png", "cityId": "tokyo", "cityName": "东京", "dateKey": "2026-12-22"},
            {"handle": "log:d.png", "cityName": "不知名地方", "dateKey": "2026-12-23"},
        ]})
        self.plugin.diary_dir.mkdir(parents=True)
        (self.plugin.diary_dir / "2026-12.md").write_text(
            "# 2026 年 12 月 · 旅行日记\n\n"
            "---\ndate: 2026-12-20\ncity: 西安\n---\n\n城墙下吃泡馍。\n\n"
            "---\ndate: 2026-12-25\ncity: 西安\n---\n\n又回来听了一次钟楼。\n\n"
            "---\ndate: 2026-12-22\ncity: 东京\n---\n\n下雨的涩谷。\n",
            encoding="utf-8",
        )
        payload = cw.footprints_payload(self.plugin)
        self.assertEqual(payload["home_id"], "xian")
        self.assertEqual(payload["here_id"], "tokyo")
        # 12-25 再写一次西安是重访，保留在时间线里；没有日期的 everVisited 城市补在末尾。
        self.assertEqual(payload["route"], ["xian", "lanzhou", "tokyo", "xian", "paris", "venice"])
        self.assertEqual(payload["unmapped_city_ids"], ["lost-city"])
        self.assertEqual(payload["visited_countries"], ["CN", "JP", "FR", "IT"])
        self.assertEqual(payload["stats"], {"countries": 4, "admin1": 5, "cities": 5, "visits": 6, "photos": 4})
        self.assertEqual(payload["unmapped_photo_ids"], ["d.png"])
        xian = payload["cities"][0]
        self.assertEqual((xian["admin1"], xian["visit_order"], xian["is_home"]), ("CN-SN", 0, True))
        self.assertEqual(xian["visit_count"], 2)
        self.assertEqual(xian["photo_ids"], ["a.png"])
        self.assertEqual(xian["photo_count"], 1)
        self.assertEqual((xian["diary_count"], xian["last_date"]), (2, "2026-12-25"))
        self.assertEqual(payload["cities"][1]["photo_ids"], ["b.png"])
        self.assertEqual(payload["cities"][2]["photo_ids"], ["c.png"])
        self.assertTrue(payload["cities"][2]["is_here"])
        self.assertEqual(payload["map"], {"base_url": "https://map.example.com", "offline": False})
        self.assertEqual(payload["warnings"], [])
        self.assertNotIn("cfg", payload)
        visits = payload["visits"]
        self.assertEqual([visit["id"] for visit in visits], payload["route"])
        self.assertEqual([visit["visit_order"] for visit in visits], list(range(6)))
        self.assertEqual(
            [(visit["visit_order"], visit["visit_date"], visit["photo_count"], visit["diary_count"], visit["is_revisit"])
             for visit in visits[:4]],
            [(0, "2026-12-20", 1, 1, False), (1, "2026-12-21", 1, 0, False),
             (2, "2026-12-22", 1, 1, False), (3, "2026-12-25", 0, 1, True)],
        )
        self.assertEqual([visit["photo_ids"] for visit in visits[:4]], [["a.png"], ["b.png"], ["c.png"], []])
        self.assertEqual(visits[4]["sources"], ["everVisited"])
        self.assertEqual(visits[4]["visit_date"], "")

    def test_arrival_and_home_events_keep_revisits_without_daily_photos(self) -> None:
        write_json(self.plugin.engine_dir / "state.json", {
            "homeId": "xian", "hereId": "lanzhou", "everVisited": ["lanzhou", "tokyo"],
        })
        write_jsonl(self.plugin.engine_dir / "events.jsonl", [
            {"type": "journey.depart", "key": "depart-trip1-lanzhou", "ts": "2026-12-20T06:00:00Z",
             "text": "她出发了。西安当地 十三点，西安 → 兰州，火车。"},
            {"type": "journey.arrive", "key": "arrive-trip1-lanzhou", "ts": "2026-12-20T10:00:00Z",
             "text": "到了。兰州，当地 十七点。"},
            {"type": "journey.arrive", "key": "arrive-trip1-tokyo", "ts": "2026-12-21T08:00:00Z",
             "text": "到了。东京，当地 十七点。"},
            {"type": "journey.home", "key": "home-trip1", "ts": "2026-12-23T02:00:00Z",
             "text": "这一趟到头了，是她自己待够了。东京 → 西安，坐飞机，100 公里。"},
            {"type": "journey.arrive", "key": "arrive-trip2-lanzhou", "ts": "2026-12-25T10:00:00Z",
             "text": "到了。兰州，当地 十七点。"},
        ])
        write_json(self.plugin.engine_dir / "photos.json", {"items": [
            {"handle": "log:a.png", "cityId": "lanzhou", "cityName": "兰州", "dateKey": "2026-12-20",
             "at": "2026-12-20T12:00:00Z"},
            {"handle": "log:c.png", "cityId": "lanzhou", "cityName": "兰州", "dateKey": "2026-12-25",
             "at": "2026-12-25T12:00:00Z"},
            {"handle": "log:road.png", "cityId": "road", "cityName": "路上", "dateKey": "2026-12-22",
             "at": "2026-12-22T12:00:00Z"},
        ]})
        self.plugin.diary_dir.mkdir(parents=True)
        (self.plugin.diary_dir / "2026-12.md").write_text(
            "---\ndate: 2026-12-20\ncity: 兰州\ncityId: lanzhou\n---\n\n到了兰州。\n\n"
            "---\ndate: 2026-12-23\ncity: 西安\ncityId: xian\n---\n\n又回到西安。\n\n"
            "---\ndate: 2026-12-25\ncity: 兰州\ncityId: lanzhou\n---\n\n又来兰州了。\n",
            encoding="utf-8",
        )
        payload = cw.footprints_payload(self.plugin)
        self.assertEqual(payload["route"], ["xian", "lanzhou", "tokyo", "xian", "lanzhou"])
        self.assertEqual(payload["stats"], {"countries": 2, "admin1": 3, "cities": 3, "visits": 5, "photos": 3})
        self.assertEqual(payload["unmapped_photo_ids"], ["road.png"])
        visits = payload["visits"]
        self.assertEqual([visit["id"] for visit in visits], payload["route"])
        self.assertEqual([visit["is_revisit"] for visit in visits], [False, False, False, True, True])
        self.assertEqual(
            [(visit["photo_count"], visit["diary_count"]) for visit in visits],
            [(0, 0), (1, 1), (0, 0), (0, 1), (1, 1)],
        )
        self.assertEqual([visit["photo_ids"] for visit in visits], [[], ["a.png"], [], [], ["c.png"]])
        self.assertEqual([visit["sources"] for visit in visits],
                         [["depart"], ["arrive"], ["arrive"], ["home"], ["arrive"]])
        self.assertEqual(visits[2]["visit_date"], "2026-12-21")
        self.assertEqual(visits[3]["visit_date"], "2026-12-23")
        self.assertEqual(payload["cities"][1]["visit_count"], 2)
        self.assertEqual(payload["cities"][1]["photo_ids"], ["a.png", "c.png"])
        self.assertTrue(visits[4]["is_here"])
        self.assertFalse(visits[1]["is_here"])

    def test_alias_and_invalid_map_url(self) -> None:
        write_json(self.plugin.engine_dir / "state.json", {"homeId": "luhuatang", "everVisited": []})
        self.plugin.cfg["footprint_map_base_url"] = "ftp://bad"
        payload = cw.footprints_payload(self.plugin)
        self.assertEqual(payload["route"], ["luhuatang"])
        self.assertEqual(payload["cities"][0]["name"], "芦花塘")
        self.assertEqual(payload["cities"][0]["admin1"], "CN-GS")
        self.assertEqual(payload["map"]["base_url"], "")
        self.assertTrue(payload["warnings"])

    def test_missing_is_empty_and_broken_optional_source_degrades(self) -> None:
        empty = cw.footprints_payload(self.plugin)
        self.assertEqual(empty["route"], [])
        self.assertEqual(empty["stats"], {"countries": 0, "admin1": 0, "cities": 0, "visits": 0, "photos": 0})
        (self.plugin.engine_dir / "travel-memory.json").write_text("{bad", encoding="utf-8")
        (self.plugin.engine_dir / "photos.json").write_text("{bad", encoding="utf-8")
        degraded = cw.footprints_payload(self.plugin)
        self.assertEqual(degraded["route"], [])
        self.assertEqual(len(degraded["warnings"]), 2)

    def test_broken_primary_state_is_an_error(self) -> None:
        (self.plugin.engine_dir / "state.json").write_text("{bad", encoding="utf-8")
        with self.assertRaises(ValueError):
            cw.footprints_payload(self.plugin)

    def test_offline_flag_is_reported(self) -> None:
        self.plugin.cfg["offline"] = True
        payload = cw.footprints_payload(self.plugin)
        self.assertTrue(payload["map"]["offline"])


if __name__ == "__main__":
    unittest.main()
