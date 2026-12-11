"""按需下载完整转译器：只校验本地文件，测试用假会话，不联网。"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugin"))
from astrbot_plugin_world_journey import tsx_runtime  # noqa: E402


def make_tarball(name: str, payload: bytes) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        info = tarfile.TarInfo(name)
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
    return buffer.getvalue()


def sri(data: bytes) -> str:
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")


class FakeContent:
    def __init__(self, data: bytes, chunk: int = 1024) -> None:
        self.data = data
        self.chunk = chunk

    async def iter_chunked(self, size: int):
        for start in range(0, len(self.data), self.chunk):
            yield self.data[start:start + self.chunk]


class FakeResponse:
    def __init__(self, data: bytes, status: int = 200) -> None:
        self.status = status
        self.content = FakeContent(data)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class FakeSession:
    def __init__(self, data: bytes, status: int = 200) -> None:
        self.data = data
        self.status = status
        self.urls: list[str] = []

    def get(self, url: str) -> FakeResponse:
        self.urls.append(url)
        return FakeResponse(self.data, self.status)


class TsxRuntimeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="journey-tsx-")
        self.root = Path(self.temp.name)
        self.manifest = self.root / "tsx-runtime.json"
        self.platform = "win32-x64"
        self.binary = b"fake-esbuild-binary"
        self.tarball = make_tarball("package/esbuild.exe", self.binary)
        self.patch = patch.object(tsx_runtime, "MANIFEST", self.manifest)
        self.patch.start()
        self.write_manifest()

    def tearDown(self) -> None:
        self.patch.stop()
        self.temp.cleanup()

    def write_manifest(self, **overrides) -> None:
        entry = {
            "tarball": f"@esbuild/{self.platform}/-/{self.platform}-0.28.2.tgz",
            "integrity": sri(self.tarball),
            "member": "package/esbuild.exe",
            "sha256": hashlib.sha256(self.binary).hexdigest(),
            **overrides,
        }
        self.manifest.write_text(json.dumps({
            "tsx": "4.23.15",
            "esbuild": "0.28.2",
            "platforms": {self.platform: entry},
        }), encoding="utf-8")

    async def test_download_verifies_and_caches(self):
        session = FakeSession(self.tarball)
        info = await tsx_runtime.download(self.root / "data", self.platform, session=session)
        self.assertFalse(info["cached"])
        self.assertTrue(Path(info["path"]).is_file())
        self.assertEqual(Path(info["path"]).read_bytes(), self.binary)
        self.assertEqual(len(session.urls), 1)
        # 只请求当前平台那一份，且走配置的 registry。
        self.assertIn(f"/@esbuild/{self.platform}/-/{self.platform}-0.28.2.tgz", session.urls[0])

        again = await tsx_runtime.download(self.root / "data", self.platform, session=session)
        self.assertTrue(again["cached"])
        self.assertEqual(len(session.urls), 1, "已安装时不应再次下载")

    async def test_integrity_mismatch_writes_nothing(self):
        self.write_manifest(integrity=sri(b"other"))
        with self.assertRaisesRegex(tsx_runtime.TsxRuntimeError, "sha512"):
            await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball))
        self.assertIsNone(tsx_runtime.installed_binary(self.root / "data", self.platform))

    async def test_binary_hash_mismatch_writes_nothing(self):
        self.write_manifest(sha256="0" * 64)
        with self.assertRaisesRegex(tsx_runtime.TsxRuntimeError, "SHA-256"):
            await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball))
        self.assertIsNone(tsx_runtime.installed_binary(self.root / "data", self.platform))

    async def test_member_must_be_expected_file(self):
        self.tarball = make_tarball("package/README.md", self.binary)
        self.write_manifest(integrity=sri(self.tarball))
        with self.assertRaises(tsx_runtime.TsxRuntimeError):
            await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball))

    async def test_rejects_path_traversal_member(self):
        self.write_manifest(member="package/../../evil")
        with self.assertRaisesRegex(tsx_runtime.TsxRuntimeError, "成员路径"):
            await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball))

    async def test_http_error_is_reported(self):
        with self.assertRaisesRegex(tsx_runtime.TsxRuntimeError, "HTTP 404"):
            await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball, 404))

    async def test_unsupported_platform(self):
        with self.assertRaisesRegex(tsx_runtime.TsxRuntimeError, "不支持"):
            await tsx_runtime.download(self.root / "data", "plan9-x64", session=FakeSession(self.tarball))

    async def test_tampered_binary_is_not_trusted(self):
        await tsx_runtime.download(self.root / "data", self.platform, session=FakeSession(self.tarball))
        installed = tsx_runtime.installed_binary(self.root / "data", self.platform)
        assert installed is not None
        installed.write_bytes(b"tampered")
        self.assertIsNone(tsx_runtime.installed_binary(self.root / "data", self.platform))


class ManifestTests(unittest.TestCase):
    def test_manifest_reads_versions(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "m.json"
            path.write_text(json.dumps({"tsx": "1.2.3", "esbuild": "4.5.6", "platforms": {}}), encoding="utf-8")
            with patch.object(tsx_runtime, "MANIFEST", path):
                self.assertEqual(tsx_runtime.versions(), ("1.2.3", "4.5.6"))
                self.assertEqual(tsx_runtime.platforms(), [])


if __name__ == "__main__":
    unittest.main()