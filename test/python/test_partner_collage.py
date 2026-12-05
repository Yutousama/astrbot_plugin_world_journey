"""验证 AstrBot 多图配置映射及本地拼图 CLI 的二进制协议。"""
from __future__ import annotations

import base64
import io
import json
import os
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

PLUGIN = Path(__file__).resolve().parents[2] / "plugin" / "astrbot_plugin_world_journey"
sys.path.insert(0, str(PLUGIN))

from config_map import build_engine_config  # noqa: E402


def encode(image: Image.Image, format: str = "PNG", **kwargs) -> str:
    with io.BytesIO() as buf:
        image.save(buf, format, **kwargs)
        return base64.b64encode(buf.getvalue()).decode("ascii")


def invoke(payload: dict) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(PLUGIN / "collage.py")],
        input=json.dumps(payload).encode("utf-8"), capture_output=True, timeout=10,
    )


class TestPartnerConfig(unittest.TestCase):
    def test_split_styles_replace_legacy_global_style(self) -> None:
        engine = build_engine_config({"image_style": "旧整图动漫"})["engine"]
        self.assertEqual(engine["imageStyle"], "none")
        self.assertEqual(engine["imageBackgroundStyle"], "真实摄影")
        self.assertEqual(engine["imageCharacterStyle"], "动漫画风")
        engine = build_engine_config({"image_background_style": "水彩", "image_character_style": "none"})["engine"]
        self.assertEqual(engine["imageBackgroundStyle"], "水彩")
        self.assertEqual(engine["imageCharacterStyle"], "none")

    def test_schema_and_engine_default(self) -> None:
        schema = json.loads((PLUGIN / "_conf_schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["partner_reference"]["type"], "file")
        self.assertEqual(schema["partner_reference"]["default"], [])
        self.assertIs(schema["partner_reference_collage"]["default"], True)
        self.assertIs(build_engine_config({})["engine"]["partnerReferenceCollage"], True)

    def test_retired_templates_are_hidden_preserved_and_not_forwarded(self) -> None:
        schema = json.loads((PLUGIN / "_conf_schema.json").read_text(encoding="utf-8"))
        config = {
            "image_prompt_template": "旧单人自定义",
            "image_prompt_scene_template": "旧空镜自定义",
            "image_prompt_for_scene": False,
            "selfie_prompt": "旧自拍自定义",
        }
        original = config.copy()
        for key in config:
            self.assertIs(schema[key]["invisible"], True)
        engine = build_engine_config(config)["engine"]
        self.assertEqual(config, original)
        for key in ("imagePromptTemplate", "imagePromptSceneTemplate", "imagePromptForScene", "selfiePrompt"):
            self.assertNotIn(key, engine)

    def test_upload_paths_resolve_in_order_and_collage_can_be_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            paths = ["files/partner_reference/b.png", "files/partner_reference/a.jpg"]
            config = {
                "partner_reference": paths,
                "partner_reference_collage": False,
                "selfie_reference": "files/selfie_reference/self.jpg",
            }
            engine = build_engine_config(config, base)["engine"]
            self.assertEqual(engine["partnerReference"], [str((base / path).resolve()) for path in paths])
            self.assertIs(engine["partnerReferenceCollage"], False)
            self.assertEqual(engine["selfieReference"], [str((base / config["selfie_reference"]).resolve())])
            self.assertEqual(config["partner_reference"], paths)

    def test_partner_shrink_obeys_dialect_and_does_not_share_self_cache(self) -> None:
        side = 380
        noise = random.Random(17).randbytes(side * side * 3)
        stamp = 1700000000
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            config = {"image_model": "qwen-image-edit"}
            for key, color in (("selfie_reference", (240, 10, 10)), ("partner_reference", (10, 10, 240))):
                upload = base / "files" / key / "same-name.bmp"
                upload.parent.mkdir(parents=True)
                with Image.frombytes("RGB", (side, side), noise) as image:
                    image.paste(color, (0, 0, 120, 120))
                    image.save(upload)
                os.utime(upload, (stamp, stamp))
                config[key] = [str(upload.relative_to(base))]
            engine = build_engine_config(config, base)["engine"]
            own, partner = (Path(engine[key][0]) for key in ("selfieReference", "partnerReference"))
            self.assertEqual(own.name, partner.name)
            self.assertNotEqual(own.parent, partner.parent)
            self.assertFalse(partner.is_relative_to(base / "files" / "partner_reference"))
            self.assertLessEqual(partner.stat().st_size, 32_000)
            with Image.open(own) as own_image, Image.open(partner) as partner_image:
                r, _, b = own_image.getpixel((30, 30))
                self.assertGreater(r - b, 180)
                r, _, b = partner_image.getpixel((30, 30))
                self.assertGreater(b - r, 180)
            config["selfie_reference_shrink"] = False
            engine = build_engine_config(config, base)["engine"]
            self.assertEqual(engine["partnerReference"], [str(base / config["partner_reference"][0])])

    def test_extra_config_still_overrides_panel(self) -> None:
        engine = build_engine_config({
            "partner_reference": ["files/partner_reference/upload.jpg"],
            "extra_config": {"partnerReference": "https://example.com/companion.webp", "partnerReferenceCollage": False},
        })["engine"]
        self.assertEqual(engine["partnerReference"], ["https://example.com/companion.webp"])
        self.assertIs(engine["partnerReferenceCollage"], False)


class TestCollageCli(unittest.TestCase):
    def test_binary_jpeg_has_self_on_top_and_partner_on_bottom(self) -> None:
        with Image.new("RGB", (72, 72), (255, 0, 0)) as own, Image.new("RGB", (72, 72), (0, 0, 255)) as partner:
            result = invoke({"images": [encode(own), encode(partner)], "maxSide": 96, "maxBytes": 10000})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        self.assertLessEqual(len(result.stdout), 10000)
        with Image.open(io.BytesIO(result.stdout)) as jpeg:
            self.assertEqual(jpeg.format, "JPEG")
            self.assertEqual(jpeg.size, (48, 96))
            red, _, blue = jpeg.getpixel((24, 24))
            self.assertGreater(red - blue, 220)
            red, _, blue = jpeg.getpixel((24, 72))
            self.assertGreater(blue - red, 220)

    def test_reduces_dimensions_for_a_tight_byte_budget(self) -> None:
        with Image.frombytes("RGB", (512, 512), random.Random(1).randbytes(512 * 512 * 3)) as noisy:
            ref = encode(noisy)
        result = invoke({"images": [ref, ref], "maxSide": 512, "maxBytes": 1200})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLessEqual(len(result.stdout), 1200)
        with Image.open(io.BytesIO(result.stdout)) as jpeg:
            self.assertLess(max(jpeg.size), 512)
            self.assertGreaterEqual(jpeg.height, 2)

    def test_transparency_and_exif_orientation(self) -> None:
        with Image.new("RGB", (100, 50), (210, 0, 0)) as own, Image.new("RGBA", (50, 100)) as partner:
            exif = own.getexif()
            exif[274] = 6  # EXIF 顺时针旋转 90 度
            result = invoke({
                "images": [encode(own, "JPEG", exif=exif), encode(partner)],
                "maxSide": 200, "maxBytes": 10000,
            })
        self.assertEqual(result.returncode, 0, result.stderr)
        with Image.open(io.BytesIO(result.stdout)) as jpeg:
            self.assertEqual(jpeg.size, (50, 200))
            self.assertEqual(jpeg.getpixel((25, 150)), (255, 255, 255))
            self.assertFalse(jpeg.getexif())

    def test_invalid_input_and_impossible_budget_produce_no_stdout(self) -> None:
        with Image.new("RGB", (8, 8)) as image:
            ref = encode(image)
        payload = {"images": [ref, ref], "maxSide": 16, "maxBytes": 10000}
        for overrides in ({"images": [ref]}, {"images": [ref, "not-base64"]}, {"maxSide": True}, {"maxBytes": 1}):
            with self.subTest(fields=list(overrides)):
                result = invoke({**payload, **overrides})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")
                self.assertIn(b"Invalid collage input", result.stderr)


if __name__ == "__main__":
    unittest.main()
