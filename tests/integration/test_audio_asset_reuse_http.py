# -*- coding: utf-8 -*-
"""独立 HTTP 验收：显式 Colab 入口对本机规范音频短引用的受控复用。

真实 ManagerRequestHandler、临时库与合成音频/人像；仅在 Colab 最终
run_script 执行层使用假客户端。不探测真实账号，不连接真实服务、公网或 Colab。
"""
from __future__ import annotations

import base64
import http.client
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tests.compat import http_host as gm_app
from core import (
    account_probe,
    api_keys,
    asset_store,
    colab_studio,
    colab_voice_clone,
    grok_adapter,
    model_catalog,
    model_health,
    v1_gateway,
    v1_task_store,
)
from core.task_queue import TaskQueue

MASTER_KEY = "test-audio-reuse-master-key"
FAKE_UPSTREAM_KEY = "fake-upstream-key-not-real"
EXTERNAL_AUDIO = "https://cdn.example.com/refs/voice.wav"
STEM_MODEL = "colab/stem-split"
CLONE_MODEL = "colab/voice-clone"
SONIC_MODEL = "colab/talking-sonic"
H3_MODEL = "colab/talking-minimax-h3"
KOKORO_MODEL = "colab/kokoro-tts"
ALIAS_TTS = "auto/tts-best"
ALIAS_CLONE = "auto/voice-clone"
ALIAS_VIDEO = "auto/video-best"
COMMERCIAL_VIDEO = "muse2api/muse-video"
COMMERCIAL_MUSIC = "flowmusic2api/lyria-4"

WAV_BYTES = b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"fmt " + b"AUD0" + b"\x00" * 20
OTHER_WAV_BYTES = b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"fmt " + b"AUD1" + b"\x11" * 20
MP3_BYTES = b"ID3" + b"\x03\x00\x00\x00\x00\x00\x00" + b"\xff\xfb" + b"MP3X" + b"\x00" * 12
OGG_BYTES = b"OggS" + b"OGG0" + b"\x00" * 24
FLAC_BYTES = b"fLaC" + b"FLAC" + b"\x00" * 24
PNG_BYTES = b"\x89PNG\r\n\x1a\nPORTRAIT-AUDIO-REUSE"
OUT_WAV = b"RIFF" + b"WAVEfmt " + b"\x01" * 256
OUT_MP4 = b"FAKE-MP4-AUDIO-REUSE"
OUT_MP4_B64 = base64.b64encode(OUT_MP4).decode("ascii")


def _data_url(mime: str, raw: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


WAV_DATA = _data_url("audio/wav", WAV_BYTES)
PNG_DATA = _data_url("image/png", PNG_BYTES)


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
                        {"id": "muse-video"},
                        {"id": "lyria-4"},
                        {"id": "gemini-omni-video"},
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
        self._json(500, {"error": "commercial upstream must not be dispatched in audio reuse tests"})

    def _json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class _FakeColabClient:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def run_script(self, script_code: str, gpu: str = "", timeout: float = 180.0, email: str = "", **kwargs):
        self.calls.append(
            {
                "script": script_code,
                "gpu": gpu,
                "timeout": timeout,
                "email": email,
                "kwargs": dict(kwargs),
            }
        )
        studio_payload = {
            "vocals_b64": _b64(OUT_WAV),
            "no_vocals_b64": _b64(OUT_WAV),
            "video_b64": OUT_MP4_B64,
            "mime": "audio/wav",
            "engine": "fake",
        }
        output = (
            f"{colab_studio._MARKER_START}{json.dumps(studio_payload, ensure_ascii=False)}{colab_studio._MARKER_END}"
            f"{colab_voice_clone._MARKER_START}{_b64(OUT_WAV)}{colab_voice_clone._MARKER_END}"
        )
        return {"ok": True, "output": output, "gpu_used": gpu or "T4"}


class AudioAssetReuseHttpTests(unittest.TestCase):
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
            {"id": "muse2api", "name": "muse2api", "port": self.upstream_port},
            {"id": "flowmusic2api", "name": "flowmusic2api", "port": self.upstream_port},
            {"id": "aistudio2api", "name": "aistudio2api", "port": self.upstream_port},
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
            for sid in ("muse2api", "flowmusic2api", "aistudio2api")
        }
        self.enterContext(patch.object(account_probe, "get_gateway_tier_capabilities", return_value=fake_caps))
        self.enterContext(
            patch.object(
                account_probe,
                "_http_get_json",
                side_effect=AssertionError("audio reuse HTTP tests must not probe live gateways"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "account_summary",
                side_effect=AssertionError("audio reuse HTTP tests must not read real Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(
                grok_adapter,
                "probe_account",
                side_effect=AssertionError("audio reuse HTTP tests must not probe Grok accounts"),
            )
        )
        self.enterContext(
            patch.object(grok_adapter, "list_models", return_value=[]),
        )

        def _blocked_urlopen(req, timeout=None, *args, **kwargs):
            url = req.full_url if hasattr(req, "full_url") else str(req)
            if url == EXTERNAL_AUDIO:
                class _Resp:
                    def read(self, _n=-1):
                        return WAV_BYTES

                    def __enter__(self):
                        return self

                    def __exit__(self, *_exc):
                        return False

                return _Resp()
            raise AssertionError(f"blocked outbound URL {url}")

        self.enterContext(patch.object(urllib.request, "urlopen", side_effect=_blocked_urlopen))
        self.enterContext(patch.object(colab_studio.urllib.request, "urlopen", side_effect=_blocked_urlopen))

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        model_catalog.invalidate_models_cache()
        v1_gateway.invalidate_model_index()
        v1_gateway._init_task_db()

        self.fake_colab = _FakeColabClient()
        colab_studio.set_colab_client(self.fake_colab)
        colab_voice_clone.set_colab_client(self.fake_colab)
        self.addCleanup(colab_studio.set_colab_client, None)
        self.addCleanup(colab_voice_clone.set_colab_client, None)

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
        self.other = api_keys.create_key(str(self.db_path), name="studio-b", client_id="other")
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

    def _save_audio(
        self,
        principal: str,
        raw: bytes = WAV_BYTES,
        *,
        kind: str = "audio",
        mime: str = "audio/wav",
    ) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            _data_url(mime, raw),
            kind=kind,
            task_id="src-audio",
            service="colab",
            model=STEM_MODEL,
            owner_principal=principal,
        )

    def _save_image(self, principal: str, raw: bytes = PNG_BYTES) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            PNG_DATA if raw == PNG_BYTES else _data_url("image/png", raw),
            kind="image",
            task_id="src-image",
            service="colab",
            model=SONIC_MODEL,
            owner_principal=principal,
        )

    def _ref(self, asset_id: str) -> str:
        return f"/v1/assets/{asset_id}"

    def _wait_task(self, task_id: str, kind: str, token: str) -> dict:
        path = f"/v1/audio/tasks/{task_id}" if kind == "audio" else f"/v1/videos/{task_id}"
        deadline = time.time() + 8
        last = {}
        while time.time() < deadline:
            status, body, _raw = self._request("GET", path, token=token)
            last = body if isinstance(body, dict) else {}
            if status == 200 and last.get("status") in ("succeeded", "failed"):
                return last
            time.sleep(0.03)
        self.fail(f"任务未完成: {last}")

    def _assert_no_dispatch(self, *, require_empty_tasks: bool = True) -> None:
        self.assertEqual(self.fake_colab.calls, [])
        self.assertEqual([item for item in self.upstream.records if item.get("method") == "POST"], [])
        with v1_gateway._TASK_LOCK:
            active = [
                t
                for t in v1_gateway._TASKS.values()
                if t.get("status") in ("queued", "processing")
            ]
            self.assertEqual(active, [])
            if require_empty_tasks:
                self.assertEqual(v1_gateway._TASKS, {})

    def _assert_sanitized(self, payload, *, asset_ids: list[str], raws: list[bytes], forbid_data_urls: bool = True) -> None:
        dumped = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        if forbid_data_urls:
            self.assertNotIn("data:audio", dumped)
            self.assertNotIn("data:image", dumped)
        self.assertNotIn(str(self.assets_dir), dumped)
        self.assertNotIn(str(self.tmp), dumped)
        for raw in raws:
            self.assertNotIn(_b64(raw), dumped)
        for asset_id in asset_ids:
            self.assertNotIn(asset_id, dumped)

    def _assert_rejected(
        self,
        status: int,
        body,
        *,
        asset_ids: list[str],
        raws: list[bytes],
        require_empty_tasks: bool = True,
    ) -> None:
        self.assertEqual(status, 400, body)
        dumped = json.dumps(body, ensure_ascii=False)
        self.assertIn("重新选择素材", dumped)
        self._assert_sanitized(body, asset_ids=asset_ids, raws=raws)
        self._assert_no_dispatch(require_empty_tasks=require_empty_tasks)

    def _assert_script_has(self, raw: bytes) -> str:
        self.assertEqual(len(self.fake_colab.calls), 1, self.fake_colab.calls)
        script = str(self.fake_colab.calls[0]["script"])
        self.assertIn(_b64(raw), script)
        return script

    def test_four_explicit_paths_deliver_original_bytes_and_portrait(self) -> None:
        saved = self._save_audio(self.principal)
        token = self.sub["api_key"]

        self.fake_colab.calls.clear()
        status, created, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "split", "reference_audio": self._ref(saved["id"])},
        )
        self.assertEqual(status, 200, created)
        self._assert_sanitized(created, asset_ids=[saved["id"]], raws=[WAV_BYTES])
        done = self._wait_task(created["id"], "audio", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_script_has(WAV_BYTES)
        self._assert_sanitized(done, asset_ids=[saved["id"]], raws=[WAV_BYTES], forbid_data_urls=False)

        self.fake_colab.calls.clear()
        status, speech, raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=token,
            body={"model": CLONE_MODEL, "input": "你好", "reference_audio": self._ref(saved["id"])},
        )
        self.assertEqual(status, 200, speech if isinstance(speech, dict) else raw[:80])
        self.assertEqual(raw, OUT_WAV)
        self._assert_script_has(WAV_BYTES)

        for model in (SONIC_MODEL, H3_MODEL):
            self.fake_colab.calls.clear()
            status, created, _raw = self._request(
                "POST",
                "/v1/videos",
                token=token,
                body={
                    "model": model,
                    "prompt": "talk",
                    "images": [PNG_DATA],
                    "reference_audio": self._ref(saved["id"]),
                },
            )
            self.assertEqual(status, 200, created)
            done = self._wait_task(created["id"], "video", token)
            self.assertEqual(done.get("status"), "succeeded", done)
            script = self._assert_script_has(WAV_BYTES)
            self.assertIn(_b64(PNG_BYTES), script)
            self._assert_sanitized(
                done,
                asset_ids=[saved["id"]],
                raws=[WAV_BYTES, PNG_BYTES],
                forbid_data_urls=False,
            )

        self.fake_colab.calls.clear()
        status, created, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "alias-field", "audio": self._ref(saved["id"])},
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], "audio", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_script_has(WAV_BYTES)

    def test_permissions_revoke_expiry_and_missing_reject_without_dispatch(self) -> None:
        owned = self._save_audio(self.principal)
        other_token = self.other["api_key"]
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=other_token,
            body={"model": STEM_MODEL, "prompt": "cross", "reference_audio": self._ref(owned["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[owned["id"]], raws=[WAV_BYTES])

        status, body, _raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=other_token,
            body={"model": CLONE_MODEL, "input": "hi", "reference_audio": self._ref(owned["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[owned["id"]], raws=[WAV_BYTES])

        master_owned = self._save_audio(self.master_principal)
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.sub["api_key"],
            body={"model": STEM_MODEL, "prompt": "master-asset", "reference_audio": self._ref(master_owned["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[master_owned["id"]], raws=[WAV_BYTES])

        expired = self._save_audio(self.principal)
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "UPDATE generated_assets SET expires_at=? WHERE id=?",
                (time.time() - 5, expired["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.sub["api_key"],
            body={"model": STEM_MODEL, "prompt": "expired", "reference_audio": self._ref(expired["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[expired["id"]], raws=[WAV_BYTES])

        missing = self._save_audio(self.principal)
        (self.assets_dir / missing["file_name"]).unlink()
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.sub["api_key"],
            body={"model": STEM_MODEL, "prompt": "missing", "reference_audio": self._ref(missing["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[missing["id"]], raws=[WAV_BYTES])

        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=None,
            body={"model": STEM_MODEL, "prompt": "anon", "reference_audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 401, body)
        self._assert_no_dispatch()

        self.assertTrue(api_keys.revoke_key(str(self.db_path), self.sub["id"]))
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.sub["api_key"],
            body={"model": STEM_MODEL, "prompt": "revoked-http", "reference_audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 401, body)
        self._assert_no_dispatch()

        revoked_direct = v1_gateway.create_task(
            "audio",
            {"model": STEM_MODEL, "prompt": "revoked-direct", "reference_audio": self._ref(owned["id"])},
            gm_app.SERVICES,
            lambda _sid: FAKE_UPSTREAM_KEY,
            principal=self.principal,
        )
        self.assertEqual(revoked_direct["status"], 400, revoked_direct)
        self.assertNotIn(owned["id"], json.dumps(revoked_direct, ensure_ascii=False))
        self._assert_no_dispatch()

        speech_direct = v1_gateway.audio_speech(
            {"model": CLONE_MODEL, "input": "hi", "reference_audio": self._ref(owned["id"])},
            gm_app.SERVICES,
            lambda _sid: FAKE_UPSTREAM_KEY,
            principal=self.principal,
        )
        self.assertEqual(speech_direct["status"], 400, speech_direct)
        self._assert_no_dispatch()

    def test_alias_mixed_noncanonical_and_local_portrait_reject_without_dispatch(self) -> None:
        owned = self._save_audio(self.principal)
        image = self._save_image(self.principal)
        token = self.sub["api_key"]
        cases = [
            ("POST", "/v1/audio/tasks", {"model": ALIAS_TTS, "prompt": "alias", "reference_audio": self._ref(owned["id"])}),
            ("POST", "/v1/audio/speech", {"model": ALIAS_CLONE, "input": "hi", "reference_audio": self._ref(owned["id"])}),
            ("POST", "/v1/videos", {"model": ALIAS_VIDEO, "prompt": "alias", "images": [PNG_DATA], "reference_audio": self._ref(owned["id"])}),
            ("POST", "/v1/videos", {"model": COMMERCIAL_VIDEO, "prompt": "muse", "images": [PNG_DATA], "reference_audio": self._ref(owned["id"])}),
            ("POST", "/v1/audio/tasks", {"model": COMMERCIAL_MUSIC, "prompt": "lyria", "reference_audio": self._ref(owned["id"])}),
            ("POST", "/v1/audio/speech", {"model": KOKORO_MODEL, "input": "hi", "reference_audio": self._ref(owned["id"])}),
            (
                "POST",
                "/v1/videos",
                {
                    "model": SONIC_MODEL,
                    "prompt": "local-portrait",
                    "images": [self._ref(image["id"])],
                    "reference_audio": self._ref(owned["id"]),
                },
            ),
            (
                "POST",
                "/v1/videos",
                {
                    "model": H3_MODEL,
                    "prompt": "local-portrait",
                    "images": [self._ref(image["id"])],
                    "reference_audio": WAV_DATA,
                },
            ),
            ("POST", "/v1/audio/tasks", {"model": STEM_MODEL, "prompt": "loopback", "reference_audio": f"http://127.0.0.1:{self.port}/v1/assets/{owned['id']}"}),
            ("POST", "/v1/audio/tasks", {"model": STEM_MODEL, "prompt": "legacy", "reference_audio": f"/api/v1-gateway/assets/{owned['id']}"}),
            ("POST", "/v1/audio/tasks", {"model": STEM_MODEL, "prompt": "query", "reference_audio": f"/v1/assets/{owned['id']}?download=1"}),
            ("POST", "/v1/audio/speech", {"model": CLONE_MODEL, "input": "hi", "reference_audio": f"/api/v1-gateway/assets/{owned['id']}"}),
        ]
        for method, path, payload in cases:
            self.fake_colab.calls.clear()
            self.upstream.records.clear()
            status, body, _raw = self._request(method, path, token=token, body=payload)
            self._assert_rejected(status, body, asset_ids=[owned["id"], image["id"]], raws=[WAV_BYTES, PNG_BYTES])

        image_as_audio = self._save_image(self.principal)
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "img", "reference_audio": self._ref(image_as_audio["id"])},
        )
        self._assert_rejected(status, body, asset_ids=[image_as_audio["id"]], raws=[PNG_BYTES])

    def test_formats_mismatch_and_limits(self) -> None:
        token = self.sub["api_key"]
        for mime, raw in (
            ("audio/mpeg", MP3_BYTES),
            ("audio/ogg", OGG_BYTES),
            ("audio/flac", FLAC_BYTES),
            ("audio/wav", WAV_BYTES),
        ):
            saved = self._save_audio(self.principal, raw, mime=mime)
            self.fake_colab.calls.clear()
            status, created, _raw = self._request(
                "POST",
                "/v1/audio/tasks",
                token=token,
                body={"model": STEM_MODEL, "prompt": mime, "reference_audio": self._ref(saved["id"])},
            )
            self.assertEqual(status, 200, created)
            done = self._wait_task(created["id"], "audio", token)
            self.assertEqual(done.get("status"), "succeeded", done)
            self._assert_script_has(raw)

        mismatched = self._save_audio(self.principal, MP3_BYTES, mime="audio/wav")
        self.fake_colab.calls.clear()
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "mismatch", "reference_audio": self._ref(mismatched["id"])},
        )
        self._assert_rejected(
            status,
            body,
            asset_ids=[mismatched["id"]],
            raws=[MP3_BYTES, WAV_BYTES],
            require_empty_tasks=False,
        )

        junk = self._save_audio(self.principal, b"NOT-AUDIO-BYTES-REUSE", mime="audio/wav")
        self.fake_colab.calls.clear()
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "junk", "reference_audio": self._ref(junk["id"])},
        )
        self._assert_rejected(
            status,
            body,
            asset_ids=[junk["id"]],
            raws=[b"NOT-AUDIO-BYTES-REUSE"],
            require_empty_tasks=False,
        )

        saved = self._save_audio(self.principal)
        self.fake_colab.calls.clear()
        with patch.dict(v1_gateway._AUDIO_REUSE_TASK_LIMITS, {("audio", STEM_MODEL): 8}):
            status, body, _raw = self._request(
                "POST",
                "/v1/audio/tasks",
                token=token,
                body={"model": STEM_MODEL, "prompt": "size", "reference_audio": self._ref(saved["id"])},
            )
        self._assert_rejected(
            status,
            body,
            asset_ids=[saved["id"]],
            raws=[WAV_BYTES],
            require_empty_tasks=False,
        )

        self.fake_colab.calls.clear()
        with patch.object(v1_gateway, "_AUDIO_REUSE_SPEECH_MAX_BYTES", 8):
            status, body, _raw = self._request(
                "POST",
                "/v1/audio/speech",
                token=token,
                body={"model": CLONE_MODEL, "input": "hi", "reference_audio": self._ref(saved["id"])},
            )
        self._assert_rejected(
            status,
            body,
            asset_ids=[saved["id"]],
            raws=[WAV_BYTES],
            require_empty_tasks=False,
        )

        self.fake_colab.calls.clear()
        with patch.dict(v1_gateway._AUDIO_REUSE_TASK_LIMITS, {("video", SONIC_MODEL): 8}):
            status, body, _raw = self._request(
                "POST",
                "/v1/videos",
                token=token,
                body={
                    "model": SONIC_MODEL,
                    "prompt": "size",
                    "images": [PNG_DATA],
                    "reference_audio": self._ref(saved["id"]),
                },
            )
        self._assert_rejected(
            status,
            body,
            asset_ids=[saved["id"]],
            raws=[WAV_BYTES, PNG_BYTES],
            require_empty_tasks=False,
        )

    def test_async_replay_snapshot_sanitization_and_reject_does_not_occupy_key(self) -> None:
        owned = self._save_audio(self.principal)
        token = self.sub["api_key"]
        rejected = self._request(
            "POST",
            "/v1/audio/tasks",
            token=self.other["api_key"],
            headers={"Idempotency-Key": "same-audio-key"},
            body={"model": STEM_MODEL, "prompt": "reuse-key", "reference_audio": self._ref(owned["id"])},
        )
        self._assert_rejected(rejected[0], rejected[1], asset_ids=[owned["id"]], raws=[WAV_BYTES])

        status, created, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            headers={"Idempotency-Key": "same-audio-key"},
            body={"model": STEM_MODEL, "prompt": "reuse-key", "reference_audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], "audio", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        self.assertEqual(len(self.fake_colab.calls), 1)

        stored = v1_task_store.get_task_by_id(str(self.db_path), created["id"])
        snap = json.dumps(stored.get("request_snapshot") or {}, ensure_ascii=False)
        self.assertNotIn("data:audio", snap)
        self.assertNotIn(_b64(WAV_BYTES), snap)
        self.assertNotIn(str(self.assets_dir), snap)
        public = json.dumps(done, ensure_ascii=False)
        self.assertNotIn(self._ref(owned["id"]), public)
        self._assert_sanitized(done, asset_ids=[owned["id"]], raws=[WAV_BYTES], forbid_data_urls=False)

        self.fake_colab.calls.clear()
        status, replay, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            headers={"Idempotency-Key": "same-audio-key"},
            body={"model": STEM_MODEL, "prompt": "reuse-key", "reference_audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay.get("id"), created["id"])
        self.assertTrue(replay.get("replayed"))
        self.assertEqual(self.fake_colab.calls, [])
        self._assert_sanitized(replay, asset_ids=[owned["id"]], raws=[WAV_BYTES])

        self.fake_colab.calls.clear()
        status, created, _raw = self._request(
            "POST",
            "/v1/videos",
            token=token,
            headers={"Idempotency-Key": "talk-replay"},
            body={
                "model": SONIC_MODEL,
                "prompt": "talk",
                "images": [PNG_DATA],
                "reference_audio": self._ref(owned["id"]),
            },
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], "video", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        stored = v1_task_store.get_task_by_id(str(self.db_path), created["id"])
        snap = json.dumps(stored.get("request_snapshot") or {}, ensure_ascii=False)
        self.assertNotIn("data:audio", snap)
        self.assertNotIn(_b64(WAV_BYTES), snap)
        self.fake_colab.calls.clear()
        status, replay, _raw = self._request(
            "POST",
            "/v1/videos",
            token=token,
            headers={"Idempotency-Key": "talk-replay"},
            body={
                "model": SONIC_MODEL,
                "prompt": "talk",
                "images": [PNG_DATA],
                "reference_audio": self._ref(owned["id"]),
            },
        )
        self.assertEqual(status, 200, replay)
        self.assertTrue(replay.get("replayed"))
        self.assertEqual(self.fake_colab.calls, [])

    def test_speech_http_and_direct_entry_do_not_bypass_and_data_url_still_works(self) -> None:
        owned = self._save_audio(self.principal)
        token = self.sub["api_key"]

        status, body, _raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=None,
            body={"model": CLONE_MODEL, "input": "hi", "reference_audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 401, body)
        self._assert_no_dispatch()

        empty_principal = v1_gateway.audio_speech(
            {"model": CLONE_MODEL, "input": "hi", "reference_audio": self._ref(owned["id"])},
            gm_app.SERVICES,
            lambda _sid: FAKE_UPSTREAM_KEY,
        )
        self.assertEqual(empty_principal["status"], 400, empty_principal)
        self._assert_no_dispatch()

        self.fake_colab.calls.clear()
        status, raw_ok, raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=token,
            body={"model": CLONE_MODEL, "input": "hi", "reference_audio": WAV_DATA},
        )
        self.assertEqual(status, 200, raw_ok if isinstance(raw_ok, dict) else raw[:40])
        self.assertEqual(raw, OUT_WAV)
        self._assert_script_has(WAV_BYTES)

        self.fake_colab.calls.clear()
        status, created, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "data", "reference_audio": WAV_DATA},
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], "audio", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_script_has(WAV_BYTES)

        self.fake_colab.calls.clear()
        status, created, _raw = self._request(
            "POST",
            "/v1/audio/tasks",
            token=token,
            body={"model": STEM_MODEL, "prompt": "ext", "reference_audio": EXTERNAL_AUDIO},
        )
        self.assertEqual(status, 200, created)
        done = self._wait_task(created["id"], "audio", token)
        self.assertEqual(done.get("status"), "succeeded", done)
        self._assert_script_has(WAV_BYTES)

        other = self._save_audio(self.principal, OTHER_WAV_BYTES)
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        for prompt, body in (
            (
                "mix-data-local",
                {
                    "model": STEM_MODEL,
                    "prompt": "mix-data-local",
                    "reference_audio": WAV_DATA,
                    "audio": self._ref(other["id"]),
                },
            ),
            (
                "mix-local-data",
                {
                    "model": STEM_MODEL,
                    "prompt": "mix-local-data",
                    "reference_audio": self._ref(other["id"]),
                    "audio": WAV_DATA,
                },
            ),
        ):
            self.fake_colab.calls.clear()
            status, created, _raw = self._request(
                "POST",
                "/v1/audio/tasks",
                token=token,
                headers={"Idempotency-Key": f"dual-{prompt}"},
                body=body,
            )
            self.assertEqual(status, 400, created)
            dumped = json.dumps(created, ensure_ascii=False)
            self.assertIn("只保留一个参考音频字段", dumped)
            self._assert_sanitized(created, asset_ids=[other["id"]], raws=[WAV_BYTES, OTHER_WAV_BYTES])
            self._assert_no_dispatch()
            reuse_status, reuse, _ = self._request(
                "POST",
                "/v1/audio/tasks",
                token=token,
                headers={"Idempotency-Key": f"dual-{prompt}"},
                body={"model": STEM_MODEL, "prompt": "after-dual", "reference_audio": WAV_DATA},
            )
            self.assertEqual(reuse_status, 200, reuse)
            self._wait_task(reuse["id"], "audio", token)
            self._drain()
            with v1_gateway._TASK_LOCK:
                v1_gateway._TASKS.clear()

        self.fake_colab.calls.clear()
        status, speech_dual, _raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=token,
            body={
                "model": CLONE_MODEL,
                "input": "hi",
                "reference_audio": WAV_DATA,
                "audio": self._ref(other["id"]),
            },
        )
        self.assertEqual(status, 400, speech_dual)
        self.assertEqual(self.fake_colab.calls, [])

        self.fake_colab.calls.clear()
        status, body, _raw = self._request(
            "POST",
            "/v1/audio/speech",
            token=token,
            body={"model": CLONE_MODEL, "input": "hi", "audio": self._ref(owned["id"])},
        )
        self.assertEqual(status, 400, body)
        self.assertEqual(self.fake_colab.calls, [])
        dumped = json.dumps(body, ensure_ascii=False)
        self.assertNotIn(owned["id"], dumped)
        self.assertNotIn(_b64(WAV_BYTES), dumped)

    def test_catalog_http_distinguishes_reference_audio_from_output_audio(self) -> None:
        status, body, _raw = self._request("GET", "/v1/models", token=self.sub["api_key"])
        self.assertEqual(status, 200, body)
        models = {item["id"]: item for item in (body.get("data") or []) if isinstance(item, dict)}
        for model_id in (STEM_MODEL, CLONE_MODEL, SONIC_MODEL, H3_MODEL):
            params = (models.get(model_id) or {}).get("supported_params") or {}
            self.assertTrue(params.get("supports_reference_audio"), model_id)
            self.assertTrue(params.get("reference_audio"), model_id)
        kokoro = (models.get(KOKORO_MODEL) or {}).get("supported_params") or {}
        self.assertFalse(kokoro.get("supports_reference_audio"))
        commercial = models.get(COMMERCIAL_MUSIC) or models.get("flowmusic2api/lyria-4") or {}
        commercial_params = commercial.get("supported_params") or {}
        if commercial_params:
            self.assertTrue(commercial_params.get("supports_audio"), commercial)
            self.assertFalse(commercial_params.get("supports_reference_audio"), commercial)
        meta = model_catalog.classify_model_meta("flowmusic2api", "lyria-4")
        self.assertTrue(meta["supported_params"]["supports_audio"])
        self.assertFalse(meta["supported_params"]["supports_reference_audio"])
        self.assertEqual(v1_gateway._AUDIO_REUSE_TASK_LIMITS[("audio", STEM_MODEL)], 30 * 1024 * 1024)
        self.assertEqual(v1_gateway._AUDIO_REUSE_SPEECH_MAX_BYTES, 15 * 1024 * 1024)
        self.assertEqual(v1_gateway._AUDIO_REUSE_TASK_LIMITS[("video", SONIC_MODEL)], 25 * 1024 * 1024)
        self.assertEqual(v1_gateway._AUDIO_REUSE_TASK_LIMITS[("video", H3_MODEL)], 25 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
