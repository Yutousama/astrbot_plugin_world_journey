"""参考图上限按方言分档的单测。

运行：
    python -m unittest discover -s test/python -p "test_*.py"

守两件事：
1. `_reference_cap()` 认模型的判据（wan / qwen-image 走严的那档）；
2. 这条判据和 TS 壳 `adapter/selfie.ts` 的 `WAN_MODEL_PATTERN` **逐字一致** ——
   两边分家会出现「TS 按 wan 方言发、Python 按 openai 那档压图」这种各自自洽、合起来必挂的状态。
"""
from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin" / "astrbot_plugin_world_journey"))

from config_map import (  # noqa: E402
    MAX_REFERENCE_BYTES,
    MAX_REFERENCE_SIDE,
    REFERENCE_JPEG_QUALITY,
    WAN_MODEL_PATTERN,
    WAN_REFERENCE_BYTES,
    WAN_REFERENCE_SIDE,
    _reference_cap,
    _shrink_ladder,
    _shrink_reference,
    build_engine_config,
)

WAN_TIER = (WAN_REFERENCE_BYTES, WAN_REFERENCE_SIDE, REFERENCE_JPEG_QUALITY)
DEFAULT_TIER = (MAX_REFERENCE_BYTES, MAX_REFERENCE_SIDE, REFERENCE_JPEG_QUALITY)

WAN_NAMES = [
    "wan2.7-image",
    "wan2.7-image-pro",
    "wanx2.1-imageedit",
    "wan-2.7-image",
    "qwen-image-3.0-pro",
    "qwen_image_edit",
]
OTHER_NAMES = [
    "gpt-image-2.6-flare",
    "gpt-image-2",
    "grok-imagine-image",
    "dall-e-3",
    "wan3.0-video",      # 视频模型：名字里有 wan 但不是生图方言
    "qwen3.8-flash",
    "sora_image",
]


class TestReferenceCap(unittest.TestCase):
    def test_wan_family_takes_the_strict_tier(self) -> None:
        for name in WAN_NAMES:
            self.assertEqual(_reference_cap([name]), (WAN_REFERENCE_BYTES, WAN_REFERENCE_SIDE, 72), name)

    def test_other_families_keep_the_default_tier(self) -> None:
        for name in OTHER_NAMES:
            self.assertEqual(_reference_cap([name]), DEFAULT_TIER, name)

    def test_degradation_chain_takes_the_strictest_member(self) -> None:
        # 降级链里只要有一个 wan 方言，就整条链取严的那档：那档的失败是确定性的。
        self.assertEqual(
            _reference_cap(["gpt-image-2.6-flare", "qwen-image-3.0-pro", "grok-imagine-image"])[0],
            WAN_REFERENCE_BYTES,
        )
        self.assertEqual(_reference_cap([]), DEFAULT_TIER)

    def test_strict_tier_is_small_enough_for_the_relay(self) -> None:
        # 实测：98 KB（1024px 档的产物）会被网关转存成路径带 %2F 的链接 → 上游认不出文件类型。
        self.assertLess(WAN_REFERENCE_BYTES, 64_000)
        self.assertLess(WAN_REFERENCE_SIDE, MAX_REFERENCE_SIDE)


class TestPatternParityWithTs(unittest.TestCase):
    """TS 壳里的 WAN_MODEL_PATTERN 必须和这里逐字一致。"""

    def test_ts_literal_matches_python(self) -> None:
        ts = (ROOT / "adapter" / "selfie.ts").read_text(encoding="utf-8")
        m = re.search(r"^export const WAN_MODEL_PATTERN = '([^']+)';", ts, re.MULTILINE)
        self.assertIsNotNone(m, "读不到 adapter/selfie.ts 的 WAN_MODEL_PATTERN（写法变了？同步改这条测试）")
        # TS 用普通字符串，反斜杠要写两遍；还原后应与 Python 的字面量完全相同。
        ts_pattern = m.group(1).replace("\\\\", "\\")
        self.assertEqual(ts_pattern, WAN_MODEL_PATTERN)

    def test_both_sides_classify_the_same_names(self) -> None:
        ts = (ROOT / "adapter" / "selfie.ts").read_text(encoding="utf-8")
        m = re.search(r"^export const WAN_MODEL_PATTERN = '([^']+)';", ts, re.MULTILINE)
        assert m is not None
        ts_re = re.compile(m.group(1).replace("\\\\", "\\"), re.IGNORECASE)
        for name in WAN_NAMES:
            self.assertTrue(bool(ts_re.search(name)), f"TS 认不出 {name}")
            self.assertTrue(bool(re.match(WAN_MODEL_PATTERN, name, re.IGNORECASE)), f"Python 认不出 {name}")
        for name in OTHER_NAMES:
            self.assertFalse(bool(ts_re.search(name)), f"TS 误认 {name}")
            self.assertFalse(bool(re.match(WAN_MODEL_PATTERN, name, re.IGNORECASE)), f"Python 误认 {name}")


class TestEngineConfigWiring(unittest.TestCase):
    """面板值 → 引擎配置：模型名要能在压图之前就看到。"""

    def _write_ref(self, tmp: Path) -> Path:
        """造一张**真的偏大**的参考图。

        纯色图压完只有几 KB，连最松的上限都碰不到，用它测「该不该压」会永远得到「不用压」。
        随机噪声 PNG 不可压缩，尺寸才反映真实上传场景。
        """
        import os

        from PIL import Image

        side = 1400
        noise = os.urandom(side * side * 3)
        ref = tmp / "big.png"
        Image.frombytes("RGB", (side, side), noise).save(ref, "PNG")
        assert ref.stat().st_size > MAX_REFERENCE_BYTES, "测试图不够大，换掉它"
        return ref

    def test_qwen_model_selects_strict_cap(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            ref = self._write_ref(tmp)
            payload = build_engine_config({
                "image_model": "gpt-image-2.6-flare,qwen-image-3.0-pro",
                "selfie_reference": str(ref),
            }, tmp)
            used = payload["engine"]["selfieReference"][0]
            self.assertNotEqual(used, str(ref), "降级链里有 qwen-image，应该压到严的那档")
            # 具体退到哪一档取决于图有多难压（噪声图会退到 384x45），所以只断言「不超过这一档的起点」
            self.assertRegex(Path(used).name, r"-(384|512)x\d+\.jpg$")
            self.assertLess(Path(used).stat().st_size, WAN_REFERENCE_BYTES)

    def test_plain_openai_model_keeps_default_cap(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            ref = self._write_ref(tmp)
            payload = build_engine_config({
                "image_model": "gpt-image-2.6-flare",
                "selfie_reference": str(ref),
            }, tmp)
            used = payload["engine"]["selfieReference"][0]
            self.assertIn(f"-{MAX_REFERENCE_SIDE}x", Path(used).name)
            self.assertLess(Path(used).stat().st_size, MAX_REFERENCE_BYTES)

    def test_noisy_reference_ladders_down_until_it_fits(self) -> None:
        """细节极多的图在默认一档会超限 —— 必须继续往下退，而不是「压过了」实际还没过。"""
        import tempfile

        steps = _shrink_ladder(WAN_REFERENCE_SIDE, 72)
        self.assertGreater(len(steps), 1)
        self.assertEqual(steps[0], (WAN_REFERENCE_SIDE, 72))
        self.assertTrue(all(side <= WAN_REFERENCE_SIDE for side, _ in steps))
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            ref = self._write_ref(tmp)
            out = _shrink_reference(ref, tmp, None, True, (WAN_REFERENCE_BYTES, WAN_REFERENCE_SIDE, 72))
            self.assertLess(Path(out).stat().st_size, WAN_REFERENCE_BYTES)

    def test_shrink_off_sends_the_original(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            ref = self._write_ref(tmp)
            payload = build_engine_config({
                "image_model": "qwen-image-3.0-pro",
                "selfie_reference": str(ref),
                "selfie_reference_shrink": False,
            }, tmp)
            self.assertEqual(payload["engine"]["selfieReference"][0], str(ref))


if __name__ == "__main__":
    unittest.main()
