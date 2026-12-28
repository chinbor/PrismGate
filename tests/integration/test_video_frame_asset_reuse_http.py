# -*- coding: utf-8 -*-
"""独立 HTTP 验收：/v1/videos 对本机规范图片短引用的受控首尾帧复用。

真实 ManagerRequestHandler、临时库与合成图片；仅在最终上游传输处使用本机假网关。
不探测真实账号，不连接真实服务或公网。
"""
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
from core import account_probe, api_keys, asset_store, grok_adapter, model_catalog, model_health, v1_gateway
from core.task_queue import TaskQueue

MASTER_KEY = "test-video-frame-reuse-master-key"
FAKE_UPSTREAM_KEY = "fake-upstream-key-not-real"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
CHAT_VIDEO = "aistudio2api/gemini-omni-video"
GEMINI_VIDEO = "gemini2api/gemini-video"
FLOW_I2V = "flow2api/veo-3.1-lite-i2v-4s-landscape"
MUSE_VIDEO = "muse2api/muse-video"
VIDS_VIDEO = "vids2api/vids-video"
GROK_VIDEO = "grok2api/Web/grok-imagine-video"
SIX_MODELS = (FLOW_I2V, CHAT_VIDEO, GEMINI_VIDEO, MUSE_VIDEO, VIDS_VIDEO, GROK_VIDEO)
ALIAS_MODEL = "auto/video-best"
T2V_MODEL = "flow2api/veo-3.1-lite"

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
OUT_VIDEO = b"FAKE-MP4-REUSE"
OUT_VIDEO_B64 = base64.b64encode(OUT_VIDEO).decode("ascii")
OUT_VIDEO_DATA = f"data:video/mp4;base64,{OUT_VIDEO_B64}"


def _png_bytes(tag: bytes) -> bytes:
    return PNG_MAGIC + tag


def _data_url(raw: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


class _FakeUpstream(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        return

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        self.server.records.append({"method": "GET", "path": self.path, "body": None})
        if path == "/v1/models":
            self._json(
                200,
                {
                    "data": [
                        {"id": "gemini-omni-video"},
                        {"id": "gemini-video"},
                        {"id": "veo-3.1-lite-i2v-4s-landscape"},
                        {"id": "veo-3.1-lite"},
                        {"id": "muse-video"},
                        {"id": "vids-video"},
                        {"id": "grok-imagine-video"},
                    ]
                },
            )
            return
        if path.startswith("/v1/videos/") and path.endswith("/content"):
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(OUT_VIDEO)))
            self.end_headers()
            self.wfile.write(OUT_VIDEO)
            return
        if path.startswith("/v1/videos/"):
            self._json(200, {"id": path.rsplit("/", 1)[-1], "status": "completed", "video_url": OUT_VIDEO_DATA, "url": OUT_VIDEO_DATA, "video": {"url": OUT_VIDEO_DATA}})
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            body = {"_raw": raw.decode("utf-8", "replace")}
        self.server.records.append({"method": "POST", "path": self.path, "body": body})
        path = self.path.split("?", 1)[0]
        if path == "/v1/chat/completions":
            content = f"[video]({OUT_VIDEO_DATA})"
            if body.get("stream"):
                payload = (
                    "data: "
                    + json.dumps({"choices": [{"delta": {"content": content}}]})
                    + "\n\ndata: [DONE]\n\n"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            self._json(200, {"choices": [{"message": {"content": content}}]})
            return
        if path == "/v1/videos":
            self._json(
                200,
                {
                    "id": "fake-vid-1",
                    "status": "completed",
                    "video_url": OUT_VIDEO_DATA,
                    "content_url": "/v1/videos/fake-vid-1/content",
                },
            )
            return
        if path == "/v1/videos/generations":
            self._json(200, {"request_id": "fake-grok-1", "id": "fake-grok-1"})
            return
        self._json(404, {"error": "unexpected upstream path"})

    def _json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class VideoFrameAssetReuseHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_dir = self.tmp / "databases"
        self.db_dir.mkdir(parents=True)
        self.db_path = self.db_dir / "v1-tasks.db"
        self.assets_dir = self.tmp / "assets"
        self.assets_dir.mkdir(parents=True)

        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), _FakeUpstream)
        self.upstream.records = []
        self.upstream_port = self.upstream.server_port
        self.upstream_thread = threading.Thread(
            target=self.upstream.serve_forever, args=(0.05,), daemon=True
        )
        self.upstream_thread.start()
        self.addCleanup(self.upstream.server_close)
        self.addCleanup(self.upstream_thread.join, 2)
        self.addCleanup(self.upstream.shutdown)

        services = [
            {"id": "aistudio2api", "name": "aistudio2api", "port": self.upstream_port},
            {"id": "muse2api", "name": "muse2api", "port": self.upstream_port},
            {"id": "grok2api", "name": "grok2api", "port": self.upstream_port},
            {"id": "vids2api", "name": "vids2api", "port": self.upstream_port},
            {"id": "flow2api", "name": "flow2api", "port": self.upstream_port},
            {"id": "gemini2api", "name": "gemini2api", "port": self.upstream_port},
        ]
        self.enterContext(patch.object(gm_app, "SERVICES", services))
        self.enterContext(patch.object(gm_app, "_get_service_api_key", return_value=FAKE_UPSTREAM_KEY))
        self.enterContext(patch.object(gm_app, "PROXY_URL", ""))
        self.enterContext(
            patch.dict(
                gm_app._SETTINGS,
                {
                    "require_v1_auth": True,
                    "v1_api_key": MASTER_KEY,
                    "proxy_url": "",
                    "v1_public_base_url": "",
                    "v1_cors_allowed_origins": [],
                },
            )
        )
        self.enterContext(patch.dict(os.environ, {"GM_MEDIA_PROXY": "", "GM_PROXY_URL": ""}, clear=False))
        self.enterContext(patch.object(model_health, "PATH", str(self.tmp / "health.json")))
        self.enterContext(patch.object(model_health, "LIFECYCLE_PATH", str(self.tmp / "lifecycle.json")))
        self.enterContext(patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path)))
        self.enterContext(patch.object(v1_gateway, "_QUEUE", TaskQueue(2)))
        fake_caps = {
            sid: {"account_count": 1, "model_account_counts": {}}
            for sid in ("aistudio2api", "muse2api", "grok2api", "vids2api", "flow2api", "gemini2api")
        }
        self.enterContext(
            patch.object(account_probe, "get_gateway_tier_capabilities", return_value=fake_caps)
        )
        self.enterContext(
            patch.object(
                account_probe,
                "_http_get_json",
                side_effect=AssertionError("video reuse HTTP tests must not probe live gateways"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "account_summary",
                side_effect=AssertionError("video reuse HTTP tests must not read real Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "probe_account",
                side_effect=AssertionError("video reuse HTTP tests must not probe Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "list_models",
                return_value=[{"id": "Web/grok-imagine-video", "desc": "fake"}],
            )
        )

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        model_catalog.invalidate_models_cache()
        v1_gateway.invalidate_model_index()
        v1_gateway._init_task_db()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        self.port = self.server.server_port
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.worker.join, 2)
        self.addCleanup(self.server.shutdown)

        allowed = {self.port, self.upstream_port}
        orig_conn = http.client.HTTPConnection

        class GuardedHTTPConnection(orig_conn):
            def __init__(self, host, port=None, timeout=None, *args, **kwargs):
                resolved_port = int(port if port is not None else 80)
                if str(host) not in ("127.0.0.1", "localhost") or resolved_port not in allowed:
                    raise AssertionError(f"blocked outbound HTTP {host}:{resolved_port}")
                super().__init__(host, port, timeout=timeout, *args, **kwargs)

        self.enterContext(patch.object(http.client, "HTTPConnection", GuardedHTTPConnection))

        self.sub = api_keys.create_key(str(self.db_path), name="studio-a", client_id="studio")
        self.other = api_keys.create_key(str(self.db_path), name="studio-b", client_id="studio")
        self.principal = api_keys.principal_for_subkey(self.sub["id"])
        self.other_principal = api_keys.principal_for_subkey(self.other["id"])

    def tearDown(self) -> None:
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()

    def _drain(self) -> None:
        deadline = time.time() + 8
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [
                    t
                    for t in v1_gateway._TASKS.values()
                    if t.get("status") in ("queued", "processing")
                ]
            if not active:
                return
            time.sleep(0.03)
        self.fail("模拟任务未在时限内结束")

    def _request(
        self,
        method: str,
        path: str,
        *,
        token: str | None = MASTER_KEY,
        headers: dict[str, str] | None = None,
        body: dict | None = None,
        timeout: float = 20,
    ):
        payload = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = dict(headers or {})
        if token:
            req_headers.setdefault("Authorization", f"Bearer {token}")
        if payload is not None:
            req_headers.setdefault("Content-Type", "application/json")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=payload, headers=req_headers)
            resp = conn.getresponse()
            raw = resp.read()
            try:
                parsed = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = raw
            return resp.status, parsed, raw
        finally:
            conn.close()

    def _save_image(self, principal: str, raw: bytes) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            _data_url(raw),
            kind="image",
            task_id="src-task",
            service="aistudio2api",
            model="gemini-omni-video",
            owner_principal=principal,
        )

    def _ref(self, asset_id: str) -> str:
        return f"/v1/assets/{asset_id}"

    def _posts(self) -> list[dict]:
        return [item for item in self.upstream.records if item.get("method") == "POST"]

    def _wait_task(self, task_id: str, token: str = MASTER_KEY) -> dict:
        deadline = time.time() + 8
        last = {}
        while time.time() < deadline:
            status, body, _raw = self._request("GET", f"/v1/videos/{task_id}", token=token)
            last = body if isinstance(body, dict) else {}
            if status == 200 and last.get("status") in ("succeeded", "failed"):
                return last
            time.sleep(0.03)
        self.fail(f"任务未完成: {last}")

    def _assert_no_dispatch(self) -> None:
        self.assertEqual(self._posts(), [])
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

    def _assert_sanitized(self, payload, *, asset_ids: list[str], raws: list[bytes]) -> None:
        dumped = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        self.assertNotIn("data:image", dumped)
        self.assertNotIn(str(self.assets_dir), dumped)
        self.assertNotIn(str(self.tmp), dumped)
        for raw in raws:
            self.assertNotIn(base64.b64encode(raw).decode("ascii"), dumped)
        for asset_id in asset_ids:
            self.assertNotIn(asset_id, dumped)

    def _extract_forwarded_images(self, record: dict) -> list[str]:
        path = str(record.get("path") or "").split("?", 1)[0]
        body = record.get("body") or {}
        if path.startswith("/v1/chat/completions"):
            if isinstance(body.get("contents"), list):
                parts = (((body.get("contents") or [{}])[0]).get("parts")) or []
                out = []
                for part in parts:
                    inline = part.get("inlineData") if isinstance(part, dict) else None
                    if isinstance(inline, dict) and inline.get("data"):
                        mime = str(inline.get("mimeType") or "image/png")
                        out.append(f"data:{mime};base64,{inline['data']}")
                return out
            content = (((body.get("messages") or [{}])[0]).get("content"))
            if isinstance(content, list):
                return [
                    str(((part.get("image_url") or {}).get("url") or ""))
                    for part in content
                    if isinstance(part, dict) and part.get("type") == "image_url"
                ]
            return []
        if path == "/v1/videos":
            if body.get("images"):
                return [str(item) for item in body.get("images") or []]
            if body.get("images_base64"):
                return [f"data:image/png;base64,{item}" for item in body.get("images_base64") or []]
            if body.get("image_base64"):
                return [f"data:image/png;base64,{body.get('image_base64')}"]
            return []
        if path == "/v1/videos/generations":
            if isinstance(body.get("image"), dict) and body["image"].get("url"):
                return [str(body["image"]["url"])]
            refs = body.get("reference_images") or []
            return [str(item.get("url") or "") for item in refs if isinstance(item, dict)]
        return []

    def _assert_request_role(self, model: str, record: dict, expected: list[str]) -> None:
        path = str(record.get("path") or "").split("?", 1)[0]
        body = record.get("body") or {}
        forwarded = self._extract_forwarded_images(record)
        self.assertEqual(forwarded, expected, record)
        if model == FLOW_I2V:
            self.assertEqual(path, "/v1/chat/completions")
            self.assertNotIn("reference_images", body)
            self.assertNotIn("ingredients", json.dumps(body))
            content = (((body.get("messages") or [{}])[0]).get("content"))
            self.assertIsInstance(content, list)
            roles = [part.get("type") for part in content if isinstance(part, dict)]
            self.assertEqual(roles[0], "text")
            self.assertEqual(roles[1:], ["image_url"] * len(expected))
            return
        if model in (CHAT_VIDEO, GEMINI_VIDEO):
            self.assertEqual(path, "/v1/chat/completions")
            self.assertNotIn("first_frame", body)
            self.assertNotIn("last_frame", body)
            return
        if model == MUSE_VIDEO:
            self.assertEqual(path, "/v1/videos")
            self.assertEqual(body.get("images"), expected)
            self.assertNotIn("first_frame", body)
            self.assertNotIn("last_frame", body)
            return
        if model == VIDS_VIDEO:
            self.assertEqual(path, "/v1/videos")
            if len(expected) == 1:
                self.assertEqual(body.get("mode"), "animate")
                self.assertTrue(body.get("image_base64"))
                self.assertNotIn("images_base64", body)
            else:
                self.assertEqual(body.get("mode"), "ingredients")
                self.assertEqual(len(body.get("images_base64") or []), len(expected))
            self.assertNotIn("last_frame", body)
            return
        if model == GROK_VIDEO:
            self.assertEqual(path, "/v1/videos/generations")
            if len(expected) == 1:
                self.assertEqual((body.get("image") or {}).get("url"), expected[0])
                self.assertNotIn("reference_images", body)
            else:
                self.assertNotIn("image", body)
                refs = body.get("reference_images") or []
                self.assertEqual([item.get("url") for item in refs], expected)
            self.assertNotIn("last_frame", body)

    def test_six_models_ordinary_refs_keep_roles_order_and_bytes(self) -> None:
        raw_a = _png_bytes(b"FRAME-A")
        raw_b = _png_bytes(b"FRAME-B")
        saved_a = self._save_image(self.principal, raw_a)
        saved_b = self._save_image(self.principal, raw_b)
        expected = [_data_url(raw_a), _data_url(raw_b)]
        for model in SIX_MODELS:
            self.upstream.records.clear()
            status, created, _raw = self._request(
                "POST",
                "/v1/videos",
                token=self.sub["api_key"],
                headers={"Idempotency-Key": f"video-images-{model}"},
                body={
                    "model": model,
                    "prompt": "reuse-images",
                    "images": [self._ref(saved_a["id"]), self._ref(saved_b["id"])],
                },
            )
            self.assertEqual(status, 200, created)
            self._assert_sanitized(created, asset_ids=[saved_a["id"], saved_b["id"]], raws=[raw_a, raw_b])
            done = self._wait_task(created["id"], token=self.sub["api_key"])
            self.assertEqual(done.get("status"), "succeeded", done)
            posts = self._posts()
            self.assertGreaterEqual(len(posts), 1, posts)
            self._assert_request_role(model, posts[0], expected)
            self.assertNotIn(self._ref(saved_a["id"]), json.dumps(posts[0]["body"]))
            self._assert_sanitized(done, asset_ids=[saved_a["id"], saved_b["id"]], raws=[raw_a, raw_b])

    def test_flow_i2v_first_last_keep_positional_order(self) -> None:
        raw_a = _png_bytes(b"FRAME-A")
        raw_b = _png_bytes(b"FRAME-B")
        saved_a = self._save_image(self.principal, raw_a)
        saved_b = self._save_image(self.principal, raw_b)
        status, created, _raw = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={
                "model": FLOW_I2V,
                "prompt": "reuse-frames",
                "first_frame": self._ref(saved_a["id"]),
                "last_frame": self._ref(saved_b["id"]),
            },
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], token=self.sub["api_key"])
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_request_role(FLOW_I2V, self._posts()[0], [_data_url(raw_a), _data_url(raw_b)])
        self.assertTrue(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-lite-i2v-4s-landscape")[
                "supported_params"
            ]["supports_first_last_frame"]
        )

        self._drain()
        self.upstream.records.clear()
        status_ba, created_ba, _raw = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={
                "model": FLOW_I2V,
                "prompt": "reuse-frames-ba",
                "first_frame": self._ref(saved_b["id"]),
                "last_frame": self._ref(saved_a["id"]),
            },
        )
        self.assertEqual(status_ba, 200, created_ba)
        done_ba = self._wait_task(created_ba["id"], token=self.sub["api_key"])
        self.assertEqual(done_ba.get("status"), "succeeded", done_ba)
        self._assert_request_role(FLOW_I2V, self._posts()[0], [_data_url(raw_b), _data_url(raw_a)])
        self.assertFalse(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-interpolation")[  # gitleaks:allow
                "supported_params"
            ]["supports_first_last_frame"]
        )
        self.assertTrue(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-interpolation-lite-landscape")[
                "supported_params"
            ]["supports_first_last_frame"]
        )

    def test_flow_i2v_cross_principal_reject_keeps_original_key(self) -> None:
        raw_a = _png_bytes(b"FRAME-A")
        raw_b = _png_bytes(b"FRAME-B")
        saved_a = self._save_image(self.principal, raw_a)
        saved_b = self._save_image(self.principal, raw_b)
        cross_status, cross, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.other["api_key"],
            headers={"Idempotency-Key": "flow-cross-key-1"},
            body={
                "model": FLOW_I2V,
                "prompt": "cross-flow",
                "first_frame": self._ref(saved_a["id"]),
                "last_frame": self._ref(saved_b["id"]),
            },
        )
        self.assertEqual(cross_status, 400, cross)
        self._assert_sanitized(cross, asset_ids=[saved_a["id"], saved_b["id"]], raws=[raw_a, raw_b])
        self._assert_no_dispatch()

        reuse_status, reuse, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "flow-cross-key-1"},
            body={
                "model": FLOW_I2V,
                "prompt": "after-cross",
                "first_frame": self._ref(saved_a["id"]),
                "last_frame": self._ref(saved_b["id"]),
            },
        )
        self.assertEqual(reuse_status, 200, reuse)
        done = self._wait_task(reuse["id"], token=self.sub["api_key"])
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_request_role(FLOW_I2V, self._posts()[0], [_data_url(raw_a), _data_url(raw_b)])

        other_replay_status, other_replay, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.other["api_key"],
            headers={"Idempotency-Key": "flow-cross-key-1"},
            body={
                "model": FLOW_I2V,
                "prompt": "after-cross",
                "first_frame": self._ref(saved_a["id"]),
                "last_frame": self._ref(saved_b["id"]),
            },
        )
        self.assertEqual(other_replay_status, 409, other_replay)
        self.assertNotIn(reuse["id"], json.dumps(other_replay, ensure_ascii=False))
        self.assertEqual(len(self._posts()), 1)

    def test_non_flow_models_require_images_not_frame_roles(self) -> None:
        status, body, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "muse-ext-frames-1"},
            body={
                "model": MUSE_VIDEO,
                "prompt": "muse-ext-frames",
                "first_frame": EXTERNAL_IMAGE,
                "last_frame": "https://cdn.example.com/refs/dog.png",
            },
        )
        self.assertEqual(status, 400, body)
        self._assert_no_dispatch()
        ok_status, ok, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "muse-ext-frames-1"},
            body={"model": MUSE_VIDEO, "prompt": "muse-ext-images", "images": [EXTERNAL_IMAGE]},
        )
        self.assertEqual(ok_status, 200, ok)
        self._wait_task(ok["id"], token=self.sub["api_key"])
        self.assertEqual(self._extract_forwarded_images(self._posts()[0]), [EXTERNAL_IMAGE])

    def test_six_models_reject_last_only_mix_conflict_and_unsupported_frames(self) -> None:
        raw_a = _png_bytes(b"FRAME-A")
        raw_b = _png_bytes(b"FRAME-B")
        raw_c = _png_bytes(b"FRAME-C")
        saved_a = self._save_image(self.principal, raw_a)
        saved_b = self._save_image(self.principal, raw_b)
        saved_c = self._save_image(self.principal, raw_c)
        ref_a = self._ref(saved_a["id"])
        ref_b = self._ref(saved_b["id"])
        ref_c = self._ref(saved_c["id"])
        for model in SIX_MODELS:
            last_status, last_body, _ = self._request(
                "POST",
                "/v1/videos",
                token=self.sub["api_key"],
                headers={"Idempotency-Key": f"last-only-{model}"},
                body={"model": model, "prompt": "last-only", "last_frame": ref_b},
            )
            self.assertEqual(last_status, 400, last_body)
            self._assert_sanitized(last_body, asset_ids=[saved_b["id"]], raws=[raw_b])
            self._assert_no_dispatch()

            mix_status, mix_body, _ = self._request(
                "POST",
                "/v1/videos",
                token=self.sub["api_key"],
                body={
                    "model": model,
                    "prompt": "mix",
                    "images": [ref_c],
                    "first_frame": ref_a,
                    "last_frame": ref_b,
                },
            )
            self.assertEqual(mix_status, 400, mix_body)
            self._assert_no_dispatch()

            conflict_status, conflict_body, _ = self._request(
                "POST",
                "/v1/videos",
                token=self.sub["api_key"],
                body={
                    "model": model,
                    "prompt": "conflict",
                    "images": [ref_b, ref_a],
                    "first_frame": ref_a,
                    "last_frame": ref_b,
                },
            )
            self.assertEqual(conflict_status, 400, conflict_body)
            self._assert_no_dispatch()

            if model != FLOW_I2V:
                role_status, role_body, _ = self._request(
                    "POST",
                    "/v1/videos",
                    token=self.sub["api_key"],
                    body={
                        "model": model,
                        "prompt": "unsupported-role",
                        "first_frame": ref_a,
                        "last_frame": ref_b,
                    },
                )
                self.assertEqual(role_status, 400, role_body)
                self._assert_no_dispatch()
                self.assertFalse(
                    model_catalog.classify_model_meta(*model.split("/", 1))["supported_params"][
                        "supports_first_last_frame"
                    ]
                )

        reuse_status, reuse_body, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": f"last-only-{FLOW_I2V}"},
            body={"model": FLOW_I2V, "prompt": "key-free", "images": [EXTERNAL_IMAGE]},
        )
        self.assertEqual(reuse_status, 200, reuse_body)
        self._wait_task(reuse_body["id"], token=self.sub["api_key"])

    def test_rejects_cross_principal_alias_t2v_source_video_and_other_entries(self) -> None:
        raw = _png_bytes(b"BOUND")
        saved = self._save_image(self.principal, raw)
        ref = self._ref(saved["id"])

        cross_status, cross, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.other["api_key"],
            body={"model": CHAT_VIDEO, "prompt": "cross", "first_frame": ref},
        )
        self.assertEqual(cross_status, 400, cross)
        self._assert_sanitized(cross, asset_ids=[saved["id"]], raws=[raw])
        self._assert_no_dispatch()

        alias_status, alias, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={"model": ALIAS_MODEL, "prompt": "alias", "images": [ref]},
        )
        self.assertEqual(alias_status, 400, alias)
        self._assert_no_dispatch()

        t2v_status, t2v, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={"model": T2V_MODEL, "prompt": "t2v", "images": [ref]},
        )
        self.assertEqual(t2v_status, 400, t2v)
        self._assert_no_dispatch()

        source_status, source, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={
                "model": CHAT_VIDEO,
                "prompt": "source",
                "first_frame": ref,
                "source_videos": [EXTERNAL_IMAGE],
            },
        )
        self.assertEqual(source_status, 400, source)
        self._assert_no_dispatch()

        chat_status, chat, _ = self._request(
            "POST",
            "/v1/chat/completions",
            token=self.sub["api_key"],
            body={
                "model": CHAT_VIDEO,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": "chat-reuse"},
                            {"type": "image_url", "image_url": {"url": ref}},
                        ],
                    }
                ],
            },
        )
        self.assertEqual(chat_status, 400, chat)
        self._assert_no_dispatch()

        audio_status, audio, _ = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.sub["api_key"],
            body={"model": "aistudio2api/gemini-omni-video", "prompt": "aud", "images": [ref]},
        )
        self.assertEqual(audio_status, 400, audio)
        self._assert_no_dispatch()

        loop_status, loop_body, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={
                "model": CHAT_VIDEO,
                "prompt": "loopback",
                "first_frame": f"http://127.0.0.1:{self.port}/v1/assets/{saved['id']}",
            },
        )
        self.assertEqual(loop_status, 400, loop_body)
        self._assert_no_dispatch()

    def test_idempotent_replay_and_external_images_still_work(self) -> None:
        raw = _png_bytes(b"REPLAY")
        saved = self._save_image(self.principal, raw)
        payload = {"model": FLOW_I2V, "prompt": "replay-video", "first_frame": self._ref(saved["id"])}
        status, created, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "video-replay-1"},
            body=payload,
        )
        self.assertEqual(status, 200, created)
        self._wait_task(created["id"], token=self.sub["api_key"])
        self.assertEqual(len(self._posts()), 1)

        replay_status, replay, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "video-replay-1"},
            body=payload,
        )
        self.assertEqual(replay_status, 200, replay)
        self.assertTrue(replay.get("replayed"))
        self.assertEqual(replay.get("id"), created["id"])
        self.assertEqual(len(self._posts()), 1)

        cross_status, cross, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.other["api_key"],
            headers={"Idempotency-Key": "video-replay-1"},
            body=payload,
        )
        self.assertEqual(cross_status, 409, cross)
        self.assertNotIn(created["id"], json.dumps(cross, ensure_ascii=False))
        self.assertEqual(len(self._posts()), 1)

        self.upstream.records.clear()
        ext_status, ext, _ = self._request(
            "POST",
            "/v1/videos",
            token=self.sub["api_key"],
            body={"model": CHAT_VIDEO, "prompt": "external", "images": [EXTERNAL_IMAGE]},
        )
        self.assertEqual(ext_status, 200, ext)
        self._wait_task(ext["id"], token=self.sub["api_key"])
        self.assertEqual(self._extract_forwarded_images(self._posts()[0]), [EXTERNAL_IMAGE])


if __name__ == "__main__":
    unittest.main()
