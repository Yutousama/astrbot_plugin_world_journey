"""加载器选档与隔离启动回归：不联网，缺 tsx 时也不影响基础运行。"""
import asyncio
import logging
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugin"))
from astrbot_plugin_world_journey import bridge

NODE = shutil.which("node")


class LoaderModeTests(unittest.TestCase):
    def make(self) -> bridge.SidecarBridge:
        self.temp = tempfile.TemporaryDirectory(prefix="journey-mode-")
        self.addCleanup(self.temp.cleanup)
        manager = bridge.SidecarBridge(Path(self.temp.name) / "data", {"node_path": NODE}, logging.getLogger(__name__))
        manager.node_target = "win32-x64"
        return manager

    def test_prefers_downloaded_tsx(self):
        manager = self.make()
        with patch.object(bridge.tsx_runtime, "installed_binary", return_value=Path("x")):
            manager._native_ok = False
            manager._ts_mode = manager._detect_ts_mode()
            self.assertEqual(manager.loader_mode, "tsx")
            self.assertEqual(manager._ts_flags(), ["--enable-source-maps", "--import", bridge.TSX_HOOK.as_uri()])
            self.assertIn("JOURNEY_TSX_BIN", manager._loader_env())

    def test_falls_back_to_native(self):
        manager = self.make()
        with patch.object(bridge.tsx_runtime, "installed_binary", return_value=None):
            manager._native_ok = True
            manager._ts_mode = manager._detect_ts_mode()
            self.assertEqual(manager.loader_mode, "native")
            self.assertEqual(manager._ts_flags(), ["--experimental-transform-types"])
            self.assertEqual(manager._loader_env(), {})

    def test_falls_back_to_amaro(self):
        manager = self.make()
        hook = Path(self.temp.name) / "amaro.mjs"
        hook.write_text("", encoding="utf-8")
        with patch.object(bridge, "AMARO_HOOK", hook), \
                patch.object(bridge.tsx_runtime, "installed_binary", return_value=None):
            manager._native_ok = False
            manager._ts_mode = manager._detect_ts_mode()
            self.assertEqual(manager.loader_mode, "amaro")
            self.assertEqual(manager._ts_flags(), ["--enable-source-maps", "--import", hook.as_uri()])

    def test_no_loader_has_actionable_error(self):
        manager = self.make()
        with patch.object(bridge, "AMARO_HOOK", Path(self.temp.name) / "missing.mjs"), \
                patch.object(bridge.tsx_runtime, "installed_binary", return_value=None):
            manager._native_ok = False
            with self.assertRaisesRegex(bridge.BridgeError, "journey_update_tsx"):
                manager._detect_ts_mode()

    def test_refresh_only_reads_local_state(self):
        manager = self.make()
        calls = []

        def fake(data_dir, target):
            calls.append((data_dir, target))
            return None

        with patch.object(bridge.tsx_runtime, "installed_binary", side_effect=fake), \
                patch.object(bridge, "AMARO_HOOK", Path(self.temp.name) / "amaro.mjs"):
            Path(self.temp.name, "amaro.mjs").write_text("", encoding="utf-8")
            manager._native_ok = True
            manager.refresh_loader()
        self.assertEqual(manager.loader_mode, "native")
        self.assertEqual(len(calls), 1, "选档只查本地文件，不应触发下载")


@unittest.skipUnless(NODE and bridge.SIDECAR.is_file(), "requires npm run build and Node")
class IsolatedRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="journey loader # ")
        self.root = Path(self.temp.name)
        self.manager = bridge.SidecarBridge(
            self.root / "data", {"node_path": NODE, "offline": True}, logging.getLogger(__name__)
        )
        await self.manager.start()
        self.mode = self.manager.loader_mode

    async def asyncTearDown(self):
        await self.manager.stop()
        self.temp.cleanup()

    def stage(self, duplicate: bool, body: str = "export class JourneyWorld { value = 1; }") -> Path:
        folder = Path(tempfile.mkdtemp(dir=self.root))
        src = folder / "src"
        src.mkdir(parents=True)
        (folder / "package.json").write_text('{"type":"module"}', encoding="utf-8")
        (src / "values.ts").write_text("export const km = 1, bearing = 2;", encoding="utf-8")
        (src / "config.ts").write_text("export const JOURNEY_DEFAULTS = () => ({});", encoding="utf-8")
        imports = ("import { km } from './values.ts';\nimport { km, bearing } from './values.ts';\n"
                   if duplicate else "import { km, bearing } from './values.ts';\n")
        (src / "world.ts").write_text(f"{imports}{body}", encoding="utf-8")
        return folder

    async def test_bundled_raw_loads_in_current_mode(self):
        self.assertIn(self.mode, {"tsx", "native", "amaro"})
        self.assertTrue(await self.manager.tools())

    async def test_duplicate_imports_need_tsx(self):
        folder = self.stage(duplicate=True)
        if self.mode == "tsx":
            await self.manager.preflight_upstream(NODE, folder)
        else:
            with self.assertRaisesRegex(bridge.BridgeError, "already been declared"):
                await self.manager.preflight_upstream(NODE, folder)

    async def test_preflight_failure_keeps_running_engine(self):
        folder = self.stage(duplicate=False, body="export class {")
        process = self.manager.process
        with self.assertRaisesRegex(bridge.BridgeError, "fatal"):
            await self.manager.preflight_upstream(NODE, folder)
        self.assertIs(self.manager.process, process)
        self.assertTrue((await self.manager.health())["ok"])

    async def test_broken_raw_reports_early_exit(self):
        folder = self.stage(duplicate=False, body="export class {")
        await self.manager.stop()
        with patch.object(bridge, "RAW_DIR", folder):
            with self.assertRaisesRegex(bridge.BridgeError, "启动即退出"):
                await asyncio.wait_for(self.manager.start(), timeout=12)

    def test_missing_hook_has_actionable_error(self):
        with patch.object(bridge, "TSX_HOOK", self.root / "missing.mjs"):
            self.manager._ts_mode = "tsx"
            with self.assertRaisesRegex(bridge.BridgeError, "缺少随包加载入口"):
                self.manager._ts_flags()


if __name__ == "__main__":
    unittest.main()