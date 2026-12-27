"""Web 配置中心的纯逻辑测试：分组、密钥、校验、revision 与上传约束。"""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = ROOT / "plugin" / "astrbot_plugin_world_journey"
sys.path.insert(0, str(ROOT / "plugin"))

from astrbot_plugin_world_journey import config_web as cw  # noqa: E402

SCHEMA = json.loads((PLUGIN_DIR / "_conf_schema.json").read_text(encoding="utf-8"))


def _fields(snapshot: dict) -> dict[str, dict]:
    return {
        field["key"]: field
        for group in snapshot["groups"]
        for field in group["fields"]
    }


class SnapshotTests(unittest.TestCase):
    def test_visible_fields_cover_schema_once_and_groups_are_ordered(self) -> None:
        snapshot = cw.build_snapshot(SCHEMA, {})
        groups = snapshot["groups"]
        self.assertEqual(
            [group["title"] for group in groups],
            [
                "基本", "旅行", "日记", "数据", "生图", "生图·ComfyUI", "自拍",
                "主动消息", "聊天注入", "权限", "上游更新", "高级",
            ],
        )
        all_fields = _fields(snapshot)
        self.assertEqual(len(all_fields), 90)
        visible_schema_keys = [
            key for key, spec in SCHEMA.items() if not spec.get("invisible")
        ]
        self.assertEqual(set(all_fields), set(visible_schema_keys))
        self.assertEqual(
            sum(len(group["fields"]) for group in groups), len(all_fields)
        )
        self.assertNotIn("image_style", all_fields)
        self.assertNotIn("image_prompt_template", all_fields)

    def test_labels_strip_tags_and_controls_follow_types(self) -> None:
        snapshot = cw.build_snapshot(SCHEMA, {})
        fields = _fields(snapshot)
        self.assertEqual(fields["enabled"]["label"], "启用旅行引擎")
        self.assertEqual(fields["enabled"]["control"], "switch")
        self.assertEqual(fields["speed"]["control"], "number")
        self.assertEqual(fields["home_city"]["control"], "input")
        self.assertEqual(fields["depart_mode"]["control"], "select")
        self.assertEqual(fields["extra_config"]["control"], "textarea")
        self.assertEqual(fields["image_model"]["control"], "list")
        self.assertEqual(fields["selfie_reference"]["control"], "files")
        self.assertEqual(fields["selfie_reference"]["file_types"], ["png", "jpg", "jpeg", "webp"])
        self.assertEqual(fields["amap_key"]["control"], "secret")
        self.assertNotIn("value", fields["amap_key"])
        self.assertEqual(fields["auto_update_upstream"]["control"], "switch")
        self.assertIs(fields["auto_update_upstream"]["value"], False)
        self.assertEqual(fields["auto_update_upstream_time"]["control"], "input")
        self.assertEqual(fields["auto_update_upstream_time"]["value"], "01:00")

    def test_dynamic_options_and_umo_suggestions(self) -> None:
        schema = copy.deepcopy(SCHEMA)
        schema["bound_profile"].update(
            {
                "options": ["", "auto", "Sion"],
                "labels": ["自动", "重新自动判定", "Sion"],
            }
        )
        snapshot = cw.build_snapshot(
            schema,
            {"llm_provider_id": "provider-a"},
            dynamic_options={
                "llm_provider_id": {
                    "options": ["", "provider-a", "provider-b"],
                    "labels": ["跟随目标会话（自动）", "model-a（provider-a）", "model-b（provider-b）"],
                }
            },
            suggestions={"event_target": ["qq:FriendMessage:123"]},
        )
        fields = _fields(snapshot)
        self.assertEqual(fields["bound_profile"]["control"], "select")
        self.assertEqual(fields["bound_profile"]["options"], ["", "auto", "Sion"])
        self.assertEqual(fields["llm_provider_id"]["control"], "select")
        self.assertEqual(fields["llm_provider_id"]["value"], "provider-a")
        self.assertEqual(fields["event_target"]["suggestions"], ["qq:FriendMessage:123"])
        self.assertNotIn("options", fields["event_target"])

    def test_secret_values_never_enter_snapshot(self) -> None:
        config = {
            "amap_key": "secret-amap-value",
            "image_key": "",
            "selfie_key": "secret-selfie-value",
        }
        snapshot = cw.build_snapshot(SCHEMA, config)
        fields = _fields(snapshot)
        dumped = json.dumps(snapshot, ensure_ascii=False)
        self.assertNotIn("secret-amap-value", dumped)
        self.assertNotIn("secret-selfie-value", dumped)
        self.assertNotIn("value", fields["amap_key"])
        self.assertIs(fields["amap_key"]["configured"], True)
        self.assertIs(fields["image_key"]["configured"], False)
        self.assertIs(fields["selfie_key"]["configured"], True)

    def test_list_file_and_missing_values_fall_back_to_defaults(self) -> None:
        snapshot = cw.build_snapshot(
            SCHEMA,
            {"image_model": "gpt-image-1", "selfie_reference": ["a.png"], "enabled": False},
        )
        fields = _fields(snapshot)
        self.assertEqual(fields["image_model"]["value"], ["gpt-image-1"])
        self.assertEqual(fields["selfie_reference"]["value"], ["a.png"])
        self.assertIs(fields["enabled"]["value"], False)
        self.assertEqual(fields["speed"]["value"], 1.0)
        self.assertEqual(fields["depart_mode"]["value"], "pet_decide")


class RevisionTests(unittest.TestCase):
    def test_revision_tracks_visible_changes_but_not_hidden_or_secret_plaintext(self) -> None:
        base = {"budget": 100, "image_style": "old", "amap_key": "secret-one"}
        revision = cw.compute_revision(SCHEMA, base)
        self.assertNotEqual(revision, cw.compute_revision(SCHEMA, {**base, "budget": 200}))
        self.assertEqual(
            revision,
            cw.compute_revision(SCHEMA, {**base, "image_style": "new"}),
        )
        self.assertEqual(
            revision,
            cw.compute_revision(SCHEMA, {**base, "amap_key": "secret-two"}),
        )
        self.assertNotEqual(
            revision,
            cw.compute_revision(SCHEMA, {**base, "amap_key": ""}),
        )
        self.assertEqual(
            revision,
            cw.compute_revision(SCHEMA, {**base, "unknown_legacy_key": True}),
        )

    def test_revision_changes_when_schema_changes(self) -> None:
        schema = copy.deepcopy(SCHEMA)
        base = cw.compute_revision(schema, {})
        schema["enabled"]["default"] = False
        self.assertNotEqual(base, cw.compute_revision(schema, {}))
        schema = copy.deepcopy(SCHEMA)
        schema["extra_option"] = {
            "type": "bool",
            "description": "【基本】测试选项",
            "default": False,
        }
        self.assertNotEqual(base, cw.compute_revision(schema, {}))


class ValidationTests(unittest.TestCase):
    def assertRejects(self, changes: dict, key: str | None = None) -> None:
        with self.assertRaises(cw.ConfigValidationError) as ctx:
            cw.normalize_changes(SCHEMA, {}, changes)
        if key is not None:
            self.assertEqual(ctx.exception.key, key)

    def test_unknown_hidden_and_wrong_type_keys_are_rejected(self) -> None:
        self.assertRejects({"not_a_setting": True}, "not_a_setting")
        self.assertRejects({"image_style": "x"}, "image_style")
        self.assertRejects({"enabled": 1}, "enabled")
        self.assertRejects({"speed": "fast"}, "speed")
        self.assertRejects({"rest_days": 1.5}, "rest_days")
        self.assertRejects({"rest_days": True}, "rest_days")
        self.assertRejects({"home_city": 123}, "home_city")
        self.assertRejects({"image_model": "one-model"}, "image_model")
        self.assertRejects({"image_model": [1]}, "image_model")
        self.assertRejects({"depart_mode": "sometimes"}, "depart_mode")
        self.assertRejects({"extra_config": "[]"}, "extra_config")
        self.assertRejects({"extra_config": "{broken"}, "extra_config")

    def test_valid_scalar_values_are_normalized(self) -> None:
        changes = cw.normalize_changes(
            SCHEMA,
            {},
            {
                "enabled": False,
                "speed": 2,
                "rest_days": 0,
                "home_city": " 西安 ",
                "depart_mode": "ask_user",
                "diary_write_time": " 07:30 ",
                "report_image_probability": 0,
            },
        )
        self.assertIs(changes["enabled"], False)
        self.assertEqual(changes["speed"], 2.0)
        self.assertEqual(changes["rest_days"], 0)
        self.assertEqual(changes["home_city"], " 西安 ")
        self.assertEqual(changes["depart_mode"], "ask_user")
        self.assertEqual(changes["diary_write_time"], "07:30")
        self.assertEqual(changes["report_image_probability"], 0.0)

    def test_documented_constraints(self) -> None:
        self.assertRejects({"sidecar_port": -1}, "sidecar_port")
        self.assertRejects({"sidecar_port": 65536}, "sidecar_port")
        self.assertRejects({"report_image_probability": 1.01}, "report_image_probability")
        self.assertRejects({"report_image_probability": -0.01}, "report_image_probability")
        self.assertRejects({"diary_write_time": "24:00"}, "diary_write_time")
        self.assertRejects({"diary_write_time": "7:30"}, "diary_write_time")
        self.assertEqual(
            cw.normalize_changes(
                SCHEMA,
                {},
                {"sidecar_port": 65535, "report_image_probability": 1.0, "diary_write_time": ""},
            )["sidecar_port"],
            65535,
        )

    def test_auto_update_fields_and_time_format(self) -> None:
        changes = cw.normalize_changes(
            SCHEMA,
            {},
            {"auto_update_upstream": True, "auto_update_upstream_time": " 01:00 "},
        )
        self.assertIs(changes["auto_update_upstream"], True)
        self.assertEqual(changes["auto_update_upstream_time"], "01:00")
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"auto_update_upstream_time": ""})["auto_update_upstream_time"],
            "",
        )
        for bad in ("25:00", "1:00", "01:60", "01:00:00", "later"):
            with self.subTest(bad=bad):
                with self.assertRaises(cw.ConfigValidationError) as ctx:
                    cw.normalize_changes(SCHEMA, {}, {"auto_update_upstream_time": bad})
                self.assertEqual(ctx.exception.key, "auto_update_upstream_time")

    def test_json_object_fields_keep_original_text(self) -> None:
        original = '{ "someNewField": 123 }'
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"extra_config": original})["extra_config"],
            original,
        )
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"extra_config": "  "})["extra_config"],
            "  ",
        )
        workflow = '{"3": {"class_type": "KSampler"}}'
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"image_workflow": workflow})["image_workflow"],
            workflow,
        )
        self.assertRejects({"image_workflow": "[]"}, "image_workflow")

    def test_list_fields_trim_and_drop_empty_items(self) -> None:
        changes = cw.normalize_changes(
            SCHEMA,
            {},
            {"image_model": [" model-a ", "", "model-b"]},
        )
        self.assertEqual(changes["image_model"], ["model-a", "model-b"])
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"image_model": []})["image_model"], []
        )

    def test_file_fields_accept_upload_refs_and_legacy_current_values(self) -> None:
        legacy = "/legacy/place/ref.png"
        safe = "files/selfie_reference/abc123.png"
        config = {"selfie_reference": [legacy]}
        changes = cw.normalize_changes(
            SCHEMA,
            config,
            {"selfie_reference": [legacy, safe]},
        )
        self.assertEqual(changes["selfie_reference"], [legacy, safe])
        for bad in (
            "/etc/passwd",
            "files/selfie_reference/../secret.png",
            "files/partner_reference/x.png",
            "files/selfie_reference/sub/x.png",
            "C:\\temp\\x.png",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(cw.ConfigValidationError):
                    cw.normalize_changes(SCHEMA, config, {"selfie_reference": [bad]})

    def test_secret_changes_and_explicit_clears(self) -> None:
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"amap_key": ""}), {}
        )
        self.assertEqual(
            cw.normalize_changes(SCHEMA, {}, {"amap_key": " new-key "})["amap_key"],
            " new-key ",
        )
        with self.assertRaises(cw.ConfigValidationError):
            cw.normalize_changes(SCHEMA, {}, {"amap_key": 123})
        self.assertEqual(cw.normalize_clear_secrets(SCHEMA, ["amap_key"]), ["amap_key"])
        self.assertEqual(cw.normalize_clear_secrets(SCHEMA, ["amap_key", "amap_key"]), ["amap_key"])
        self.assertEqual(cw.normalize_clear_secrets(SCHEMA, None), [])
        with self.assertRaises(cw.ConfigValidationError):
            cw.normalize_clear_secrets(SCHEMA, ["home_city"])
        with self.assertRaises(cw.ConfigValidationError):
            cw.normalize_clear_secrets(SCHEMA, ["not_a_setting"])
        with self.assertRaises(cw.ConfigValidationError):
            cw.normalize_clear_secrets(SCHEMA, "amap_key")

    def test_apply_changes_keeps_untouched_and_hidden_keys(self) -> None:
        config = {
            "enabled": True,
            "image_style": "legacy",
            "unknown_legacy": {"keep": True},
            "amap_key": "secret",
            "budget": 10,
        }
        original = copy.deepcopy(config)
        updated = cw.apply_changes(
            config,
            {"budget": 20, "enabled": False},
            ["amap_key"],
        )
        self.assertEqual(config, original)
        self.assertEqual(updated["budget"], 20)
        self.assertIs(updated["enabled"], False)
        self.assertEqual(updated["amap_key"], "")
        self.assertEqual(updated["image_style"], "legacy")
        self.assertEqual(updated["unknown_legacy"], {"keep": True})


class UploadHelperTests(unittest.TestCase):
    def setUp(self) -> None:
        self.file_spec = SCHEMA["selfie_reference"]

    def test_extension_whitelist_and_basename_only(self) -> None:
        self.assertEqual(cw.upload_extension("photo.PNG", self.file_spec), "png")
        self.assertEqual(
            cw.upload_extension("C:\\Users\\me\\Pictures\\face.jpeg", self.file_spec),
            "jpeg",
        )
        for name in ("face.svg", "face", "face.png.exe"):
            with self.subTest(name=name):
                with self.assertRaises(cw.ConfigValidationError):
                    cw.upload_extension(name, self.file_spec)
        generated = cw.upload_filename("png")
        self.assertRegex(generated, r"^[0-9a-f]{32}\.png$")

    def test_image_magic_check(self) -> None:
        self.assertTrue(cw.looks_like_image("png", b"\x89PNG\r\n\x1a\n0000"))
        self.assertTrue(cw.looks_like_image("jpg", b"\xff\xd8\xff\xe0...."))
        self.assertTrue(cw.looks_like_image("jpeg", b"\xff\xd8\xff\xe0...."))
        self.assertTrue(cw.looks_like_image("webp", b"RIFF\x00\x00\x00\x00WEBPVP8 "))
        self.assertFalse(cw.looks_like_image("png", b"not an image"))
        self.assertFalse(cw.looks_like_image("png", b"\xff\xd8\xff\xe0...."))
        self.assertFalse(cw.looks_like_image("webp", b"RIFF....AVI "))
        self.assertFalse(cw.looks_like_image("exe", b"MZ"))


class HandlerConstructionTests(unittest.TestCase):
    def test_register_without_web_support_is_a_noop(self) -> None:
        class OldContext:
            pass

        class OldPlugin:
            context = OldContext()

        self.assertFalse(cw.register_web_routes(OldPlugin()))

    def test_register_registers_prefixed_routes(self) -> None:
        class Context:
            def __init__(self) -> None:
                self.calls = []

            def register_web_api(self, route, handler, methods, desc) -> None:
                self.calls.append((route, handler, methods, desc))

        class Plugin:
            def __init__(self) -> None:
                self.context = Context()

        plugin = Plugin()
        self.assertTrue(cw.register_web_routes(plugin))
        routes = [item[0] for item in plugin.context.calls]
        self.assertEqual(
            routes,
            [
                "/astrbot_plugin_world_journey/config",
                "/astrbot_plugin_world_journey/config/save",
                "/astrbot_plugin_world_journey/upstream-auto/status",
                "/astrbot_plugin_world_journey/config/files/<field_key>",
            ],
        )
        self.assertEqual(
            [item[2] for item in plugin.context.calls],
            [["GET"], ["POST"], ["GET"], ["POST"]],
        )
        self.assertTrue(all(callable(item[1]) for item in plugin.context.calls))

    def test_snapshot_uses_live_schema_and_provider_options(self) -> None:
        class ProviderMeta:
            id = "p-1"
            model = "model-x"

        class Provider:
            def meta(self):
                return ProviderMeta()

        class Context:
            def get_all_providers(self):
                return [Provider()]

        class ConfigObj:
            schema = copy.deepcopy(SCHEMA)

        class Plugin:
            def __init__(self):
                self.plugin_dir = PLUGIN_DIR
                self._config_obj = ConfigObj()
                self.cfg = {"llm_provider_id": "p-1"}
                self.context = Context()
                self.state = {"last_umo": "qq:FriendMessage:123"}

            def _refresh_profile_choices(self):
                pass

        snapshot = cw.ConfigWebHandlers(Plugin())._snapshot()
        fields = _fields(snapshot)
        self.assertEqual(fields["llm_provider_id"]["control"], "select")
        self.assertEqual(fields["llm_provider_id"]["options"], ["", "p-1"])
        self.assertEqual(fields["llm_provider_id"]["labels"], ["跟随目标会话（自动）", "model-x（p-1）"])
        self.assertEqual(fields["event_target"]["suggestions"], ["qq:FriendMessage:123"])

    def test_upstream_auto_status_reports_config_task_and_last_attempt(self) -> None:
        class RunningTask:
            def done(self):
                return False

        class Plugin:
            def __init__(self):
                self.cfg = {
                    "auto_update_upstream": True,
                    "auto_update_upstream_time": "01:00",
                    "allow_upstream_update": False,
                }
                self.state = {
                    "auto_update_attempt_date": "2026-12-26",
                    "auto_update_last_result": "已是最新：2.23.2",
                }
                self._auto_update_task = RunningTask()

        plugin = Plugin()
        payload = cw.ConfigWebHandlers(plugin)._upstream_auto_status()
        self.assertTrue(payload["enabled"])
        self.assertTrue(payload["valid_time"])
        self.assertTrue(payload["running"])
        self.assertEqual(payload["last_attempt_date"], "2026-12-26")
        self.assertEqual(payload["last_result"], "已是最新：2.23.2")
        self.assertEqual(payload["time"], "01:00")
        self.assertTrue(payload["next_check_at"].endswith("T01:00:00"))
        self.assertFalse(payload["allow_manual_update"])

        plugin.cfg["auto_update_upstream"] = False
        plugin.cfg["auto_update_upstream_time"] = "bad"
        plugin._auto_update_task = None
        payload = cw.ConfigWebHandlers(plugin)._upstream_auto_status()
        self.assertFalse(payload["enabled"])
        self.assertFalse(payload["valid_time"])
        self.assertFalse(payload["running"])
        self.assertEqual(payload["next_check_at"], "")


class FakeWebModule(types.ModuleType):
    """只替换 astrbot.api.web，处理器其余逻辑仍走真实代码。"""

    def __init__(self) -> None:
        super().__init__("astrbot.api.web")
        self.request = None
        self.json_response = lambda body: {"kind": "json", "body": body}
        self.error_response = lambda message, status_code=500: {
            "kind": "error",
            "message": message,
            "status_code": status_code,
        }


class FakeRequest:
    def __init__(self) -> None:
        self.payload = {}
        self.files_data = {}

    async def json(self, default=None):
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload if self.payload is not None else default

    async def files(self):
        return self.files_data


class FakeUpload:
    def __init__(self, filename: str, data: bytes) -> None:
        self.filename = filename
        self.content_length = len(data)
        self.data = data

    async def save(self, destination, *, max_bytes=None):
        if max_bytes is not None and len(self.data) > max_bytes:
            raise ValueError("too large")
        Path(destination).write_bytes(self.data)
        return len(self.data)


class FakeConfig(dict):
    def __init__(self, data: dict) -> None:
        super().__init__(data)
        self.schema = copy.deepcopy(SCHEMA)
        self.save_calls = 0
        self.fail_save = False
        self.saved = None

    def save_config(self):
        self.save_calls += 1
        if self.fail_save:
            raise OSError("disk full")
        self.saved = copy.deepcopy(dict(self))
        return None


class FakeContext:
    def __init__(self, reload_result=(True, None)) -> None:
        self.reload_result = reload_result
        self.reload_calls: list[str] = []

    def get_all_providers(self):
        return []

    def get_registered_star(self, name):
        return object()

    async def reload_star(self, name):
        self.reload_calls.append(name)
        return self.reload_result


class FakePlugin:
    def __init__(self, data: dict, tmpdir: Path, reload_result=(True, None)) -> None:
        self._config_obj = FakeConfig(data)
        self.cfg = self._config_obj
        self.context = FakeContext(reload_result)
        self.state = {}
        self.plugin_dir = PLUGIN_DIR
        self.data_dir = tmpdir

    def _refresh_profile_choices(self):
        pass


class HandlerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.web = FakeWebModule()
        self.request = FakeRequest()
        self.web.request = self.request
        fake_astrbot = types.ModuleType("astrbot")
        fake_astrbot.__path__ = []  # type: ignore[attr-defined]
        fake_api = types.ModuleType("astrbot.api")
        fake_api.__path__ = []  # type: ignore[attr-defined]
        fake_api.web = self.web  # type: ignore[attr-defined]
        fake_astrbot.api = fake_api  # type: ignore[attr-defined]
        self._saved_modules = {
            name: sys.modules.get(name)
            for name in ("astrbot", "astrbot.api", "astrbot.api.web")
        }
        sys.modules["astrbot"] = fake_astrbot
        sys.modules["astrbot.api"] = fake_api
        sys.modules["astrbot.api.web"] = self.web
        self._tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        self._tempdir.cleanup()
        for name, module in self._saved_modules.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module

    def _plugin(self, data=None, reload_result=(True, None)):
        plugin = FakePlugin(data or {}, Path(self._tempdir.name), reload_result)
        return plugin, cw.ConfigWebHandlers(plugin)

    def _snapshot(self, plugin):
        return cw.build_snapshot(
            plugin._config_obj.schema,
            plugin.cfg,
            dynamic_options={},
            suggestions={},
        )

    async def test_save_applies_changes_and_reloads(self) -> None:
        plugin, handlers = self._plugin({"budget": 100, "amap_key": "secret"})
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {
            "revision": revision,
            "changes": {"budget": 250, "enabled": False},
            "clear_secrets": ["amap_key"],
        }
        response = await handlers.save_config()
        self.assertEqual(response["kind"], "json")
        result = response["body"]
        self.assertEqual(result["saved_keys"], ["amap_key", "budget", "enabled"])
        self.assertTrue(result["reload"]["ok"])
        self.assertIn("重新加载并生效", result["message"])
        self.assertEqual(plugin.cfg["budget"], 250)
        self.assertIs(plugin.cfg["enabled"], False)
        self.assertEqual(plugin.cfg["amap_key"], "")
        self.assertEqual(plugin._config_obj.save_calls, 1)
        self.assertEqual(plugin.context.reload_calls, ["astrbot_plugin_world_journey"])
        self.assertNotIn("secret", json.dumps(result, ensure_ascii=False))

    async def test_secret_value_is_saved_but_not_echoed(self) -> None:
        plugin, handlers = self._plugin({"amap_key": ""})
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"amap_key": "new-secret"}}
        response = await handlers.save_config()
        self.assertEqual(response["kind"], "json")
        self.assertNotIn("new-secret", json.dumps(response, ensure_ascii=False))
        self.assertEqual(plugin.cfg["amap_key"], "new-secret")
        self.assertEqual(response["body"]["saved_keys"], ["amap_key"])

    async def test_conflict_and_validation_do_not_save(self) -> None:
        plugin, handlers = self._plugin({"budget": 100})
        revision = self._snapshot(plugin)["revision"]
        plugin.cfg["budget"] = 101
        self.request.payload = {"revision": revision, "changes": {"budget": 200}}
        response = await handlers.save_config()
        self.assertEqual(response["status_code"], 409)
        self.assertEqual(plugin._config_obj.save_calls, 0)
        self.assertEqual(plugin.context.reload_calls, [])
        self.assertEqual(plugin.cfg["budget"], 101)

        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"sidecar_port": 99999}}
        response = await handlers.save_config()
        self.assertEqual(response["status_code"], 400)
        self.assertIn("sidecar_port", response["message"])
        self.assertEqual(plugin._config_obj.save_calls, 0)
        self.assertEqual(plugin.context.reload_calls, [])

        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"changes": {"budget": 300}}
        response = await handlers.save_config()
        self.assertEqual(response["status_code"], 400)
        self.assertIn("配置版本", response["message"])
        self.assertEqual(plugin._config_obj.save_calls, 0)

    async def test_failed_write_rolls_back_memory(self) -> None:
        plugin, handlers = self._plugin({"budget": 100})
        plugin._config_obj.fail_save = True
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"budget": 200}}
        response = await handlers.save_config()
        self.assertEqual(response["status_code"], 500)
        self.assertEqual(plugin.cfg["budget"], 100)
        self.assertEqual(plugin._config_obj.save_calls, 1)
        self.assertEqual(plugin.context.reload_calls, [])

    async def test_noop_and_reload_failure_are_reported(self) -> None:
        plugin, handlers = self._plugin({"budget": 100})
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"budget": 100}}
        response = await handlers.save_config()
        self.assertEqual(response["kind"], "json")
        self.assertEqual(plugin._config_obj.save_calls, 0)
        self.assertEqual(plugin.context.reload_calls, [])
        self.assertIn("没有需要保存", response["body"]["message"])

        plugin, handlers = self._plugin({"budget": 100}, reload_result=(False, "boom"))
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"budget": 120}}
        response = await handlers.save_config()
        self.assertEqual(response["kind"], "json")
        self.assertIn("重载失败：boom", response["body"]["message"])
        self.assertEqual(plugin.cfg["budget"], 120)
        self.assertEqual(plugin._config_obj.save_calls, 1)
        self.assertEqual(plugin.context.reload_calls, ["astrbot_plugin_world_journey"])

    async def test_unknown_keys_rejected(self) -> None:
        plugin, handlers = self._plugin({})
        revision = self._snapshot(plugin)["revision"]
        self.request.payload = {"revision": revision, "changes": {"unknown_key": 1}}
        response = await handlers.save_config()
        self.assertEqual(response["status_code"], 400)
        self.assertIn("unknown_key", response["message"])
        self.assertEqual(plugin._config_obj.save_calls, 0)

    async def test_upload_writes_image_and_returns_relative_path(self) -> None:
        plugin, handlers = self._plugin({})
        png = b"\x89PNG\r\n\x1a\n" + b"0" * 32
        self.request.files_data = {"file": FakeUpload("my face.PNG", png)}
        response = await handlers.upload_config_file("selfie_reference")
        self.assertEqual(response["kind"], "json")
        path = response["body"]["path"]
        self.assertRegex(path, r"^files/selfie_reference/[0-9a-f]{32}\.png$")
        target = Path(self._tempdir.name) / path
        self.assertEqual(target.read_bytes(), png)
        self.assertEqual(plugin.cfg, {})  # 上传只写文件，保存配置仍由显式保存完成

    async def test_upload_rejects_wrong_field_extension_and_content(self) -> None:
        plugin, handlers = self._plugin({})
        response = await handlers.upload_config_file("enabled")
        self.assertEqual(response["status_code"], 400)

        self.request.files_data = {"file": FakeUpload("face.svg", b"<svg/>")}
        response = await handlers.upload_config_file("selfie_reference")
        self.assertEqual(response["status_code"], 400)
        self.assertIn("只允许上传", response["message"])

        self.request.files_data = {"file": FakeUpload("face.png", b"not an image")}
        response = await handlers.upload_config_file("selfie_reference")
        self.assertEqual(response["status_code"], 400)
        self.assertIn("不是有效的图片", response["message"])
        uploaded_dir = Path(self._tempdir.name) / "files" / "selfie_reference"
        self.assertFalse(uploaded_dir.exists() and any(uploaded_dir.iterdir()))


if __name__ == "__main__":
    unittest.main()
