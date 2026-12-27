"""日记与旅拍数据接口的纯逻辑测试。"""
from __future__ import annotations

import base64
import copy
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin"))

from astrbot_plugin_world_journey import content_web as cw  # noqa: E402


class FakePlugin:
    def __init__(self, root: Path, diary_dirs: list[Path] | None = None) -> None:
        self.data_dir = root
        self.engine_dir = root / "engine"
        self.engine_dir.mkdir(parents=True, exist_ok=True)
        self.diary_dirs = diary_dirs if diary_dirs is not None else [root / "diary"]

    def _diary_dirs(self):
        return self.diary_dirs


class DiaryTests(unittest.TestCase):
    def test_diary_payload_uses_existing_reader_and_newest_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            diary_dir = root / "diary"
            diary_dir.mkdir(parents=True)
            (diary_dir / "2026-12.md").write_text(
                "# 2026 年 12 月 · 旅行日记\n\n"
                "---\ndate: 2026-12-26\ncity: 兰州\n---\n\n"
                "在黄河边坐了很久。\n\n"
                "---\ndate: 2026-12-27\ncity: 西安\n---\n\n"
                "今天看见了城墙上的落日。\n",
                encoding="utf-8",
            )
            payload = cw.diary_payload(FakePlugin(root, [diary_dir]))
            self.assertEqual(payload["total"], 2)
            self.assertEqual([entry["date"] for entry in payload["entries"]], ["2026-12-27", "2026-12-26"])
            newest = payload["entries"][0]
            self.assertEqual(newest["city"], "西安")
            self.assertIn("城墙上的落日", newest["body"])
            self.assertNotIn("date:", newest["body"])
            self.assertNotIn("city:", payload["entries"][1]["body"])

    def test_missing_diary_directory_is_empty_not_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            payload = cw.diary_payload(FakePlugin(Path(tmp), [Path(tmp) / "nope"]))
        self.assertEqual(payload, {"entries": [], "total": 0})


class PhotoDataTests(unittest.TestCase):
    def _write_book(self, root: Path, items: list[dict]) -> None:
        engine = root / "engine"
        engine.mkdir(parents=True, exist_ok=True)
        (engine / "photos.json").write_text(
            json.dumps({"items": items}, ensure_ascii=False),
            encoding="utf-8",
        )

    def test_photo_handle_and_items_are_sanitized(self) -> None:
        raw = {
            "items": [
                {
                    "handle": "log:abc123.png",
                    "cityName": "西安",
                    "dateKey": "2026-12-27",
                    "title": "城墙落日",
                    "spot": "永宁门",
                    "at": "2026-12-27T10:20:30.000Z",
                    "prompt": "黄昏时分的城墙",
                },
                {"file": "def456.webp", "handle": "", "city": "兰州", "dateKey": "2026-12-26", "title": "黄河"},
                {"handle": "log:../../etc/passwd", "file": "", "title": "bad"},
                {"handle": "log:.hidden.png", "title": "bad"},
                {"handle": "log:../secret.png", "title": "bad"},
                {"handle": "log:good.jpg", "cityName": None, "dateKey": None, "title": ""},
                "not a record",
            ]
        }
        photos = cw.normalize_photo_items(raw)
        self.assertEqual([photo["id"] for photo in photos], ["abc123.png", "def456.webp", "good.jpg"])
        first = photos[0]
        self.assertEqual(first["title"], "城墙落日")
        self.assertEqual(first["city"], "西安")
        self.assertEqual(first["date"], "2026-12-27")
        self.assertEqual(first["spot"], "永宁门")
        self.assertEqual(first["prompt"], "黄昏时分的城墙")
        self.assertEqual(photos[1]["city"], "兰州")
        self.assertEqual(photos[2]["title"], "未命名")
        self.assertEqual(photos[2]["city"], "")
        self.assertEqual(photos[2]["prompt"], "")

    def test_photo_book_missing_is_empty_and_broken_json_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = FakePlugin(root)
            self.assertEqual(cw.photos_payload(plugin), {"photos": [], "total": 0})
            (plugin.engine_dir / "photos.json").write_text("{broken", encoding="utf-8")
            with self.assertRaises(ValueError):
                cw.photos_payload(plugin)

    def test_photo_book_reads_items_and_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_book(
                root,
                [
                    {"handle": "log:two.png", "dateKey": "2026-12-27", "title": "二"},
                    {"handle": "log:one.png", "dateKey": "2026-12-26", "title": "一"},
                ],
            )
            payload = cw.photos_payload(FakePlugin(root))
            self.assertEqual(payload["total"], 2)
            self.assertEqual([p["id"] for p in payload["photos"]], ["two.png", "one.png"])


class PhotoImageTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.plugin = FakePlugin(self.root)
        media = self.plugin.engine_dir / "media"
        media.mkdir(parents=True, exist_ok=True)
        try:
            from PIL import Image
        except ImportError:  # pragma: no cover
            self.skipTest("Pillow 不可用")
        Image.new("RGB", (1200, 800), (24, 96, 160)).save(media / "one.png")
        Image.new("RGBA", (300, 450), (200, 80, 40, 128)).save(media / "alpha.png")
        (self.plugin.engine_dir / "photos.json").write_text(
            json.dumps(
                {
                    "items": [
                        {"handle": "log:one.png", "dateKey": "2026-12-27", "title": "一"},
                        {"handle": "log:alpha.png", "dateKey": "2026-12-26", "title": "透明图"},
                    ]
                }
            ),
            encoding="utf-8",
        )
        self.addCleanup(self._tmp.cleanup)

    def _decode(self, result: dict) -> tuple[bytes, int, int]:
        prefix = "data:image/jpeg;base64,"
        self.assertTrue(result["data_url"].startswith(prefix))
        header = result["data_url"][len(prefix):]
        from PIL import Image

        raw = base64.b64decode(header)
        with Image.open(io.BytesIO(raw)) as image:
            return raw, image.width, image.height

    def test_thumbnail_and_full_size(self) -> None:
        thumb = cw.photo_image_payload(self.plugin, "one.png", "thumb")
        raw, width, height = self._decode(thumb)
        self.assertGreater(len(raw), 100)
        self.assertLessEqual(max(width, height), 720)
        self.assertAlmostEqual(width / height, 1.5, places=2)
        self.assertEqual(thumb["width"], width)
        self.assertEqual((thumb["width"], thumb["height"]), (width, height))
        # 未知 variant 按缩略图处理
        self.assertEqual(
            cw.photo_image_payload(self.plugin, "one.png", "weird")["variant"], "thumb"
        )
        full = cw.photo_image_payload(self.plugin, "one.png", "full")
        _, full_width, full_height = self._decode(full)
        self.assertEqual(full["variant"], "full")
        self.assertEqual((full_width, full_height), (1200, 800))

    def test_transparent_image_renders_as_jpeg(self) -> None:
        result = cw.photo_image_payload(self.plugin, "alpha.png", "thumb")
        _, width, height = self._decode(result)
        self.assertEqual((width, height), (300, 450))

    def test_unknown_unregistered_or_missing_photo_is_not_found(self) -> None:
        (self.plugin.engine_dir / "media" / "unregistered.png").write_bytes(b"x")
        for key in ("unknown.png", "unregistered.png", "../one.png", "", "log:one.png"):
            with self.subTest(key=key):
                with self.assertRaises(cw.ContentNotFound):
                    cw.photo_image_payload(self.plugin, key, "thumb")
        (self.plugin.engine_dir / "media" / "one.png").unlink()
        with self.assertRaises(cw.ContentNotFound):
            cw.photo_image_payload(self.plugin, "one.png", "thumb")


class BrandingTests(unittest.TestCase):
    def test_branding_uses_plugin_logo_and_returns_small_png_data_url(self) -> None:
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            class Plugin:
                plugin_dir = root

            self.assertEqual(cw.branding_payload(Plugin()), {"logo_data_url": ""})
            Image.new("RGB", (512, 512), (30, 110, 180)).save(root / "logo.png")
            payload = cw.branding_payload(Plugin())
            prefix = "data:image/png;base64,"
            self.assertTrue(payload["logo_data_url"].startswith(prefix))
            raw = base64.b64decode(payload["logo_data_url"][len(prefix):])
            with Image.open(io.BytesIO(raw)) as image:
                self.assertEqual(image.format, "PNG")
                self.assertEqual(image.size, (192, 192))


class ContentRegistrationTests(unittest.TestCase):
    def test_register_without_web_support_is_a_noop(self) -> None:
        class OldContext:
            pass

        class OldPlugin:
            context = OldContext()

        self.assertFalse(cw.register_content_routes(OldPlugin()))

    def test_register_registers_diary_and_photo_routes(self) -> None:
        class Context:
            def __init__(self) -> None:
                self.calls = []

            def register_web_api(self, route, handler, methods, desc) -> None:
                self.calls.append((route, handler, methods, desc))

        class Plugin:
            def __init__(self) -> None:
                self.context = Context()

        plugin = Plugin()
        self.assertTrue(cw.register_content_routes(plugin))
        self.assertEqual(
            [item[0] for item in plugin.context.calls],
            [
                "/astrbot_plugin_world_journey/branding",
                "/astrbot_plugin_world_journey/diary",
                "/astrbot_plugin_world_journey/photos",
                "/astrbot_plugin_world_journey/photos/<photo_key>",
                "/astrbot_plugin_world_journey/footprints",
            ],
        )
        self.assertEqual(
            [item[2] for item in plugin.context.calls],
            [["GET"], ["GET"], ["GET"], ["GET"], ["GET"]],
        )
        self.assertTrue(all(callable(item[1]) for item in plugin.context.calls))


if __name__ == "__main__":
    unittest.main()
