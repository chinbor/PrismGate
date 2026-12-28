# -*- coding: utf-8 -*-
"""独立 HTTP 验收：/v1/images/tasks 对本机规范图片短引用的受控复用。

真实 ManagerRequestHandler、临时库与合成图片；仅在最终上游传输处使用本机假网关。
不探测真实账号，不连接真实服务或公网。
"""
from __future__ import annotations

import base64
import http.client
import io
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from tests.compat import http_host as gm_app
from core import account_probe, api_keys, asset_store, grok_adapter, model_catalog, model_health, model_tester, v1_gateway
from core.task_queue import TaskQueue

MASTER_KEY = "test-image-reuse-master-key"
FAKE_UPSTREAM_KEY = "fake-upstream-key-not-real"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
CHAT_MODEL = "aistudio2api/gemini-3.5-pro-image"
OPENAI_MODEL = "muse2api/muse-image"
GROK_MODEL = "grok2api/Web/grok-imagine-image-2.0"
VIDS_MODEL = "vids2api/vids-image"
FLOW_MODEL = "flow2api/gemini-nano-banana-3"
ALIAS_MODEL = "auto/image-best"
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 20 * 1024 * 1024

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
OUT_PNG = PNG_MAGIC + b"REUSE-OUT"
OUT_B64 = base64.b64encode(OUT_PNG).decode("ascii")
OUT_DATA_URL = f"data:image/png;base64,{OUT_B64}"


def _png_bytes(tag: bytes, size: int | None = None) -> bytes:
    raw = PNG_MAGIC + tag
    if size is None:
        return raw
    if size < len(raw):
        raise ValueError("size too small")
    return raw + (b"\x00" * (size - len(raw)))


def _data_url(raw: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


def _synth_image(fmt: str, color: tuple[int, int, int]) -> tuple[bytes, str]:
    mime = {"JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif", "PNG": "image/png"}[fmt]
    image = Image.new("RGB", (8, 8), color)
    if fmt == "GIF":
        image = image.convert("P")
    buf = io.BytesIO()
    image.save(buf, format=fmt)
    raw = buf.getvalue()
    sniffed = asset_store.sniff_image_mime(raw)
    if sniffed != mime:
        raise AssertionError(f"synthetic {fmt} sniffed as {sniffed}")
    return raw, mime


class _FakeUpstream(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        return

    def do_GET(self) -> None:
        self.server.records.append({"method": "GET", "path": self.path, "body": None})
        if self.path.split("?", 1)[0] == "/v1/models":
            self._json(
                200,
                {
                    "data": [
                        {"id": "gemini-3.5-pro-image"},
                        {"id": "gemini-nano-banana-3"},
                        {"id": "gemini-3.1-flash-image"},
                        {"id": "nano-banana-3"},
                        {"id": "muse-image"},
                        {"id": "muse-image-2.0"},
                        {"id": "vids-image"},
                        {"id": "gemini-omni-video"},
                        {"id": "grok-imagine-image-2.0"},
                    ]
                },
            )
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
            if body.get("stream"):
                payload = (
                    "data: "
                    + json.dumps({"choices": [{"delta": {"content": f"![image]({OUT_DATA_URL})"}}]})
                    + "\n\ndata: [DONE]\n\n"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            self._json(200, {"choices": [{"message": {"content": f"![image]({OUT_DATA_URL})"}}]})
            return
        if path in ("/v1/images/generations", "/v1/images/edits"):
            self._json(200, {"data": [{"b64_json": OUT_B64}]})
            return
        if path.startswith("/v1beta/models/") and path.endswith(":generateContent"):
            self._json(
                200,
                {
                    "candidates": [
                        {
                            "content": {
                                "parts": [{"inlineData": {"mimeType": "image/png", "data": OUT_B64}}]
                            }
                        }
                    ]
                },
            )
            return
        self._json(404, {"error": "unexpected upstream path"})

    def _json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class ImageAssetReuseHttpTests(unittest.TestCase):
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
                side_effect=AssertionError("reuse HTTP tests must not probe live gateways"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "account_summary",
                side_effect=AssertionError("reuse HTTP tests must not read real Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "probe_account",
                side_effect=AssertionError("reuse HTTP tests must not probe Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "list_models",
                return_value=[{"id": "Web/grok-imagine-image-2.0", "desc": "fake"}],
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
        self.master_principal = api_keys.principal_for_master()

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
            parsed: dict | bytes
            try:
                parsed = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = raw
            return resp.status, parsed, raw
        finally:
            conn.close()

    def _save_image(
        self,
        principal: str,
        raw: bytes,
        *,
        kind: str = "image",
        mime: str = "image/png",
    ) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            _data_url(raw, mime) if kind == "image" else "data:video/mp4;base64," + base64.b64encode(raw).decode("ascii"),
            kind=kind,
            task_id="src-task",
            service="aistudio2api",
            model="gemini-3.5-pro-image",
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
            status, body, _raw = self._request("GET", f"/v1/images/tasks/{task_id}", token=token)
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
            self.assertNotIn(raw[8:24].decode("latin-1", "replace"), dumped)
        for asset_id in asset_ids:
            self.assertNotIn(asset_id, dumped)

    def _extract_protocol_images(self, record: dict) -> list[str]:
        path = str(record.get("path") or "")
        body = record.get("body") or {}
        if path.startswith("/v1/chat/completions"):
            content = (((body.get("messages") or [{}])[0]).get("content"))
            if isinstance(content, list):
                return [
                    str(((part.get("image_url") or {}).get("url") or ""))
                    for part in content
                    if isinstance(part, dict) and part.get("type") == "image_url"
                ]
            return []
        if path.startswith("/v1/images/generations"):
            return [str(item) for item in (body.get("images") or [])]
        if path.startswith("/v1/images/edits"):
            images = body.get("images") or []
            out = []
            for item in images:
                if isinstance(item, dict):
                    out.append(str(item.get("url") or ""))
                else:
                    out.append(str(item))
            return out
        if ":generateContent" in path:
            parts = ((((body.get("contents") or [{}])[0]).get("parts")) or [])
            out = []
            for part in parts:
                inline = part.get("inlineData") if isinstance(part, dict) else None
                if isinstance(inline, dict) and inline.get("data"):
                    mime = str(inline.get("mimeType") or "image/jpeg")
                    out.append(f"data:{mime};base64,{inline['data']}")
            return out
        return []

    def test_supported_protocols_forward_original_bytes_without_dropping(self) -> None:
        raw_a = _png_bytes(b"REUSE-A")
        raw_b = _png_bytes(b"REUSE-B")
        saved_a = self._save_image(self.principal, raw_a)
        saved_b = self._save_image(self.principal, raw_b)
        cases = (
            (CHAT_MODEL, "/v1/chat/completions"),
            (OPENAI_MODEL, "/v1/images/generations"),
            (GROK_MODEL, "/v1/images/edits"),
            (FLOW_MODEL, "/v1/chat/completions"),
        )
        for model, expected_path in cases:
            self.upstream.records.clear()
            status, created, raw = self._request(
                "POST",
                "/v1/images/tasks",
                token=self.sub["api_key"],
                headers={"Idempotency-Key": f"reuse-{model}"},
                body={
                    "model": model,
                    "prompt": "reuse-two",
                    "images": [self._ref(saved_a["id"]), self._ref(saved_b["id"])],
                },
            )
            self.assertEqual(status, 200, created)
            self._assert_sanitized(created, asset_ids=[saved_a["id"], saved_b["id"]], raws=[raw_a, raw_b])
            done = self._wait_task(created["id"], token=self.sub["api_key"])
            self.assertEqual(done.get("status"), "succeeded", done)
            posts = self._posts()
            self.assertEqual(len(posts), 1, posts)
            self.assertEqual(posts[0]["path"].split("?", 1)[0], expected_path)
            forwarded = self._extract_protocol_images(posts[0])
            self.assertEqual(forwarded, [_data_url(raw_a), _data_url(raw_b)], posts[0])
            self.assertNotIn(self._ref(saved_a["id"]), json.dumps(posts[0]["body"]))
            self.assertNotIn(base64.b64encode(raw_a).decode("ascii"), json.dumps(done, ensure_ascii=False))
            self.assertNotIn(base64.b64encode(raw_b).decode("ascii"), json.dumps(done, ensure_ascii=False))
            self.assertNotIn(saved_a["id"], json.dumps(done, ensure_ascii=False))
            self.assertNotIn(saved_b["id"], json.dumps(done, ensure_ascii=False))

        gemini_meta = model_catalog.classify_model_meta("gemini2api", "gemini-3.5-pro-image")
        self.assertEqual((gemini_meta.get("protocols") or [None])[0], "chat_completions")
        flow_meta = model_catalog.classify_model_meta("flow2api", "gemini-nano-banana-3")
        self.assertEqual((flow_meta.get("protocols") or [None])[0], "chat_completions")
        self.assertIn("gemini_native", flow_meta.get("protocols") or [])

    def test_master_owned_asset_reuses_on_http(self) -> None:
        raw = _png_bytes(b"MASTER-OWNED")
        saved = self._save_image(self.master_principal, raw)
        status, created, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=MASTER_KEY,
            body={"model": CHAT_MODEL, "prompt": "master-reuse", "image": self._ref(saved["id"])},
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"])
        self.assertEqual(done.get("status"), "succeeded", done)
        forwarded = self._extract_protocol_images(self._posts()[0])
        self.assertEqual(forwarded, [_data_url(raw)])

    def test_snapshot_history_and_errors_omit_local_paths_and_bytes(self) -> None:
        raw = _png_bytes(b"SNAP-BYTES")
        saved = self._save_image(self.principal, raw)
        status, created, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "snap", "images": [self._ref(saved["id"])]},
        )
        self.assertEqual(status, 200, created)
        self._wait_task(created["id"], token=self.sub["api_key"])

        stored = v1_gateway._lookup_task(created["id"])
        snap = stored.get("request_snapshot") or {}
        self._assert_sanitized(snap, asset_ids=[], raws=[raw])
        self.assertNotIn(self._ref(saved["id"]), json.dumps(snap.get("params") or {}, ensure_ascii=False))
        self.assertFalse(snap.get("replayable"))

        hist_status, hist, hist_raw = self._request(
            "GET",
            f"/api/v1-gateway/history/{created['id']}",
            token=None,
            headers={"Host": f"127.0.0.1:{self.port}"},
        )
        self.assertEqual(hist_status, 200, hist)
        preview = ((hist.get("task") or {}).get("retry_preview") or {})
        self.assertFalse(preview.get("can_retry"))
        self.assertIsNone(preview.get("payload"))
        preview_dump = json.dumps(preview, ensure_ascii=False)
        snap_dump = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn("data:image", snap_dump)
        self.assertNotIn(base64.b64encode(raw).decode("ascii"), snap_dump)
        self.assertNotIn(str(self.assets_dir), snap_dump)
        self.assertNotIn(str(self.assets_dir), preview_dump)
        self.assertNotIn(base64.b64encode(raw).decode("ascii"), preview_dump)
        self.assertNotIn(self._ref(saved["id"]), preview_dump)
        self.assertNotIn(saved["id"], preview_dump)
        self.assertNotIn(base64.b64encode(raw).decode("ascii"), hist_raw.decode("utf-8", "replace"))
        self.assertNotIn(str(self.assets_dir), hist_raw.decode("utf-8", "replace"))

        missing = self._save_image(self.principal, _png_bytes(b"GONE"))
        (self.assets_dir / missing["file_name"]).unlink()
        bad_status, bad, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "missing", "images": [self._ref(missing["id"])]},
        )
        self.assertEqual(bad_status, 400, bad)
        self._assert_sanitized(bad, asset_ids=[missing["id"]], raws=[_png_bytes(b"GONE")])
        self.assertIn("重新选择素材", json.dumps(bad, ensure_ascii=False))

    def test_cross_key_anonymous_revoked_missing_limits_and_mixed_do_not_dispatch(self) -> None:
        raw = _png_bytes(b"GUARD")
        owned = self._save_image(self.principal, raw)
        ref = self._ref(owned["id"])

        cross_status, cross, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.other["api_key"],
            body={"model": CHAT_MODEL, "prompt": "cross", "images": [ref]},
        )
        self.assertEqual(cross_status, 400, cross)
        self._assert_sanitized(cross, asset_ids=[owned["id"]], raws=[raw])
        self._assert_no_dispatch()

        anon_status, anon, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=None,
            body={"model": CHAT_MODEL, "prompt": "anon-auth", "images": [ref]},
        )
        self.assertEqual(anon_status, 401, anon)
        self._assert_no_dispatch()

        with patch.dict(gm_app._SETTINGS, {"require_v1_auth": False}):
            open_status, opened, _ = self._request(
                "POST",
                "/v1/images/tasks",
                token=None,
                body={"model": CHAT_MODEL, "prompt": "anon-open", "images": [ref]},
            )
        self.assertEqual(open_status, 400, opened)
        self._assert_sanitized(opened, asset_ids=[owned["id"]], raws=[raw])
        self._assert_no_dispatch()

        revoked = api_keys.create_key(str(self.db_path), name="revoked", client_id="studio-a")
        revoked_asset = self._save_image(api_keys.principal_for_subkey(revoked["id"]), raw)
        self.assertTrue(api_keys.revoke_key(str(self.db_path), revoked["id"]))
        rev_status, rev_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=revoked["api_key"],
            body={
                "model": CHAT_MODEL,
                "prompt": "revoked",
                "images": [self._ref(revoked_asset["id"])],
            },
        )
        self.assertEqual(rev_status, 401, rev_body)
        self._assert_no_dispatch()

        unbound = self._save_image("", raw)
        unbound_status, unbound_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "unbound", "images": [self._ref(unbound["id"])]},
        )
        self.assertEqual(unbound_status, 400, unbound_body)
        self._assert_no_dispatch()

        expired = self._save_image(self.principal, raw)
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "UPDATE generated_assets SET expires_at=? WHERE id=?",
                (time.time() - 5, expired["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        exp_status, exp_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "expired", "images": [self._ref(expired["id"])]},
        )
        self.assertEqual(exp_status, 400, exp_body)
        self._assert_no_dispatch()

        video = asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            "data:video/mp4;base64," + base64.b64encode(b"not-an-image").decode("ascii"),
            kind="video",
            task_id="src-video",
            service="aistudio2api",
            model="gemini-3.5-pro-image",
            owner_principal=self.principal,
        )
        vid_status, vid_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "video-kind", "images": [self._ref(video["id"])]},
        )
        self.assertEqual(vid_status, 400, vid_body)
        self._assert_no_dispatch()

        mixed_status, mixed, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "mixed", "images": [ref, EXTERNAL_IMAGE]},
        )
        self.assertEqual(mixed_status, 400, mixed)
        self._assert_sanitized(mixed, asset_ids=[owned["id"]], raws=[raw])
        self._assert_no_dispatch()

        too_big = self._save_image(self.principal, _png_bytes(b"BIG", MAX_IMAGE_BYTES + 1))
        big_status, big_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "too-big", "images": [self._ref(too_big["id"])]},
            timeout=30,
        )
        self.assertEqual(big_status, 400, big_body)
        self._assert_sanitized(big_body, asset_ids=[too_big["id"]], raws=[])
        self._assert_no_dispatch()

        chunk = (MAX_TOTAL_BYTES // 3) + 1
        self.assertLessEqual(chunk, MAX_IMAGE_BYTES)
        parts = [
            self._save_image(self.principal, _png_bytes(f"T{i}".encode("ascii"), chunk))
            for i in range(3)
        ]
        total_status, total_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={
                "model": CHAT_MODEL,
                "prompt": "too-total",
                "images": [self._ref(item["id"]) for item in parts],
            },
            timeout=30,
        )
        self.assertEqual(total_status, 400, total_body)
        self._assert_no_dispatch()

        self.upstream.records.clear()
        ok_status, ok_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "still-ok", "images": [ref]},
        )
        self.assertEqual(ok_status, 200, ok_body)
        self._wait_task(ok_body["id"], token=self.sub["api_key"])
        self.assertEqual(len(self._posts()), 1)

        exact_a = self._save_image(self.principal, _png_bytes(b"LIM-A", MAX_IMAGE_BYTES))
        exact_b = self._save_image(self.principal, _png_bytes(b"LIM-B", MAX_IMAGE_BYTES))
        self.upstream.records.clear()
        limit_status, limit_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={
                "model": OPENAI_MODEL,
                "prompt": "exact-limit",
                "images": [self._ref(exact_a["id"]), self._ref(exact_b["id"])],
            },
            timeout=40,
        )
        self.assertEqual(limit_status, 200, limit_body)
        self._wait_task(limit_body["id"], token=self.sub["api_key"])
        forwarded = self._extract_protocol_images(self._posts()[0])
        self.assertEqual(len(forwarded), 2)
        self.assertEqual(forwarded[0], _data_url(_png_bytes(b"LIM-A", MAX_IMAGE_BYTES)))
        self.assertEqual(forwarded[1], _data_url(_png_bytes(b"LIM-B", MAX_IMAGE_BYTES)))

        posts_before_upper = len(self._posts())
        upper = "/v1/assets/" + owned["id"].upper()
        up_status, up_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "upper-hex", "images": [upper]},
        )
        self.assertEqual(up_status, 400, up_body)
        self.assertEqual(len(self._posts()), posts_before_upper)

    def test_replay_after_delete_does_not_regenerate(self) -> None:
        raw = _png_bytes(b"REPLAY")
        saved = self._save_image(self.principal, raw)
        payload = {"model": CHAT_MODEL, "prompt": "replay-keep", "images": [self._ref(saved["id"])]}
        first_status, first, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "replay-http-1"},
            body=payload,
        )
        self.assertEqual(first_status, 200, first)
        self._wait_task(first["id"], token=self.sub["api_key"])
        self.assertEqual(len(self._posts()), 1)

        (self.assets_dir / saved["file_name"]).unlink()
        replay_status, replay, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "replay-http-1"},
            body=payload,
        )
        self.assertEqual(replay_status, 200, replay)
        self.assertTrue(replay.get("replayed"))
        self.assertEqual(replay.get("id"), first["id"])
        self.assertEqual(len(self._posts()), 1)

        saved2 = self._save_image(self.principal, raw)
        payload2 = {"model": CHAT_MODEL, "prompt": "replay-owner", "images": [self._ref(saved2["id"])]}
        second_status, second, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "replay-http-2"},
            body=payload2,
        )
        self.assertEqual(second_status, 200, second)
        self._wait_task(second["id"], token=self.sub["api_key"])
        self.assertEqual(len(self._posts()), 2)
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "UPDATE generated_assets SET owner_principal=? WHERE id=?",
                (self.other_principal, saved2["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        owner_status, owner_replay, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            headers={"Idempotency-Key": "replay-http-2"},
            body=payload2,
        )
        self.assertEqual(owner_status, 200, owner_replay)
        self.assertTrue(owner_replay.get("replayed"))
        self.assertEqual(len(self._posts()), 2)

        cross_status, cross, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.other["api_key"],
            headers={"Idempotency-Key": "replay-http-2"},
            body=payload2,
        )
        self.assertEqual(cross_status, 409, cross)
        self.assertNotIn(second["id"], json.dumps(cross, ensure_ascii=False))
        self.assertEqual(len(self._posts()), 2)

    def test_other_entries_noncanonical_unsupported_and_shared_read(self) -> None:
        raw = _png_bytes(b"SHARED")
        saved = self._save_image(self.principal, raw)
        ref = self._ref(saved["id"])

        read_status, _parsed, read_raw = self._request(
            "GET",
            f"/v1/assets/{saved['id']}",
            token=self.other["api_key"],
        )
        self.assertEqual(read_status, 200)
        self.assertEqual(read_raw, raw)
        legacy_status, _legacy, legacy_raw = self._request(
            "GET",
            f"/api/v1-gateway/assets/{saved['id']}",
            token=self.other["api_key"],
        )
        self.assertEqual(legacy_status, 200)
        self.assertEqual(legacy_raw, raw)

        blocked_refs = (
            f"http://127.0.0.1:{self.port}/v1/assets/{saved['id']}",
            f"/api/v1-gateway/assets/{saved['id']}",
            f"/v1/assets/{saved['id']}?download=1",
            f"/v1/assets/../assets/{saved['id']}",
        )
        for blocked in blocked_refs:
            status, body, _ = self._request(
                "POST",
                "/v1/images/tasks",
                token=self.sub["api_key"],
                body={"model": CHAT_MODEL, "prompt": "blocked", "images": [blocked]},
            )
            self.assertEqual(status, 400, body)
            self.assertNotIn(saved["id"], json.dumps(body, ensure_ascii=False))
        self._assert_no_dispatch()

        sync_status, sync_body, _ = self._request(
            "POST",
            "/v1/images/generations",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "sync", "images": [ref]},
        )
        self.assertEqual(sync_status, 400, sync_body)
        self._assert_no_dispatch()

        chat_status, chat_body, _ = self._request(
            "POST",
            "/v1/chat/completions",
            token=self.sub["api_key"],
            body={
                "model": CHAT_MODEL,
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
        self.assertEqual(chat_status, 400, chat_body)
        self._assert_no_dispatch()

        vids_status, vids_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": VIDS_MODEL, "prompt": "vids", "images": [ref]},
        )
        self.assertEqual(vids_status, 400, vids_body)
        self._assert_no_dispatch()

        alias_status, alias_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": ALIAS_MODEL, "prompt": "alias", "images": [ref]},
        )
        self.assertEqual(alias_status, 400, alias_body)
        self._assert_no_dispatch()

        ext_status, ext_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "external", "images": [EXTERNAL_IMAGE]},
        )
        self.assertEqual(ext_status, 200, ext_body)
        self._wait_task(ext_body["id"], token=self.sub["api_key"])
        forwarded = self._extract_protocol_images(self._posts()[-1])
        self.assertEqual(forwarded, [EXTERNAL_IMAGE])

    def test_jpeg_webp_gif_reuse_keeps_original_bytes_and_mime(self) -> None:
        samples = (
            _synth_image("JPEG", (200, 10, 10)),
            _synth_image("WEBP", (10, 200, 10)),
            _synth_image("GIF", (10, 10, 200)),
        )
        for raw, mime in samples:
            saved = self._save_image(self.principal, raw, mime=mime)
            self.assertEqual(saved.get("mime_type"), mime)
            self.upstream.records.clear()
            status, created, _ = self._request(
                "POST",
                "/v1/images/tasks",
                token=self.sub["api_key"],
                body={
                    "model": CHAT_MODEL,
                    "prompt": f"reuse-{mime}",
                    "images": [self._ref(saved["id"])],
                },
            )
            self.assertEqual(status, 200, created)
            done = self._wait_task(created["id"], token=self.sub["api_key"])
            self.assertEqual(done.get("status"), "succeeded", done)
            posts = self._posts()
            self.assertEqual(len(posts), 1, posts)
            forwarded = self._extract_protocol_images(posts[0])
            self.assertEqual(forwarded, [_data_url(raw, mime)], posts[0])
            decoded = base64.b64decode(forwarded[0].split(";base64,", 1)[1])
            self.assertEqual(decoded, raw)
            self.assertEqual(asset_store.sniff_image_mime(decoded), mime)

        png_raw = _png_bytes(b"PNG-OK")
        png_saved = self._save_image(self.principal, png_raw)
        mismatch = self._save_image(self.principal, samples[0][0], mime="image/png")
        posts_before_mismatch = len(self._posts())
        bad_status, bad_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "mime-mismatch", "images": [self._ref(mismatch["id"])]},
        )
        self.assertEqual(bad_status, 400, bad_body)
        self.assertEqual(len(self._posts()), posts_before_mismatch)
        self.upstream.records.clear()
        ok_status, ok_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "png-still", "images": [self._ref(png_saved["id"])]},
        )
        self.assertEqual(ok_status, 200, ok_body)
        self._wait_task(ok_body["id"], token=self.sub["api_key"])
        self.assertEqual(self._extract_protocol_images(self._posts()[0]), [_data_url(png_raw)])

    def test_concurrent_same_idempotency_key_dispatches_once(self) -> None:
        raw = _png_bytes(b"CONCUR")
        saved = self._save_image(self.principal, raw)
        payload = {"model": CHAT_MODEL, "prompt": "concurrent-reuse", "images": [self._ref(saved["id"])]}
        barrier = threading.Barrier(2)
        results: list[tuple[int, dict]] = []
        errors: list[BaseException] = []

        def _worker() -> None:
            try:
                barrier.wait(timeout=5)
                status, body, _ = self._request(
                    "POST",
                    "/v1/images/tasks",
                    token=self.sub["api_key"],
                    headers={"Idempotency-Key": "concurrent-reuse-1"},
                    body=payload,
                )
                results.append((status, body if isinstance(body, dict) else {"_raw": body}))
            except BaseException as exc:  # noqa: BLE001 - collect worker failures for the main thread
                errors.append(exc)

        workers = [threading.Thread(target=_worker) for _ in range(2)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=15)
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 2, results)
        self.assertTrue(all(status == 200 for status, _body in results), results)
        ids = {body.get("id") for _status, body in results}
        self.assertEqual(len(ids), 1, results)
        self.assertTrue(any(body.get("replayed") for _status, body in results), results)
        task_id = next(iter(ids))
        done = self._wait_task(str(task_id), token=self.sub["api_key"])
        self.assertEqual(done.get("status"), "succeeded", done)
        self.assertEqual(len(self._posts()), 1, self._posts())
        self.assertEqual(self._extract_protocol_images(self._posts()[0]), [_data_url(raw)])
        with v1_gateway._TASK_LOCK:
            self.assertEqual(len(v1_gateway._TASKS), 1)

    def test_reference_image_alias_does_not_drop_local_ref_and_dispatch(self) -> None:
        raw = _png_bytes(b"REF-ALIAS")
        saved = self._save_image(self.principal, raw)
        ref = self._ref(saved["id"])
        supported_aliases = ("images", "image")
        self.assertNotIn("reference_image", supported_aliases)

        status, body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={"model": CHAT_MODEL, "prompt": "reference-image-only", "reference_image": ref},
        )
        dispatched = self._posts()
        if status == 200:
            self._wait_task(body["id"], token=self.sub["api_key"])
            forwarded = self._extract_protocol_images(self._posts()[0]) if self._posts() else []
            self.assertEqual(
                forwarded,
                [_data_url(raw)],
                {
                    "defect": "reference_image local ref was ignored and the task still dispatched",
                    "status": status,
                    "body": body,
                    "upstream": self._posts(),
                },
            )
        else:
            self.assertEqual(status, 400, body)
            self.assertEqual(dispatched, [])
            with v1_gateway._TASK_LOCK:
                self.assertEqual(v1_gateway._TASKS, {})
            self._assert_sanitized(body, asset_ids=[saved["id"]], raws=[raw])

        self.upstream.records.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        mixed_status, mixed_body, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={
                "model": CHAT_MODEL,
                "prompt": "images-plus-reference-image",
                "images": [EXTERNAL_IMAGE],
                "reference_image": ref,
            },
        )
        if mixed_status == 200:
            self._wait_task(mixed_body["id"], token=self.sub["api_key"])
            forwarded = self._extract_protocol_images(self._posts()[0]) if self._posts() else []
            self.assertIn(
                _data_url(raw),
                forwarded,
                {
                    "defect": "local reference_image was dropped while external images still dispatched",
                    "status": mixed_status,
                    "body": mixed_body,
                    "upstream": self._posts(),
                },
            )
        else:
            self.assertEqual(mixed_status, 400, mixed_body)
            self.assertEqual(self._posts(), [])

    def test_gemini_native_http_path_absent_adapter_serialization_keeps_bytes(self) -> None:
        raw_png = _png_bytes(b"NATIVE-PNG")
        jpeg_raw, jpeg_mime = _synth_image("JPEG", (90, 40, 10))
        saved_png = self._save_image(self.principal, raw_png)
        saved_jpeg = self._save_image(self.principal, jpeg_raw, mime=jpeg_mime)

        self.upstream.records.clear()
        status, created, _ = self._request(
            "POST",
            "/v1/images/tasks",
            token=self.sub["api_key"],
            body={
                "model": FLOW_MODEL,
                "prompt": "http-auto-protocol",
                "images": [self._ref(saved_png["id"]), self._ref(saved_jpeg["id"])],
            },
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], token=self.sub["api_key"])
        self.assertEqual(done.get("status"), "succeeded", done)
        http_posts = self._posts()
        self.assertEqual(len(http_posts), 1, http_posts)
        self.assertEqual(http_posts[0]["path"].split("?", 1)[0], "/v1/chat/completions")
        self.assertFalse(any(":generateContent" in str(item.get("path") or "") for item in http_posts))
        self.assertEqual(
            self._extract_protocol_images(http_posts[0]),
            [_data_url(raw_png), _data_url(jpeg_raw, jpeg_mime)],
        )

        flow_meta = model_catalog.classify_model_meta("flow2api", "gemini-nano-banana-3")
        self.assertEqual((flow_meta.get("protocols") or [None])[0], "chat_completions")
        self.assertIn("gemini_native", flow_meta.get("protocols") or [])
        aistudio_meta = model_catalog.classify_model_meta("aistudio2api", "gemini-3.5-pro-image")
        self.assertNotIn("gemini_native", aistudio_meta.get("protocols") or [])

        # Adapter-only coverage: /v1/images/tasks never selects gemini_native under protocol=auto.
        # This calls the real model_tester serializer with an explicit protocol; it is not HTTP reuse.
        self.upstream.records.clear()
        adapter = model_tester.run_model_test(
            {
                "service_id": "flow2api",
                "model": "gemini-nano-banana-3",
                "prompt": "native-serialize",
                "images": [_data_url(raw_png), _data_url(jpeg_raw, jpeg_mime)],
                "protocol": "gemini_native",
            },
            gm_app.SERVICES,
            lambda _sid: FAKE_UPSTREAM_KEY,
        )
        self.assertTrue(adapter.get("ok"), adapter)
        native_posts = self._posts()
        self.assertEqual(len(native_posts), 1, native_posts)
        self.assertTrue(str(native_posts[0]["path"]).endswith(":generateContent"), native_posts[0])
        forwarded = self._extract_protocol_images(native_posts[0])
        self.assertEqual(forwarded, [_data_url(raw_png), _data_url(jpeg_raw, jpeg_mime)])
        self.assertEqual(base64.b64decode(forwarded[0].split(";base64,", 1)[1]), raw_png)
        self.assertEqual(base64.b64decode(forwarded[1].split(";base64,", 1)[1]), jpeg_raw)
        parts = ((((native_posts[0]["body"].get("contents") or [{}])[0]).get("parts")) or [])
        inline = [part.get("inlineData") for part in parts if isinstance(part, dict) and part.get("inlineData")]
        self.assertEqual([item.get("mimeType") for item in inline], ["image/png", "image/jpeg"])


if __name__ == "__main__":
    unittest.main()
