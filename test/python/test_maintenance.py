"""三天保留策略：仅回收插件自己的产物，不碰仍被配置引用的文件。"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugin" / "astrbot_plugin_world_journey"))

from maintenance import (  # noqa: E402
    RETENTION_SECONDS, append_sidecar_stderr, maintain_plugin_storage, seconds_until_maintenance,
)

NOW = 1_800_000_000
OLD = NOW - RETENTION_SECONDS - 10
FRESH = NOW - 300


class TestStorageMaintenance(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def put(self, relative: str, text: str = "data", timestamp: float = OLD) -> Path:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        os.utime(path, (timestamp, timestamp))
        return path

    def config(self, **engine: object) -> None:
        self.put("engine-config.json", json.dumps({"engine": engine}))

    def test_only_deletes_old_unreferenced_cache_and_owned_temps(self) -> None:
        active = self.put("files/selfie_reference/_cache/active-42-50-512x72.jpg")
        old = self.put("files/selfie_reference/_cache/old-42-50-512x72.jpg")
        legacy = self.put("reference-cache/partner_reference/old-42-50-512x72.jpg")
        fresh = self.put("reference-cache/partner_reference/new-42-50-512x72.jpg", timestamp=FRESH)
        boundary = self.put("reference-cache/partner_reference/edge-42-50-512x72.jpg",
                            timestamp=NOW - RETENTION_SECONDS)
        temp = self.put("engine-config.json.tmp")
        unrelated = [self.put(name) for name in (
            "files/selfie_reference/_cache/notes.jpg", "files/selfie_reference/original.jpg",
            "engine/media/old.jpg", "engine/events.jsonl", "engine/photos.json",
            "elsewhere/old-42-50-512x72.jpg", "elsewhere/sidecar.log", "unknown.tmp",
        )]
        self.config(selfieReference=[str(active)])
        maintain_plugin_storage(self.root, now=NOW)
        for path in (old, legacy, temp):
            self.assertFalse(path.exists(), path)
        for path in (active, fresh, boundary, *unrelated):
            self.assertTrue(path.exists(), path)

    def test_does_not_clean_a_cache_path_used_as_an_archive(self) -> None:
        diary = self.put("files/selfie_reference/_cache/diary-42-50-512x72.jpg")
        photo = self.put("reference-cache/partner_reference/photo-42-50-512x72.jpg")
        self.config(memoryDir=str(diary.parent), photoDir=str(photo.parent))
        maintain_plugin_storage(self.root, now=NOW)
        self.assertTrue(diary.exists())
        self.assertTrue(photo.exists())

    def test_bad_config_preserves_refs_but_not_old_logs(self) -> None:
        cached = self.put("reference-cache/partner_reference/old-42-50-512x72.jpg")
        self.put("engine-config.json", "{")
        old_log = self.put("logs/sidecar.log.1")
        maintain_plugin_storage(self.root, now=NOW)
        self.assertTrue(cached.exists())
        self.assertFalse(old_log.exists())

    def test_stderr_prunes_old_lines_even_when_log_is_active(self) -> None:
        old, fresh = (datetime.fromtimestamp(t, timezone.utc).isoformat() for t in (OLD, FRESH))
        path = self.put("logs/sidecar.log", f"{old} [STDERR] 过期\n{fresh} [STDERR] 近期\n旧版无时间戳\n", FRESH)
        maintain_plugin_storage(self.root, now=NOW)
        result = path.read_text(encoding="utf-8")
        self.assertNotIn("过期", result)
        self.assertIn(f"{fresh} [STDERR] 近期", result)
        self.assertIn("[STDERR] 旧版无时间戳", result)
        with patch("maintenance.time.time", return_value=NOW):
            append_sidecar_stderr(self.root, "下一行")
        self.assertIn("[STDERR] 下一行", path.read_text(encoding="utf-8"))
        maintain_plugin_storage(self.root, now=NOW + RETENTION_SECONDS + 20)
        self.assertFalse(path.exists())

    def test_does_not_follow_cache_directory_links(self) -> None:
        target = self.put("elsewhere/old-42-50-512x72.jpg")
        (self.root / "reference-cache").mkdir()
        try:
            (self.root / "reference-cache/partner_reference").symlink_to(target.parent, target_is_directory=True)
        except OSError as exc:
            self.skipTest(f"symlink unavailable: {exc}")
        self.config()
        maintain_plugin_storage(self.root, now=NOW)
        self.assertTrue(target.exists())

    def test_next_run_is_local_four(self) -> None:
        before = datetime(2026, 12, 4, 3, 59, 30).timestamp()
        at = datetime(2026, 12, 4, 4).timestamp()
        self.assertEqual(seconds_until_maintenance(before), 30)
        self.assertEqual(at + seconds_until_maintenance(at), datetime(2026, 12, 5, 4).timestamp())


if __name__ == "__main__":
    unittest.main()
