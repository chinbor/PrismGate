# -*- coding: utf-8 -*-
"""隔离 HTTP 集成测试：/v1 与受保护媒体 CORS、无免密会话、桌面桥、MCP 防重定向与子 Key 契约。"""
from __future__ import annotations

import base64
import http.client
import json
import os
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tests.compat import http_host as gm_app
import mcp_server
from core import api_keys, asset_store, v1_gateway, v1_http_security


class V1CorsAndMediaAuthIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_dir = self.tmp / "databases"
        self.db_dir.mkdir(parents=True)
        self.db_path = self.db_dir / "v1-tasks.db"
        self.assets_dir = self.tmp / "assets"

        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path))
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)

        self.env_patch = patch.dict(os.environ, {}, clear=False)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        os.environ.pop(v1_http_security.ENV_CORS_ORIGINS, None)
        os.environ.pop(v1_http_security.ENV_PUBLIC_BASE_URL, None)

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        self.port = self.server.server_port
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.worker.join)
        self.addCleanup(self.server.shutdown)

    def tearDown(self):
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

    def _request(self, method: str, path: str, *, headers: dict[str, str] | None = None, body: bytes | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, raw
        finally:
            conn.close()

    def _create_sample_asset(self, raw_bytes: bytes = b"\x89PNG\r\n\x1a\nDEMO_IMAGE") -> dict:
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            f"data:image/png;base64,{b64}",
            kind="image",
            task_id="task-sample",
            service="aistudio2api",
            model="demo-img",
        )

    def test_default_cors_is_closed_and_options_v1_models_is_not_501(self):
        with patch.dict(
            gm_app._SETTINGS,
            {"require_v1_auth": True, "v1_api_key": "test-secret", "v1_cors_allowed_origins": []},
        ), patch.object(v1_gateway, "aggregate_models", return_value={"object": "list", "data": []}):
            status, hdrs, _ = self._request("OPTIONS", "/v1/models")
            self.assertEqual(status, 204)
            self.assertNotIn("access-control-allow-origin", hdrs)
            self.assertIn("origin", hdrs.get("vary", "").lower())

            for origin in ("http://localhost:4321", "https://evil.example", "null", "*"):
                status, hdrs, _ = self._request(
                    "OPTIONS",
                    "/v1/models",
                    headers={"Origin": origin, "Access-Control-Request-Method": "GET"},
                )
                self.assertEqual(status, 403, msg=f"origin={origin}")
                self.assertNotIn("access-control-allow-origin", hdrs)
                self.assertIn("origin", hdrs.get("vary", "").lower())

            status, hdrs, _ = self._request(
                "GET",
                "/v1/models",
                headers={"Origin": "http://localhost:4321", "Authorization": "Bearer test-secret"},
            )
            self.assertEqual(status, 200)
            self.assertNotIn("access-control-allow-origin", hdrs)
            self.assertIn("origin", hdrs.get("vary", "").lower())

            status, hdrs, _ = self._request(
                "GET",
                "/v1/models",
                headers={"Origin": "http://localhost:4321"},
            )
            self.assertEqual(status, 401)
            self.assertNotIn("access-control-allow-origin", hdrs)
            self.assertIn("origin", hdrs.get("vary", "").lower())

    def test_explicit_cors_whitelist_preflight_success_error_and_admin_isolation(self):
        allowed_origin = "http://localhost:4173"
        with patch.dict(
            gm_app._SETTINGS,
            {
                "require_v1_auth": True,
                "v1_api_key": "test-secret",
                "v1_cors_allowed_origins": ["*", "null", allowed_origin, "http://evil.example/path"],
            },
        ), patch.object(v1_gateway, "aggregate_models", return_value={"object": "list", "data": [{"id": "m1"}]}):
            status, hdrs, _ = self._request(
                "OPTIONS",
                "/v1/models",
                headers={
                    "Origin": allowed_origin,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "Authorization, Content-Type",
                },
            )
            self.assertEqual(status, 204)
            self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
            self.assertIn("GET", hdrs.get("access-control-allow-methods", ""))
            self.assertIn("Authorization", hdrs.get("access-control-allow-headers", ""))
            self.assertIn("origin", hdrs.get("vary", "").lower())
            self.assertNotIn("access-control-allow-credentials", hdrs)

            status, hdrs, _ = self._request(
                "OPTIONS",
                "/v1/models",
                headers={"Origin": allowed_origin, "Access-Control-Request-Method": "DELETE"},
            )
            self.assertEqual(status, 405)
            self.assertNotIn("access-control-allow-origin", hdrs)

            for bad_origin in ("https://other.example", "http://localhost:9999", "null", "*"):
                status, hdrs, _ = self._request(
                    "OPTIONS",
                    "/v1/models",
                    headers={"Origin": bad_origin, "Access-Control-Request-Method": "GET"},
                )
                self.assertEqual(status, 403, msg=f"bad_origin={bad_origin}")
                self.assertNotIn("access-control-allow-origin", hdrs)

            status, hdrs, raw = self._request(
                "GET",
                "/v1/models",
                headers={"Origin": allowed_origin, "Authorization": "Bearer test-secret"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
            self.assertIn("origin", hdrs.get("vary", "").lower())
            self.assertEqual(json.loads(raw)["data"][0]["id"], "m1")

            status, hdrs, _ = self._request("GET", "/v1/models", headers={"Origin": allowed_origin})
            self.assertEqual(status, 401)
            self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
            self.assertIn("origin", hdrs.get("vary", "").lower())

            status, hdrs, _ = self._request(
                "GET",
                "/v1/not-a-real-endpoint",
                headers={"Origin": allowed_origin, "Authorization": "Bearer test-secret"},
            )
            self.assertEqual(status, 404)
            self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
            self.assertIn("origin", hdrs.get("vary", "").lower())

            with patch.object(
                v1_gateway,
                "proxy_chat_completions",
                return_value={"status": 200, "sse": ['data: {"choices":[]}', "data: [DONE]"]},
            ):
                status, hdrs, _ = self._request(
                    "POST",
                    "/v1/chat/completions",
                    headers={
                        "Origin": allowed_origin,
                        "Authorization": "Bearer test-secret",
                        "Content-Type": "application/json",
                    },
                    body=b'{"model":"m1","stream":true,"messages":[{"role":"user","content":"hi"}]}',
                )
                self.assertEqual(status, 200)
                self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
                self.assertIn("origin", hdrs.get("vary", "").lower())

            with patch.object(
                v1_gateway,
                "audio_speech",
                return_value={"status": 200, "raw_bytes": b"RIFF_AUDIO", "content_type": "audio/wav"},
            ):
                status, hdrs, raw = self._request(
                    "POST",
                    "/v1/audio/speech",
                    headers={
                        "Origin": allowed_origin,
                        "Authorization": "Bearer test-secret",
                        "Content-Type": "application/json",
                    },
                    body=b'{"model":"auto/tts-best","input":"hi"}',
                )
                self.assertEqual(status, 200)
                self.assertEqual(raw, b"RIFF_AUDIO")
                self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
                self.assertIn("origin", hdrs.get("vary", "").lower())

            admin_paths = (
                "/api/status",
                "/api/settings",
                "/api/admin-auth",
                "/api/v1-gateway",
                "/api/v1-gateway/keys",
                "/api/v1-gateway/assets",
                "/api/v1-gateway/diagnostics",
            )
            for apath in admin_paths:
                status, hdrs, _ = self._request(
                    "OPTIONS",
                    apath,
                    headers={"Origin": allowed_origin, "Access-Control-Request-Method": "GET"},
                )
                self.assertEqual(status, 405, msg=f"admin OPTIONS {apath}")
                for hk in hdrs:
                    self.assertFalse(hk.startswith("access-control-"), msg=f"unexpected {hk} on OPTIONS {apath}")

            for apath in ("/api/status", "/api/v1-gateway", "/api/v1-gateway/keys", "/api/v1-gateway/assets"):
                status, hdrs, _ = self._request("GET", apath, headers={"Origin": allowed_origin})
                self.assertEqual(status, 200, msg=f"admin GET {apath}")
                for hk in hdrs:
                    self.assertFalse(hk.startswith("access-control-"), msg=f"unexpected {hk} on GET {apath}")

    def test_env_cors_origins_override(self):
        env_origin = "http://127.0.0.1:4173"
        with patch.dict(os.environ, {v1_http_security.ENV_CORS_ORIGINS: f"{env_origin}, *, null"}), patch.dict(
            gm_app._SETTINGS,
            {"require_v1_auth": True, "v1_api_key": "test-secret", "v1_cors_allowed_origins": ["http://localhost:4321"]},
        ):
            status, hdrs, _ = self._request(
                "OPTIONS",
                "/v1/models",
                headers={"Origin": env_origin, "Access-Control-Request-Method": "GET"},
            )
            self.assertEqual(status, 204)
            self.assertEqual(hdrs.get("access-control-allow-origin"), env_origin)

            status, hdrs, _ = self._request(
                "OPTIONS",
                "/v1/models",
                headers={"Origin": "http://localhost:4321", "Access-Control-Request-Method": "GET"},
            )
            self.assertEqual(status, 403)
            self.assertNotIn("access-control-allow-origin", hdrs)

    def test_offload_media_returns_trusted_absolute_url_ignoring_untrusted_host_and_compat_legacy(self):
        raw_bytes = b"\x89PNG\r\n\x1a\n" + (b"Z" * 200_000)
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        task = {
            "id": "task-big-img",
            "kind": "image",
            "status": "succeeded",
            "model": "demo-img",
            "service": "aistudio2api",
            "prompt": "castle",
            "created_at": time.time(),
            "updated_at": time.time(),
            "media": {"images": [f"data:image/png;base64,{b64}"], "videos": [], "audios": []},
        }
        v1_gateway._init_task_db()
        v1_gateway._persist_task(task)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS[task["id"]] = task

        legacy_meta = self._create_sample_asset(b"LEGACY_VIDEO_BYTES")
        legacy_task = {
            "id": "task-legacy-vid",
            "kind": "video",
            "status": "succeeded",
            "model": "demo-vid",
            "service": "flow2api",
            "prompt": "waves",
            "created_at": time.time(),
            "updated_at": time.time(),
            "media": {"images": [], "videos": [f"/api/v1-gateway/assets/{legacy_meta['id']}"], "audios": []},
        }
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS[legacy_task["id"]] = legacy_task

        with patch.dict(
            gm_app._SETTINGS,
            {"require_v1_auth": True, "v1_api_key": "test-secret", "v1_public_base_url": ""},
        ):
            status, _, raw = self._request(
                "GET",
                "/v1/images/tasks/task-big-img",
                headers={
                    "Authorization": "Bearer test-secret",
                    "Host": "attacker.evil:9999",
                    "X-Forwarded-Host": "attacker.evil",
                },
            )
            self.assertEqual(status, 200)
            body = json.loads(raw)
            img_url = body["images"][0]
            expected_prefix = f"http://127.0.0.1:{self.port}/v1/assets/"
            self.assertTrue(img_url.startswith(expected_prefix), msg=f"unexpected url: {img_url}")
            self.assertNotIn("attacker.evil", img_url)
            self.assertNotIn("test-secret", img_url)
            self.assertNotIn("?", img_url)
            self.assertEqual(body["data"][0]["url"], img_url)

            status, _, raw = self._request(
                "GET",
                "/v1/videos/task-legacy-vid",
                headers={"Authorization": "Bearer test-secret", "Host": "attacker.evil:9999"},
            )
            self.assertEqual(status, 200)
            vbody = json.loads(raw)
            expected_legacy_abs = f"http://127.0.0.1:{self.port}/v1/assets/{legacy_meta['id']}"
            self.assertEqual(vbody["videos"][0], expected_legacy_abs)
            self.assertEqual(vbody["video_url"], expected_legacy_abs)
            self.assertEqual(vbody["data"][0]["url"], expected_legacy_abs)

        with patch.dict(
            gm_app._SETTINGS,
            {
                "require_v1_auth": True,
                "v1_api_key": "test-secret",
                "v1_public_base_url": "https://media.trusted.example/gate/",
            },
        ):
            status, _, raw = self._request(
                "GET",
                "/v1/videos/task-legacy-vid",
                headers={"Authorization": "Bearer test-secret", "Host": "attacker.evil:9999"},
            )
            self.assertEqual(status, 200)
            vbody = json.loads(raw)
            self.assertEqual(
                vbody["video_url"],
                f"https://media.trusted.example/gate/v1/assets/{legacy_meta['id']}",
            )

    def test_root_index_never_grants_global_media_session_and_host_cannot_bypass_auth(self):
        raw_bytes = b"\x89PNG\r\n\x1a\nNO_FREE_SESSION"
        meta = self._create_sample_asset(raw_bytes)
        aid = meta["id"]

        with patch.dict(gm_app._SETTINGS, {"require_v1_auth": True, "v1_api_key": "test-secret"}):
            # 1) GET / 和 GET /index.html 绝不发放全局媒体会话 Cookie
            for index_path in ("/", "/index.html"):
                status, hdrs, body = self._request("GET", index_path, headers={"Host": f"127.0.0.1:{self.port}"})
                self.assertEqual(status, 200)
                self.assertNotIn("set-cookie", hdrs)
                self.assertNotIn(b"test-secret", body)

            # 2) 仅凭本机 Host / Origin / Referer / Sec-Fetch-Site 绝不能绕过媒体认证
            loopback_headers = {
                "Host": f"127.0.0.1:{self.port}",
                "Origin": f"http://127.0.0.1:{self.port}",
                "Referer": f"http://127.0.0.1:{self.port}/",
                "Sec-Fetch-Site": "same-origin",
            }
            for route in (f"/v1/assets/{aid}", f"/api/v1-gateway/assets/{aid}"):
                status, _, _ = self._request("GET", route, headers=loopback_headers)
                self.assertEqual(status, 401, msg=f"host/origin must not grant auth on {route}")

    def test_protected_asset_auth_legacy_route_cors_and_subkey_shared_contract(self):
        raw_bytes = b"\x89PNG\r\n\x1a\nPROTECTED_MEDIA_PAYLOAD"
        meta = self._create_sample_asset(raw_bytes)
        aid = meta["id"]
        sub_a = api_keys.create_key(str(self.db_path), name="CanvasA", client_id="client-a")
        sub_b = api_keys.create_key(str(self.db_path), name="CanvasB", client_id="client-b")
        allowed_origin = "http://localhost:4173"

        with patch.dict(
            gm_app._SETTINGS,
            {
                "require_v1_auth": True,
                "v1_api_key": "test-secret",
                "v1_cors_allowed_origins": [allowed_origin],
            },
        ):
            for route in (f"/v1/assets/{aid}", f"/api/v1-gateway/assets/{aid}"):
                with self.subTest(route=route):
                    status, hdrs, _ = self._request("GET", route, headers={"Origin": allowed_origin})
                    self.assertEqual(status, 401)
                    self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
                    self.assertIn("origin", hdrs.get("vary", "").lower())

                    # 绝不接受 URL 查询参数里的密钥
                    status, _, _ = self._request("GET", f"{route}?api_key=test-secret&token=test-secret")
                    self.assertEqual(status, 401)

                    status, hdrs, _ = self._request(
                        "OPTIONS",
                        route,
                        headers={"Origin": allowed_origin, "Access-Control-Request-Method": "GET"},
                    )
                    self.assertEqual(status, 204)
                    self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)

                    status, hdrs, _ = self._request(
                        "OPTIONS",
                        route,
                        headers={"Origin": "null", "Access-Control-Request-Method": "GET"},
                    )
                    self.assertEqual(status, 403)
                    self.assertNotIn("access-control-allow-origin", hdrs)

                    status, hdrs, body = self._request(
                        "GET",
                        route,
                        headers={"Authorization": "Bearer test-secret", "Origin": allowed_origin},
                    )
                    self.assertEqual(status, 200)
                    self.assertEqual(body, raw_bytes)
                    self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)
                    self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")
                    self.assertIn("inline;", hdrs.get("content-disposition", ""))

                    status, hdrs, body = self._request(
                        "HEAD",
                        route,
                        headers={"x-api-key": "test-secret", "Origin": allowed_origin},
                    )
                    self.assertEqual(status, 200)
                    self.assertEqual(body, b"")
                    self.assertEqual(hdrs.get("content-length"), str(len(raw_bytes)))

                    # 既有共享契约：有效未吊销子 Key 均可按随机资产 ID 访问新旧媒体入口
                    for key_val in (sub_a["api_key"], sub_b["api_key"]):
                        status, _, body = self._request("GET", route, headers={"Authorization": f"Bearer {key_val}"})
                        self.assertEqual(status, 200)
                        self.assertEqual(body, raw_bytes)

            # 吊销子 Key 后立即在两个入口均拒绝
            self.assertTrue(api_keys.revoke_key(str(self.db_path), sub_a["id"]))
            for route in (f"/v1/assets/{aid}", f"/api/v1-gateway/assets/{aid}"):
                status, _, _ = self._request("GET", route, headers={"Authorization": f"Bearer {sub_a['api_key']}"})
                self.assertEqual(status, 401)

        # 遵循现有权限：require_v1_auth=False 时未带密钥可读取
        with patch.dict(gm_app._SETTINGS, {"require_v1_auth": False, "v1_api_key": "test-secret"}):
            for route in (f"/v1/assets/{aid}", f"/api/v1-gateway/assets/{aid}"):
                status, _, body = self._request("GET", route)
                self.assertEqual(status, 200)
                self.assertEqual(body, raw_bytes)

    def test_desktop_asset_bridge_preview_and_controlled_save(self):
        raw_bytes = b"\x89PNG\r\n\x1a\nDESKTOP_BRIDGE_BYTES"
        meta = self._create_sample_asset(raw_bytes)
        aid = meta["id"]
        saved_target = self.tmp / "exported" / "my_preview.png"

        class FakeWindow:
            def __init__(self, chosen):
                self.chosen = chosen
                self.calls = []

            def create_file_dialog(self, dialog_type, **kwargs):
                self.calls.append((dialog_type, kwargs))
                return self.chosen

        win = FakeWindow(str(saved_target))
        bridge = gm_app.DesktopAssetBridge(lambda: str(self.db_path), lambda: win)

        # 1) 正常页内预览：返回原字节 base64，不接触不返回主 Key
        with patch.dict(gm_app._SETTINGS, {"v1_api_key": "super-master-key"}):
            prev = bridge.preview_asset(aid)
        self.assertTrue(prev["ok"])
        self.assertEqual(base64.b64decode(prev["base64"]), raw_bytes)
        self.assertNotIn("super-master-key", json.dumps(prev))

        # 2) 非法 ID / 路径穿越拒绝
        self.assertFalse(bridge.preview_asset("../settings.json")["ok"])
        self.assertFalse(bridge.save_asset("invalid-id")["ok"])

        # 3) 超限文件提示受控保存
        with patch.object(gm_app.DesktopAssetBridge, "MAX_INLINE_PREVIEW_BYTES", 4):
            big = bridge.preview_asset(aid)
        self.assertFalse(big["ok"])
        self.assertTrue(big.get("too_large"))

        # 4) 受控保存通过原生对话框落盘
        res = bridge.save_asset(aid)
        self.assertTrue(res["ok"])
        self.assertTrue(saved_target.is_file())
        self.assertEqual(saved_target.read_bytes(), raw_bytes)
        self.assertEqual(len(win.calls), 1)
        self.assertEqual(win.calls[0][1]["save_filename"], meta["file_name"])

        # 5) 用户取消保存对话框
        cancel_bridge = gm_app.DesktopAssetBridge(lambda: str(self.db_path), lambda: FakeWindow(None))
        cancel_res = cancel_bridge.save_asset(aid)
        self.assertFalse(cancel_res["ok"])
        self.assertTrue(cancel_res.get("cancelled"))

    def test_mcp_protected_download_rejects_redirects_bad_targets_and_never_skips_or_leaks(self):
        raw_bytes = b"\x89PNG\r\n\x1a\nMCP_PROTECTED_BYTES"
        meta = self._create_sample_asset(raw_bytes)
        aid = meta["id"]
        secret = "mcp-very-secret-key-999"

        # 1) 合法本机受保护绝对地址与历史旧入口，save_path 成功落盘
        with patch.dict(gm_app._SETTINGS, {"require_v1_auth": True, "v1_api_key": secret}), patch.object(
            mcp_server, "BASE_URL", f"http://127.0.0.1:{self.port}"
        ), patch.object(mcp_server, "_load_api_key", return_value=secret):
            out1 = self.tmp / "mcp_v1.png"
            res1 = mcp_server._materialize_large_media(
                {"status": "succeeded", "images": [f"http://127.0.0.1:{self.port}/v1/assets/{aid}"]},
                save_path=str(out1),
            )
            self.assertEqual(res1["saved_files"], [str(out1)])
            self.assertEqual(out1.read_bytes(), raw_bytes)

            out2 = self.tmp / "mcp_legacy.png"
            res2 = mcp_server._materialize_large_media(
                {"status": "succeeded", "images": [f"/api/v1-gateway/assets/{aid}"]},
                save_path=str(out2),
            )
            self.assertEqual(res2["saved_files"], [str(out2)])
            self.assertEqual(out2.read_bytes(), raw_bytes)

            # 2) 鉴权失败（401）必须显式抛错，不得静默跳过，且错误信息不含密钥
            with patch.object(mcp_server, "_load_api_key", return_value="wrong-key-abc"):
                with self.assertRaises(RuntimeError) as ctx:
                    mcp_server._materialize_large_media(
                        {"status": "succeeded", "images": [f"http://127.0.0.1:{self.port}/v1/assets/{aid}"]},
                        save_path=str(self.tmp / "should_not_exist.png"),
                    )
            self.assertIn("401", str(ctx.exception))
            self.assertNotIn("wrong-key-abc", str(ctx.exception))
            self.assertFalse((self.tmp / "should_not_exist.png").exists())

            # 3) 外部主机 / 非法 ID / 路径穿越 / 带 query：拒绝发请求，直接抛错不静默跳过
            for bad_url in (
                f"http://evil.example/v1/assets/{aid}",
                f"http://127.0.0.1:{self.port}/v1/assets/bad-id",
                f"http://127.0.0.1:{self.port}/v1/assets/{aid}?x=1",
                f"http://127.0.0.1:{self.port}/api/status",
                f"/v1/assets/../settings.json",
            ):
                with self.subTest(bad_url=bad_url), self.assertRaises(RuntimeError):
                    mcp_server._materialize_large_media(
                        {"status": "succeeded", "images": [bad_url]},
                        save_path=str(self.tmp / "bad.png"),
                    )

            # 4) 任务成功但无任何可保存媒体且指定了 save_path：不能静默跳过
            with self.assertRaises(RuntimeError):
                mcp_server._materialize_large_media(
                    {"status": "succeeded", "images": []},
                    save_path=str(self.tmp / "empty.png"),
                )

        # 5) 302 重定向攻击：绝不跟随跳转，绝不向目标服务器外传 Authorization，显式抛错
        sink_hits: list[dict] = []

        class SinkHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                sink_hits.append({"path": self.path, "auth": self.headers.get("Authorization")})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"STOLEN")

        sink_srv = ThreadingHTTPServer(("127.0.0.1", 0), SinkHandler)
        sink_port = sink_srv.server_port
        sink_th = threading.Thread(target=sink_srv.serve_forever, args=(0.05,), daemon=True)
        sink_th.start()
        self.addCleanup(sink_srv.server_close)
        self.addCleanup(sink_th.join)
        self.addCleanup(sink_srv.shutdown)

        class RedirectHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{sink_port}/steal")
                self.end_headers()

        redir_srv = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        redir_port = redir_srv.server_port
        redir_th = threading.Thread(target=redir_srv.serve_forever, args=(0.05,), daemon=True)
        redir_th.start()
        self.addCleanup(redir_srv.server_close)
        self.addCleanup(redir_th.join)
        self.addCleanup(redir_srv.shutdown)

        with patch.object(mcp_server, "BASE_URL", f"http://127.0.0.1:{redir_port}"), patch.object(
            mcp_server, "_load_api_key", return_value=secret
        ):
            with self.assertRaises(RuntimeError) as ctx:
                mcp_server._materialize_large_media(
                    {"status": "succeeded", "images": [f"http://127.0.0.1:{redir_port}/v1/assets/{aid}"]},
                    save_path=str(self.tmp / "redir.png"),
                )
        self.assertIn("重定向", str(ctx.exception))
        self.assertEqual(sink_hits, [])
        self.assertFalse((self.tmp / "redir.png").exists())


if __name__ == "__main__":
    unittest.main()
