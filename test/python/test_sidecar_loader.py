"""Isolated smoke test for the built runtime, including rejected staged updates."""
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


@unittest.skipUnless(NODE and bridge.TSX_HOOK.is_file(), "requires npm run build and Node")
class BundledLoaderTests(unittest.IsolatedAsyncioTestCase):
    async def test_duplicate_imports_and_bad_staging(self):
        with tempfile.TemporaryDirectory(prefix="journey loader # ") as temp:
            root = Path(temp)
            plugin = root / "plugin"
            engine = plugin / "engine"
            shutil.copytree(bridge.SIDECAR.parent, engine)
            sidecar = engine / "sidecar.mjs"
            hook = engine / "register-tsx.mjs"
            stage = root / "stage"
            src = stage / "src"
            src.mkdir(parents=True)
            (stage / "package.json").write_text('{"type":"module"}', encoding="utf-8")
            (src / "values.ts").write_text("export const km = 1, bearing = 2;", encoding="utf-8")
            (src / "config.ts").write_text("export const JOURNEY_DEFAULTS = () => ({});", encoding="utf-8")
            world = src / "world.ts"
            world.write_text("import { km } from './values.ts';\nimport { km, bearing } from './values.ts';\nexport class JourneyWorld { value = km + bearing; }", encoding="utf-8")
            manager = bridge.SidecarBridge(root / "data", {"node_path": NODE, "offline": True}, logging.getLogger(__name__))
            with patch.multiple(bridge, PLUGIN_DIR=plugin, SIDECAR=sidecar, TSX_HOOK=hook):
                await manager.preflight_upstream(NODE, stage)
                await manager.preflight_upstream(NODE, bridge.RAW_DIR)
                version_proc = await asyncio.create_subprocess_exec(NODE, "--version", stdout=asyncio.subprocess.PIPE)
                version_out, _ = await version_proc.communicate()
                major = int(version_out.strip().lstrip(b"v").split(b".")[0])
                native_flags = ["--experimental-transform-types"] if major < 26 else []
                proc = await asyncio.create_subprocess_exec(NODE, *native_flags, str(sidecar), "preflight", cwd=plugin,
                    env={**{k: v for k, v in os.environ.items() if k.upper() != "NODE_OPTIONS"}, "JOURNEY_RAW_DIR": str(stage)}, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                _, err = await asyncio.wait_for(proc.communicate(), timeout=10)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(b"already been declared", err)
                try:
                    await manager.start()
                    old_process = manager.process
                    self.assertTrue(await manager.tools())
                    world.write_text("export class {", encoding="utf-8")
                    with self.assertRaisesRegex(bridge.BridgeError, "fatal"):
                        await manager.preflight_upstream(NODE, stage)
                    self.assertIs(manager.process, old_process)
                    self.assertTrue((await manager.health())["ok"])
                finally:
                    await manager.stop()
                with patch.object(bridge, "RAW_DIR", stage):
                    with self.assertRaisesRegex(bridge.BridgeError, "启动即退出"):
                        await asyncio.wait_for(manager.start(), timeout=12)
                with patch.object(bridge, "TSX_HOOK", root / "missing.mjs"):
                    with self.assertRaisesRegex(bridge.BridgeError, "缺少随包"):
                        manager._ts_flags()
