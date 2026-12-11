"""重置清理范围：外置目录必须有插件标记，且只删严格命名的文件。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugin"))
from astrbot_plugin_world_journey import reset  # noqa: E402


class ResetScopeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="journey-reset-")
        self.root = Path(self.temp.name)
        self.engine = self.root / "engine"
        self.engine.mkdir()
        self.sync = self.root / "sync"
        self.sync.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def test_external_dir_without_marker_is_preserved(self):
        diary = self.sync / "2026-11.md"
        diary.write_text("别人的日记", encoding="utf-8")
        notes = reset.clear_memory_dir(self.sync, self.engine)
        self.assertTrue(diary.exists())
        self.assertTrue(notes and "标记" in notes[0])

    def test_marker_then_only_matching_files_are_removed(self):
        self.assertTrue(reset.mark_managed(self.sync))
        diary = self.sync / "2026-11.md"
        memory = self.sync / "travel-memory.json"
        other = self.sync / "notes.md"
        nested_other = self.sync / "attachments" / "2026-11.md"
        nested_other.parent.mkdir()
        for path in (diary, memory, other, nested_other):
            path.write_text("x", encoding="utf-8")
        reset.clear_memory_dir(self.sync, self.engine)
        self.assertFalse(diary.exists())
        self.assertFalse(memory.exists())
        self.assertTrue(other.exists(), "非日记命名不应被删")
        self.assertTrue(nested_other.exists(), "不应递归到非 _bak 子目录")
        self.assertTrue(reset.marker_path(self.sync).exists(), "标记文件本身要保留")

    def test_bak_subtree_is_cleaned(self):
        reset.mark_managed(self.sync)
        legacy = self.sync / "_bak" / "legacy" / "2026-10.md"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("x", encoding="utf-8")
        keep = self.sync / "_bak" / "legacy" / "readme.txt"
        keep.write_text("x", encoding="utf-8")
        reset.clear_memory_dir(self.sync, self.engine)
        self.assertFalse(legacy.exists())
        self.assertTrue(keep.exists())

    def test_engine_dir_is_always_cleared(self):
        diary = self.engine / "2026-11.md"
        diary.write_text("x", encoding="utf-8")
        self.assertEqual(reset.clear_memory_dir(self.engine, self.engine), [])

    def test_mark_managed_is_idempotent(self):
        self.assertTrue(reset.mark_managed(self.sync))
        self.assertFalse(reset.mark_managed(self.sync))
        self.assertTrue(reset.is_managed(self.sync))

    def test_mark_managed_requires_existing_dir(self):
        self.assertFalse(reset.mark_managed(self.root / "missing"))


if __name__ == "__main__":
    unittest.main()