# -*- coding: utf-8 -*-
"""任务历史重试独立集成验收。

隔离原则：
- 临时合成设置、临时任务库、回环随机端口；
- 真实 ui/history.js 与 app.ManagerRequestHandler / v1_gateway / v1_task_store；
- 仅上游 _execute 使用计数假服务；
- 不读取真实 settings/账号，不连接真实网关或公网。
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import settings_store as _settings_store

_REAL_SETTINGS_PATHS = {
    str((ROOT / "settings.json").resolve()),
    str((ROOT / "data" / "settings.json").resolve()),
}
_ORIG_READ_SETTINGS = _settings_store.read_settings_file
REAL_SETTINGS_OPEN_ATTEMPTS: list[str] = []
REAL_SETTINGS_CONTENT_READS: list[str] = []


def _guarded_read_settings(path: str):
    resolved = str(Path(path).resolve())
    if resolved in _REAL_SETTINGS_PATHS:
        REAL_SETTINGS_OPEN_ATTEMPTS.append(resolved)
        return None
    return _ORIG_READ_SETTINGS(path)


_settings_store.read_settings_file = _guarded_read_settings

from playwright.sync_api import sync_playwright

import app as gm_app
from core import api_keys, model_health, task_history, v1_gateway, v1_task_store
from core.settings_store import SettingsStore, manager_settings_defaults

FAKE_V1_KEY = "test-fake-retry-integration-key-20261225"
MODEL_REF = "aistudio2api/imagen-retry-fake"
VIDEO_MODEL_REF = "flow2api/veo-retry-fake"
AUDIO_MODEL_REF = "flowmusic2api/lyria-retry-fake"
CLIENT_A = "client-studio-a"
CLIENT_B = "client-studio-b"
HASH_CLIENT = "a" * 64
SHA_CLIENT = hashlib.sha256(b"studio").hexdigest()
KIND_SPECS = {
    "image": {
        "path": "/v1/images/tasks",
        "model": MODEL_REF,
        "resolved_model": "imagen-retry-fake",
        "service": "aistudio2api",
        "payload": {},
    },
    "video": {
        "path": "/v1/videos",
        "model": VIDEO_MODEL_REF,
        "resolved_model": "veo-retry-fake",
        "service": "flow2api",
        "payload": {"aspect_ratio": "16:9", "duration": "5"},
    },
    "audio": {
        "path": "/v1/audio/tasks",
        "model": AUDIO_MODEL_REF,
        "resolved_model": "lyria-retry-fake",
        "service": "flowmusic2api",
        "payload": {},
    },
}


class _CountingUpstream:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self._idle_cv = threading.Condition(self.lock)
        self.active = 0
        self.calls: list[dict] = []
        self.fail_prompts: set[str] = set()
        self.delay_sec = 0.0

    def __call__(self, service_id, model, prompt, images, aspect_ratio, duration, *args, **kwargs):
        with self.lock:
            self.active += 1
            self.calls.append(
                {
                    "service_id": service_id,
                    "model": model,
                    "prompt": prompt,
                }
            )
            should_fail = prompt in self.fail_prompts
            delay_sec = self.delay_sec
        try:
            if delay_sec > 0:
                time.sleep(delay_sec)
            if should_fail:
                return {"ok": False, "error": "synthetic upstream failure", "status": 502}
            model_name = str(model or "").lower()
            if "veo" in model_name or "video" in model_name:
                return {"ok": True, "videos": ["data:video/mp4;base64,ZmFrZQ=="]}
            if "lyria" in model_name or "music" in model_name:
                return {"ok": True, "audios": ["data:audio/mpeg;base64,ZmFrZQ=="]}
            return {"ok": True, "images": ["data:image/png;base64,ZmFrZQ=="]}
        finally:
            with self._idle_cv:
                self.active = max(0, self.active - 1)
                if self.active == 0:
                    self._idle_cv.notify_all()

    def wait_idle(self, timeout: float = 6.0) -> bool:
        deadline = time.monotonic() + timeout
        with self._idle_cv:
            while self.active > 0:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return False
                self._idle_cv.wait(timeout=rem)
            return True

    def count(self) -> int:
        with self.lock:
            return len(self.calls)

    def prompts(self) -> list[str]:
        with self.lock:
            return [str(item.get("prompt") or "") for item in self.calls]


def _pad_snapshot_to_bytes(target: int, filler_char: str = "a") -> dict:
    snap = {
        "version": 1,
        "endpoint": "/v1/images/tasks",
        "kind": "image",
        "requested_model": MODEL_REF,
        "resolved_model": "imagen-retry-fake",
        "resolved_service": "aistudio2api",
        "params": {"model": MODEL_REF, "prompt": ""},
        "omitted_fields": [],
        "replayable": True,
        "unrecoverable_reasons": [],
        "client_id": CLIENT_A,
    }
    while True:
        size = task_history.snapshot_utf8_size(snap)
        if size == target:
            return snap
        if size < target:
            snap["params"]["prompt"] += filler_char
            continue
        snap["params"]["prompt"] = snap["params"]["prompt"][:-1]
        if task_history.snapshot_utf8_size(snap) == target:
            return snap
        raise AssertionError(f"cannot pad snapshot to {target} bytes")


class TaskRetryIntegrationE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.tmp = Path(cls.temp.name)
        cls.db_dir = cls.tmp / "databases"
        cls.db_dir.mkdir(parents=True)
        cls.db_path = str(cls.db_dir / "v1-tasks.db")
        cls.settings_path = str(cls.tmp / "settings.json")
        synthetic = manager_settings_defaults("")
        synthetic.update(
            {
                "require_v1_auth": True,
                "v1_api_key": FAKE_V1_KEY,
                "proxy_url": "",
                "watchdog_enabled": False,
                "notify_enabled": False,
            }
        )
        Path(cls.settings_path).write_text(json.dumps(synthetic, ensure_ascii=False), encoding="utf-8")

        cls._patches = [
            patch.object(v1_gateway, "_TASK_DB_PATH", cls.db_path),
            patch.object(model_health, "PATH", str(cls.tmp / "health.json")),
            patch.object(gm_app, "SETTINGS_PATH", cls.settings_path),
            patch.object(
                gm_app,
                "get_fast_status",
                return_value={
                    "seq": 1,
                    "timestamp": "19:00:00",
                    "running_count": 0,
                    "total_count": 0,
                    "model_total": 0,
                    "services": [],
                    "colab": {"installed": False, "authenticated": False, "active_sessions": 0},
                },
            ),
            patch.object(
                v1_gateway,
                "aggregate_models",
                return_value={"object": "list", "data": []},
            ),
            patch.object(
                gm_app.preflight,
                "run_preflight_checks",
                return_value={"ok": True, "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []},
            ),
        ]
        for item in cls._patches:
            item.start()

        gm_app._SETTINGS_STORE = SettingsStore(cls.settings_path, manager_settings_defaults(""))
        gm_app._SETTINGS.clear()
        gm_app._SETTINGS.update(synthetic)
        gm_app._apply_proxy_url("")

        cls.upstream = _CountingUpstream()
        cls.exec_patch = patch.object(v1_gateway, "_execute", side_effect=cls.upstream)
        cls.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        cls.exec_patch.start()
        cls.observe_patch.start()

        cls._reset_runtime()
        cls.server = None
        cls.server_thread = None

        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(channel="msedge", headless=True)

    @classmethod
    def tearDownClass(cls):
        try:
            cls.browser.close()
        finally:
            cls.pw.stop()
            cls._stop_server()
            cls.observe_patch.stop()
            cls.exec_patch.stop()
            for item in reversed(cls._patches):
                item.stop()
            cls.temp.cleanup()

    @classmethod
    def _reset_runtime(cls) -> None:
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._QUEUE.paused = False
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()

    @classmethod
    def _start_server(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, args=(0.05,), daemon=True)
        cls.server_thread.start()

    @classmethod
    def _stop_server(cls) -> None:
        server = getattr(cls, "server", None)
        if server is None:
            return
        server.shutdown()
        server.server_close()
        thread = getattr(cls, "server_thread", None)
        if thread is not None:
            thread.join(3)
        cls.server = None

    def setUp(self) -> None:
        self.upstream.fail_prompts.clear()
        self.upstream.delay_sec = 0.0
        with self.upstream.lock:
            self.upstream.calls.clear()
        # 每例使用独立临时目录、独立 SQLite 数据库与独立执行池，避免跨用例句柄竞争（WinError 32）
        self._case_temp = tempfile.TemporaryDirectory(prefix="pg_retry_case_", dir=str(self.tmp))
        self.db_path = str(Path(self._case_temp.name) / "v1-tasks.db")
        self._case_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="gm-v1-test")
        self._case_patches = [
            patch.object(v1_gateway, "_TASK_DB_PATH", self.db_path),
            patch.object(v1_gateway, "_EXECUTOR", self._case_executor),
            patch.object(model_health, "PATH", str(Path(self._case_temp.name) / "health.json")),
        ]
        for item in self._case_patches:
            item.start()
        self._reset_runtime()
        v1_gateway._init_task_db()
        self._start_server()

    def tearDown(self) -> None:
        try:
            with v1_gateway._TASK_LOCK:
                v1_gateway._QUEUE.paused = False
            self._drain()
            self._stop_server()
            self.assertTrue(self.upstream.wait_idle(6.0), "synthetic upstream workers did not become idle")
            self._case_executor.shutdown(wait=True)
            self._reset_runtime()
        finally:
            for item in reversed(getattr(self, "_case_patches", [])):
                item.stop()
            if hasattr(self, "_case_temp"):
                self._case_temp.cleanup()

    def _drain(self) -> None:
        deadline = time.time() + 6
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [
                    task
                    for task in v1_gateway._TASKS.values()
                    if task.get("status") in ("queued", "processing")
                ]
            if not active:
                return
            time.sleep(0.03)
        self.fail("synthetic tasks did not finish in time")

    def _restart_gateway(self) -> None:
        self._stop_server()
        try:
            # 重启时遗留 queued/processing 应由任务库标为中断，不能先 drain 等到执行完。
            self._reset_runtime()
            v1_gateway._init_task_db()
        finally:
            self._start_server()

    def _opener(self):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _http(self, path: str, body=None, headers=None, method=None):
        payload = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = {"Authorization": f"Bearer {FAKE_V1_KEY}", "Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(
            self.base + path,
            data=payload,
            headers=req_headers,
            method=method or ("POST" if payload is not None else "GET"),
        )
        try:
            with self._opener().open(req, timeout=8) as res:
                raw = res.read()
                data = json.loads(raw.decode("utf-8") or "{}") if raw else {}
                return res.status, data
        except urllib.error.HTTPError as exc:
            with exc:
                raw = exc.read()
                try:
                    data = json.loads(raw.decode("utf-8") or "{}")
                except Exception:
                    data = {"raw": raw.decode("utf-8", "replace")}
                return exc.code, data

    def _create_failed_task(self, prompt: str, client_id: str = CLIENT_A, kind: str = "image") -> str:
        spec = KIND_SPECS[kind]
        self.upstream.fail_prompts.add(prompt)
        headers = {"X-Client-Id": client_id} if client_id else {}
        payload = {"model": spec["model"], "prompt": prompt, **spec["payload"]}
        status, body = self._http(spec["path"], payload, headers=headers)
        self.assertEqual(status, 200, body)
        task_id = body["id"]
        self._drain()
        detail_status, detail = self._http_console(f"/api/v1-gateway/history/{task_id}")
        self.assertEqual(detail_status, 200, detail)
        self.assertEqual(detail["task"]["status"], "failed")
        self.assertEqual(detail["task"]["kind"], kind)
        preview = detail["task"]["retry_preview"]
        self.assertTrue(preview["can_retry"], preview)
        self.assertEqual(preview["endpoint"], spec["path"])
        # 原任务失败后放开同一提示词，确保后续历史重试走成功假上游。
        self.upstream.fail_prompts.discard(prompt)
        return task_id

    def _http_console(self, path: str):
        req = urllib.request.Request(self.base + path, method="GET")
        try:
            with self._opener().open(req, timeout=8) as res:
                return res.status, json.loads(res.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8") or "{}")

    def _task_ids(self) -> set[str]:
        conn = sqlite3.connect(self.db_path, timeout=3)
        try:
            rows = conn.execute("SELECT id FROM v1_tasks").fetchall()
            return {str(row[0]) for row in rows}
        finally:
            conn.close()

    def _new_page(self):
        ctx = self.browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.goto(self.base + "/", wait_until="domcontentloaded")
        page.wait_for_selector("#btnV1Gateway", timeout=15000)
        self.assertTrue(page.evaluate("() => Boolean(window.PrismGateHistory)"))
        return ctx, page

    def _wait_retry_success(self, page, previous_id: str = "") -> str:
        page.wait_for_function(
            """(prev) => {
              const banner = document.getElementById('pgHistRetrySuccess');
              const txt = document.getElementById('pgHistRetrySuccessText');
              if (!banner || banner.hidden || !txt) return false;
              const matched = String(txt.textContent || '').match(/已重新提交新任务：([0-9a-f]{32})/);
              return Boolean(matched && matched[1] && matched[1] !== prev);
            }""",
            arg=previous_id,
        )
        text = page.locator("#pgHistRetrySuccessText").inner_text()
        marker = "已重新提交新任务："
        start = text.find(marker)
        self.assertGreaterEqual(start, 0, text)
        return text[start + len(marker): start + len(marker) + 32]

    def _open_retry(self, page, task_id: str) -> None:
        page.click("#btnV1Gateway")
        page.wait_for_selector("#v1Overlay.show")
        page.click("#v1TabHistory")
        page.wait_for_selector("#v1PanelHistory.active")
        page.fill("#pgHistIdInput", task_id)
        page.click("#pgHistBtnLookup")
        page.wait_for_selector(f"#pgHistList .pg-hist-row[data-task-id='{task_id}']")
        page.locator(f"#pgHistList .pg-hist-row[data-task-id='{task_id}'] .pg-hist-detail-btn").click()
        page.wait_for_selector("#pgHistDetailView:not([hidden])")
        page.click("#pgHistDetailRetryBtn")
        page.wait_for_selector("#pgHistRetryOverlay.show")

    def test_00_isolation_does_not_read_real_settings(self):
        self.assertEqual(REAL_SETTINGS_CONTENT_READS, [])
        self.assertTrue(REAL_SETTINGS_OPEN_ATTEMPTS)
        self.assertTrue(str(Path(v1_gateway._TASK_DB_PATH).resolve()).startswith(str(self.tmp.resolve())))
        self.assertEqual(gm_app._SETTINGS.get("v1_api_key"), FAKE_V1_KEY)
        status, body = self._http_console("/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(body.get("running_count"), 0)

    def test_01_ui_click_retry_lost_response_refresh_restart_same_key(self):
        prompt = "retry-lost-response-prompt"
        orig_id = self._create_failed_task(prompt, CLIENT_A)
        before = self.upstream.count()
        captured: list[dict] = []

        ctx, page = self._new_page()
        try:
            def on_request(req):
                if req.method == "POST" and req.url.endswith("/v1/images/tasks"):
                    captured.append(
                        {
                            "idempotency_key": req.headers.get("idempotency-key"),
                            "client_id": req.headers.get("x-client-id"),
                            "body": req.post_data,
                        }
                    )

            page.on("request", on_request)
            drop = {"left": 1}

            def handle_route(route):
                if route.request.method == "POST" and drop["left"] > 0:
                    drop["left"] -= 1
                    route.fetch()
                    route.abort()
                    return
                route.continue_()

            page.route("**/v1/images/tasks", handle_route)
            self._open_retry(page, orig_id)
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            self.assertIn(CLIENT_A, page.locator("#pgHistRetryBody").inner_text())
            page.click("#pgHistRetryConfirmBtn")
            page.wait_for_function(
                "() => (document.getElementById('pgHistRetrySubmitFeedback').textContent || '').includes('不会自动重发')"
            )
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["idempotency_key"], f"retry:{orig_id}")
            self.assertEqual(captured[0]["client_id"], CLIENT_A)
            self._drain()
            after_lost = self._task_ids()
            self.assertEqual(len(after_lost), 2)
            self.assertEqual(self.upstream.count() - before, 1)

            page.click("#pgHistRetryConfirmBtn")
            new_id = self._wait_retry_success(page)
            self.assertEqual(len(captured), 2)
            self.assertEqual(captured[1]["idempotency_key"], f"retry:{orig_id}")
            self.assertEqual(captured[1]["client_id"], CLIENT_A)
            self._drain()
            self.assertEqual(self._task_ids(), after_lost)
            self.assertEqual(self.upstream.count() - before, 1)
            self.assertEqual(new_id, next(iter(after_lost - {orig_id})))

            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector("#btnV1Gateway")
            self._open_retry(page, orig_id)
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            page.click("#pgHistRetryConfirmBtn")
            replay_id = self._wait_retry_success(page)
            self.assertEqual(replay_id, new_id)
            self._drain()
            self.assertEqual(self._task_ids(), after_lost)
            self.assertEqual(self.upstream.count() - before, 1)

            self._restart_gateway()
            page.goto(self.base + "/", wait_until="domcontentloaded")
            page.wait_for_selector("#btnV1Gateway")
            self._open_retry(page, orig_id)
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            page.click("#pgHistRetryConfirmBtn")
            restarted_id = self._wait_retry_success(page)
            self.assertEqual(restarted_id, new_id)
            self._drain()
            self.assertEqual(self._task_ids(), after_lost)
            self.assertEqual(self.upstream.count() - before, 1)
            self.assertEqual(self.upstream.prompts().count(prompt), 2)
        finally:
            ctx.close()

    def test_02_conflict_409_keeps_same_key(self):
        prompt = "retry-conflict-original"
        orig_id = self._create_failed_task(prompt, CLIENT_A)
        status, created = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "different-body-same-retry-key"},
            headers={"X-Client-Id": CLIENT_A, "Idempotency-Key": f"retry:{orig_id}"},
        )
        self.assertEqual(status, 200, created)
        self._drain()
        before_ids = self._task_ids()
        before_up = self.upstream.count()

        ctx, page = self._new_page()
        captured: list[str] = []
        try:
            page.on(
                "request",
                lambda req: captured.append(req.headers.get("idempotency-key") or "")
                if req.method == "POST" and req.url.endswith("/v1/images/tasks")
                else None,
            )
            self._open_retry(page, orig_id)
            page.click("#pgHistRetryConfirmBtn")
            page.wait_for_function(
                "() => (document.getElementById('pgHistRetrySubmitFeedback').textContent || '').includes('幂等冲突（409）')"
            )
            self.assertIn("不换键", page.locator("#pgHistRetrySubmitFeedback").inner_text())
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            page.click("#pgHistRetryConfirmBtn")
            page.wait_for_function(
                "() => (document.getElementById('pgHistRetrySubmitFeedback').textContent || '').includes('幂等冲突（409）')"
            )
            self.assertEqual(captured, [f"retry:{orig_id}", f"retry:{orig_id}"])
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            self.assertEqual(self._task_ids(), before_ids)
            self.assertEqual(self.upstream.count(), before_up)
        finally:
            ctx.close()

        conflict_status, conflict_body = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": prompt},
            headers={"X-Client-Id": CLIENT_A, "Idempotency-Key": f"retry:{orig_id}"},
        )
        self.assertEqual(conflict_status, 409, conflict_body)

    def test_03_client_id_passthrough_legacy_missing_and_isolation(self):
        prompt_a = "retry-client-a"
        prompt_b = "retry-client-b"
        orig_a = self._create_failed_task(prompt_a, CLIENT_A)
        orig_legacy = self._create_failed_task("retry-legacy-no-client", "")
        orig_b = self._create_failed_task(prompt_b, CLIENT_B)

        status, detail_a = self._http_console(f"/api/v1-gateway/history/{orig_a}")
        self.assertEqual(status, 200)
        self.assertEqual(detail_a["task"]["client_id"], CLIENT_A)
        self.assertEqual(detail_a["task"]["retry_preview"]["client_id"], CLIENT_A)

        status, detail_legacy = self._http_console(f"/api/v1-gateway/history/{orig_legacy}")
        self.assertEqual(status, 200)
        self.assertEqual(detail_legacy["task"]["client_id"], "")
        self.assertEqual(detail_legacy["task"]["retry_preview"]["client_id"], "")

        ctx, page = self._new_page()
        captured: list[dict] = []
        try:
            page.on(
                "request",
                lambda req: captured.append(
                    {
                        "key": req.headers.get("idempotency-key"),
                        "client": req.headers.get("x-client-id"),
                    }
                )
                if req.method == "POST" and req.url.endswith("/v1/images/tasks")
                else None,
            )
            self._open_retry(page, orig_a)
            page.click("#pgHistRetryConfirmBtn")
            first_retry_id = self._wait_retry_success(page)
            self._drain()
            self.assertEqual(captured[-1]["client"], CLIENT_A)
            self.assertEqual(captured[-1]["key"], f"retry:{orig_a}")

            page.fill("#pgHistIdInput", orig_legacy)
            page.click("#pgHistBtnLookup")
            page.wait_for_selector(f"#pgHistList .pg-hist-row[data-task-id='{orig_legacy}']")
            page.locator(f"#pgHistList .pg-hist-row[data-task-id='{orig_legacy}'] .pg-hist-detail-btn").click()
            page.wait_for_selector("#pgHistDetailView:not([hidden])")
            page.click("#pgHistDetailRetryBtn")
            page.wait_for_selector("#pgHistRetryOverlay.show")
            self.assertNotIn("客户端作用域", page.locator("#pgHistRetryBody").inner_text())
            page.click("#pgHistRetryConfirmBtn")
            self._wait_retry_success(page, first_retry_id)
            self._drain()
            self.assertIsNone(captured[-1]["client"])
            self.assertEqual(captured[-1]["key"], f"retry:{orig_legacy}")
        finally:
            ctx.close()

        before = self.upstream.count()
        first = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-retry-body"},
            headers={"X-Client-Id": CLIENT_A, "Idempotency-Key": f"retry:{orig_b}"},
        )
        second = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-retry-body"},
            headers={"X-Client-Id": CLIENT_B, "Idempotency-Key": f"retry:{orig_b}"},
        )
        self.assertEqual(first[0], 200, first[1])
        self.assertEqual(second[0], 200, second[1])
        self.assertNotEqual(first[1]["id"], second[1]["id"])
        replay = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-retry-body"},
            headers={"X-Client-Id": CLIENT_A, "Idempotency-Key": f"retry:{orig_b}"},
        )
        self.assertEqual(replay[0], 200, replay[1])
        self.assertTrue(replay[1].get("replayed"))
        self.assertEqual(replay[1]["id"], first[1]["id"])
        self._drain()
        self.assertEqual(self.upstream.count() - before, 2)

        missing = {
            "id": "legacy-missing-snapshot",
            "kind": "image",
            "status": "failed",
            "model": "imagen-retry-fake",
            "requested_model": MODEL_REF,
            "service": "aistudio2api",
            "prompt": "old record without snapshot",
            "created_at": time.time(),
            "updated_at": time.time(),
            "error": "legacy failure",
        }
        v1_task_store.persist_task(self.db_path, missing)
        status, legacy_detail = self._http_console("/api/v1-gateway/history/legacy-missing-snapshot")
        self.assertEqual(status, 200)
        preview = legacy_detail["task"]["retry_preview"]
        self.assertFalse(preview["can_retry"])
        self.assertEqual(preview["client_id"], "")
        self.assertEqual(legacy_detail["task"]["client_id"], "")

        ctx, page = self._new_page()
        try:
            self._open_retry(page, "legacy-missing-snapshot")
            self.assertTrue(page.locator("#pgHistRetryBlocked").is_visible())
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            self.assertNotIn("客户端作用域", page.locator("#pgHistRetryBody").inner_text())
        finally:
            ctx.close()

    def test_04_interrupted_confirm_required_in_memory_and_after_restart(self):
        # 1) 排队中重启中断：interrupted=True 且 outcome_unknown=False -> 提示未提交上游、无重复计费警告、必须勾选
        pause_status, pause_body = self._http("/api/v1-gateway/queue", {"action": "pause"})
        self.assertEqual(pause_status, 200, pause_body)
        status, created = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "will-be-interrupted-queued"},
            headers={"X-Client-Id": CLIENT_A},
        )
        self.assertEqual(status, 200, created)
        queued_id = created["id"]
        self._restart_gateway()

        status, detail = self._http_console(f"/api/v1-gateway/history/{queued_id}")
        self.assertEqual(status, 200, detail)
        self.assertTrue(detail["task"]["interrupted"])
        self.assertFalse(detail["task"]["outcome_unknown"])
        self.assertTrue(detail["task"]["retry_preview"]["interrupted"])
        self.assertFalse(detail["task"]["retry_preview"]["outcome_unknown"])
        self.assertTrue(detail["task"]["retry_preview"]["can_retry"])

        ctx, page = self._new_page()
        posts = {"count": 0}
        try:
            page.on(
                "request",
                lambda req: posts.__setitem__("count", posts["count"] + 1)
                if req.method == "POST" and req.url.endswith("/v1/images/tasks")
                else None,
            )
            self._open_retry(page, queued_id)
            box = page.locator("#pgHistRetryInterruptedBox")
            self.assertTrue(box.is_visible())
            self.assertEqual(box.get_attribute("data-interrupt-kind"), "queued-safe")
            body_text = page.locator("#pgHistRetryBody").inner_text()
            self.assertIn("排队时中断，未提交上游", body_text)
            self.assertNotIn("重复计费", body_text)
            self.assertNotIn("重复扣费", body_text)
            self.assertNotIn("上游可能已完成", body_text)
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            page.click("#pgHistRetryConfirmBtn", force=True)
            page.wait_for_timeout(300)
            self.assertEqual(posts["count"], 0)

            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector("#btnV1Gateway")
            self._open_retry(page, queued_id)
            self.assertEqual(page.locator("#pgHistRetryInterruptedBox").get_attribute("data-interrupt-kind"), "queued-safe")
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            page.check("#pgHistRetryInterruptConfirm")
            self.assertFalse(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            before = self.upstream.count()
            page.click("#pgHistRetryConfirmBtn")
            self._wait_retry_success(page)
            self._drain()
            self.assertEqual(posts["count"], 1)
            self.assertEqual(self.upstream.count() - before, 1)
        finally:
            ctx.close()

        # 再次重启后仍保持排队中断语义：未提交上游、无重复计费警告、必须勾选
        self._restart_gateway()
        ctx, page = self._new_page()
        try:
            self._open_retry(page, queued_id)
            box = page.locator("#pgHistRetryInterruptedBox")
            self.assertTrue(box.is_visible())
            self.assertEqual(box.get_attribute("data-interrupt-kind"), "queued-safe")
            body_text = page.locator("#pgHistRetryBody").inner_text()
            self.assertIn("排队时中断，未提交上游", body_text)
            self.assertNotIn("重复计费", body_text)
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
        finally:
            ctx.close()

        # 2) 处理中重启中断：interrupted=True 且 outcome_unknown=True -> 结果待确认，禁止重新提交
        self.upstream.delay_sec = 0.6
        try:
            status_p, created_p = self._http(
                "/v1/images/tasks",
                {"model": MODEL_REF, "prompt": "will-be-interrupted-processing"},
                headers={"X-Client-Id": CLIENT_A},
            )
            self.assertEqual(status_p, 200, created_p)
            proc_id = created_p["id"]
            deadline = time.time() + 4.0
            entered_processing = False
            while time.time() < deadline:
                with v1_gateway._TASK_LOCK:
                    cur = v1_gateway._TASKS.get(proc_id) or {}
                    if cur.get("status") == "processing":
                        entered_processing = True
                        break
                time.sleep(0.02)
            self.assertTrue(entered_processing, "synthetic task did not enter processing before restart")
            self._restart_gateway()
        finally:
            self.upstream.delay_sec = 0.0

        status_pd, proc_detail = self._http_console(f"/api/v1-gateway/history/{proc_id}")
        self.assertEqual(status_pd, 200, proc_detail)
        self.assertTrue(proc_detail["task"]["interrupted"])
        self.assertTrue(proc_detail["task"]["outcome_unknown"])
        self.assertTrue(proc_detail["task"]["retry_preview"]["interrupted"])
        self.assertTrue(proc_detail["task"]["retry_preview"]["outcome_unknown"])
        self.assertTrue(proc_detail["task"]["retry_preview"]["can_retry"])

        ctx, page = self._new_page()
        proc_posts = {"count": 0}
        try:
            page.on(
                "request",
                lambda req: proc_posts.__setitem__("count", proc_posts["count"] + 1)
                if req.method == "POST" and req.url.endswith("/v1/images/tasks")
                else None,
            )
            self._open_retry(page, proc_id)
            box = page.locator("#pgHistRetryInterruptedBox")
            self.assertTrue(box.is_visible())
            self.assertEqual(box.get_attribute("data-interrupt-kind"), "outcome-unknown")
            box_text = box.inner_text()
            self.assertIn("结果待确认", box_text)
            self.assertTrue(
                ("不要重新提交" in box_text) or ("不会自动查询或重发" in box_text),
                box_text,
            )
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            self.assertIn("结果待确认，不要重新提交", page.text_content("#pgHistRetryConfirmBtn") or "")
            self.assertEqual(page.locator("#pgHistRetryInterruptConfirm").count(), 0)
            page.click("#pgHistRetryConfirmBtn", force=True)
            page.wait_for_timeout(300)
            self.assertEqual(proc_posts["count"], 0)
        finally:
            ctx.close()

    def test_05_oversized_snapshot_blocked_in_memory_and_after_restart(self):
        exact = _pad_snapshot_to_bytes(32_768, "a")
        self.assertEqual(task_history.snapshot_utf8_size(exact), 32_768)
        over = _pad_snapshot_to_bytes(32_769, "b")
        multi = {
            "version": 1,
            "endpoint": "/v1/images/tasks",
            "kind": "image",
            "requested_model": MODEL_REF,
            "resolved_model": "imagen-retry-fake",
            "resolved_service": "aistudio2api",
            "params": {"model": MODEL_REF, "prompt": "汉"},
            "omitted_fields": [],
            "replayable": True,
            "unrecoverable_reasons": [],
            "client_id": CLIENT_A,
        }
        while task_history.snapshot_utf8_size(multi) <= 32_768:
            multi["params"]["prompt"] += "汉"
        self.assertGreater(task_history.snapshot_utf8_size(multi), 32_768)
        self.assertLessEqual(len(task_history.encode_snapshot_json(multi)), 32_768)

        now = time.time()
        records = {
            "snap-exact-32768": exact,
            "snap-over-32769": over,
            "snap-multibyte": multi,
        }
        for tid, snap in records.items():
            rec = {
                "id": tid,
                "kind": "image",
                "status": "failed",
                "model": "imagen-retry-fake",
                "requested_model": MODEL_REF,
                "service": "aistudio2api",
                "prompt": "oversized-boundary",
                "created_at": now,
                "updated_at": now,
                "error": "synthetic failure",
                "request_snapshot": snap,
                "client_id": CLIENT_A,
            }
            v1_task_store.persist_task(self.db_path, rec)
            with v1_gateway._TASK_LOCK:
                v1_gateway._TASKS[tid] = rec

        status, exact_detail = self._http_console("/api/v1-gateway/history/snap-exact-32768")
        self.assertEqual(status, 200)
        self.assertTrue(exact_detail["task"]["retry_preview"]["can_retry"])

        for tid in ("snap-over-32769", "snap-multibyte"):
            status, detail = self._http_console(f"/api/v1-gateway/history/{tid}")
            self.assertEqual(status, 200, detail)
            preview = detail["task"]["retry_preview"]
            self.assertFalse(preview["can_retry"])
            self.assertTrue(any("32768" in reason for reason in preview["blocking_reasons"]))

        ctx, page = self._new_page()
        try:
            self._open_retry(page, "snap-over-32769")
            self.assertTrue(page.locator("#pgHistRetryBlocked").is_visible())
            self.assertIn("32768", page.locator("#pgHistRetryBlocked").inner_text())
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
        finally:
            ctx.close()

        self._restart_gateway()
        status, restarted = self._http_console("/api/v1-gateway/history/snap-over-32769")
        self.assertEqual(status, 200)
        self.assertFalse(restarted["task"]["retry_preview"]["can_retry"])
        ctx, page = self._new_page()
        try:
            self._open_retry(page, "snap-multibyte")
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            self.assertIn("32768", page.locator("#pgHistRetryBlocked").inner_text())
        finally:
            ctx.close()

    def test_06_sha256_like_client_id_contract(self):
        hash_b = hashlib.sha256(b"client-studio-b").hexdigest()
        allowed = [
            "prismcanvas",
            "studio",
            CLIENT_A,
            HASH_CLIENT,
            SHA_CLIENT,
            HASH_CLIENT.upper(),
            hash_b,
        ]
        for client in allowed:
            self.assertEqual(task_history.normalize_client_id(client), client)
            status, body = self._http(
                "/v1/images/tasks",
                {"model": MODEL_REF, "prompt": f"allow-{client[:12]}"},
                headers={"X-Client-Id": client, "Idempotency-Key": f"allow-{client[:16]}"},
            )
            self.assertEqual(status, 200, (client, body))
        self._drain()

        bound = api_keys.create_key(self.db_path, name="hash-bound", client_id=HASH_CLIENT)
        self.assertEqual(bound["client_id"], HASH_CLIENT)
        status, body = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "subkey-hash-client"},
            headers={"Authorization": f"Bearer {bound['api_key']}"},
        )
        self.assertEqual(status, 200, body)
        sub_tid = body["id"]
        self._drain()
        status, sub_detail = self._http_console(f"/api/v1-gateway/history/{sub_tid}")
        self.assertEqual(status, 200, sub_detail)
        self.assertEqual(sub_detail["task"]["client_id"], HASH_CLIENT)
        self.assertEqual(sub_detail["task"]["retry_preview"]["client_id"], HASH_CLIENT)

        hex_prompt = "legacy-hash-client-retry"
        hex_tid = self._create_failed_task(hex_prompt, HASH_CLIENT)
        status, hex_detail = self._http_console(f"/api/v1-gateway/history/{hex_tid}")
        self.assertEqual(status, 200, hex_detail)
        self.assertEqual(hex_detail["task"]["client_id"], HASH_CLIENT)
        self.assertEqual(hex_detail["task"]["retry_preview"]["client_id"], HASH_CLIENT)
        self.assertTrue(hex_detail["task"]["retry_preview"]["can_retry"])

        ctx, page = self._new_page()
        captured = {"client": "unset", "key": ""}
        try:
            def on_request(req):
                if req.method == "POST" and req.url.endswith("/v1/images/tasks"):
                    captured["client"] = req.headers.get("x-client-id")
                    captured["key"] = req.headers.get("idempotency-key") or ""

            page.on("request", on_request)
            self._open_retry(page, hex_tid)
            self.assertIn(HASH_CLIENT, page.locator("#pgHistRetryBody").inner_text())
            page.click("#pgHistRetryConfirmBtn")
            retry_id = self._wait_retry_success(page)
            self._drain()
            self.assertEqual(captured["client"], HASH_CLIENT)
            self.assertEqual(captured["key"], f"retry:{hex_tid}")
            status, retry_detail = self._http_console(f"/api/v1-gateway/history/{retry_id}")
            self.assertEqual(status, 200, retry_detail)
            self.assertEqual(retry_detail["task"]["client_id"], HASH_CLIENT)
        finally:
            ctx.close()

        shared_key = "shared-hex-client-key"
        first = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-hex-body"},
            headers={"X-Client-Id": HASH_CLIENT, "Idempotency-Key": shared_key},
        )
        second = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-hex-body"},
            headers={"X-Client-Id": hash_b, "Idempotency-Key": shared_key},
        )
        self.assertEqual(first[0], 200, first[1])
        self.assertEqual(second[0], 200, second[1])
        self.assertNotEqual(first[1]["id"], second[1]["id"])
        replay = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "shared-hex-body"},
            headers={"X-Client-Id": HASH_CLIENT, "Idempotency-Key": shared_key},
        )
        self.assertEqual(replay[0], 200, replay[1])
        self.assertTrue(replay[1].get("replayed"))
        self.assertEqual(replay[1]["id"], first[1]["id"])
        self._drain()
        status, first_detail = self._http_console(f"/api/v1-gateway/history/{first[1]['id']}")
        status_b, second_detail = self._http_console(f"/api/v1-gateway/history/{second[1]['id']}")
        self.assertEqual(status, 200, first_detail)
        self.assertEqual(status_b, 200, second_detail)
        self.assertEqual(first_detail["task"]["client_id"], HASH_CLIENT)
        self.assertEqual(second_detail["task"]["client_id"], hash_b)

        unsafe_client = "pgk-should-not-leak"
        self.assertEqual(task_history.normalize_client_id(unsafe_client), "")
        reject_status, reject_body = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "reject-pgk-client"},
            headers={"X-Client-Id": unsafe_client},
        )
        self.assertEqual(reject_status, 400, reject_body)
        self.assertIn("无效客户端标识", json.dumps(reject_body, ensure_ascii=False))
        self.assertNotIn(unsafe_client, json.dumps(reject_body, ensure_ascii=False))
        with self.assertRaises(ValueError):
            api_keys.create_key(self.db_path, name="pgk-bound", client_id=unsafe_client)

        now = time.time()
        snap = task_history.build_request_snapshot(
            "image",
            {"model": MODEL_REF, "prompt": "legacy-unsafe-client"},
            {"prompt": "legacy-unsafe-client", "images": [], "n": 1, "keep_url": False},
            requested_model=MODEL_REF,
            resolved_model="imagen-retry-fake",
            resolved_service="aistudio2api",
        )
        conn = sqlite3.connect(self.db_path, timeout=3)
        try:
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, error, text, video_media_id, failover, media_json, requested_model, attempts_json, request_json, client_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "legacy-unsafe-client-task",
                    "image",
                    "failed",
                    "imagen-retry-fake",
                    "aistudio2api",
                    "legacy-unsafe-client",
                    now,
                    now,
                    "legacy failure",
                    "",
                    "",
                    0,
                    "{}",
                    MODEL_REF,
                    "[]",
                    json.dumps(snap, ensure_ascii=False),
                    unsafe_client,
                ),
            )
            conn.commit()
        finally:
            conn.close()

        status, pgk_detail = self._http_console("/api/v1-gateway/history/legacy-unsafe-client-task")
        self.assertEqual(status, 200, pgk_detail)
        dumped = json.dumps(pgk_detail, ensure_ascii=False)
        self.assertEqual(pgk_detail["task"]["client_id"], "")
        self.assertEqual(pgk_detail["task"]["retry_preview"]["client_id"], "")
        self.assertFalse(pgk_detail["task"]["retry_preview"]["can_retry"])
        self.assertTrue(
            any("无法安全重放" in reason for reason in pgk_detail["task"]["retry_preview"]["blocking_reasons"])
        )
        self.assertNotIn("pgk-", dumped)
        self.assertNotIn(unsafe_client, dumped)
        self.assertNotIn("key_hash", dumped)

        ctx, page = self._new_page()
        posts = {"count": 0}
        try:
            page.on(
                "request",
                lambda req: posts.__setitem__("count", posts["count"] + 1)
                if req.method == "POST" and req.url.endswith("/v1/images/tasks")
                else None,
            )
            self._open_retry(page, "legacy-unsafe-client-task")
            blocked = page.locator("#pgHistRetryBlocked").inner_text()
            self.assertIn("无法安全重放", blocked)
            self.assertTrue(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            page_text = page.locator("#pgHistRetryBody").inner_text()
            self.assertNotIn("pgk-", page_text)
            self.assertNotIn(unsafe_client, page_text)
            page.click("#pgHistRetryConfirmBtn", force=True)
            page.wait_for_timeout(300)
            self.assertEqual(posts["count"], 0)
        finally:
            ctx.close()

    def _assert_kind_retry_from_history(self, kind: str) -> None:
        spec = KIND_SPECS[kind]
        prompt = f"retry-{kind}-history-entry"
        orig_id = self._create_failed_task(prompt, CLIENT_A, kind=kind)
        before = self.upstream.count()
        captured: list[dict] = []

        ctx, page = self._new_page()
        try:
            def on_request(req):
                if req.method == "POST" and req.url.endswith(spec["path"]):
                    captured.append(
                        {
                            "path": spec["path"],
                            "idempotency_key": req.headers.get("idempotency-key"),
                            "client_id": req.headers.get("x-client-id"),
                            "body": json.loads(req.post_data or "{}"),
                        }
                    )

            page.on("request", on_request)
            self._open_retry(page, orig_id)
            retry_text = page.locator("#pgHistRetryBody").inner_text()
            self.assertIn(spec["path"], retry_text)
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            self.assertIn(CLIENT_A, retry_text)
            self.assertFalse(page.locator("#pgHistRetryConfirmBtn").is_disabled())
            page.click("#pgHistRetryConfirmBtn")
            new_id = self._wait_retry_success(page)
            self._drain()
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["idempotency_key"], f"retry:{orig_id}")
            self.assertEqual(captured[0]["client_id"], CLIENT_A)
            self.assertEqual(captured[0]["body"].get("model"), spec["model"])
            self.assertEqual(captured[0]["body"].get("prompt"), prompt)
            ids = self._task_ids()
            self.assertEqual(ids, {orig_id, new_id})
            self.assertEqual(self.upstream.count() - before, 1)

            status, detail = self._http_console(f"/api/v1-gateway/history/{new_id}")
            self.assertEqual(status, 200, detail)
            self.assertEqual(detail["task"]["kind"], kind)
            self.assertEqual(detail["task"]["status"], "succeeded")
            self.assertEqual(detail["task"]["client_id"], CLIENT_A)

            page.evaluate("() => { const banner = document.getElementById('pgHistRetrySuccess'); if (banner) banner.hidden = true; }")
            self._open_retry(page, orig_id)
            page.click("#pgHistRetryConfirmBtn")
            replay_id = self._wait_retry_success(page)
            self.assertEqual(replay_id, new_id)
            self._drain()
            self.assertEqual(self._task_ids(), ids)
            self.assertEqual(self.upstream.count() - before, 1)
        finally:
            ctx.close()

    def test_07_video_history_retry_uses_real_videos_endpoint(self):
        self._assert_kind_retry_from_history("video")

    def test_08_audio_history_retry_uses_real_audio_endpoint(self):
        self._assert_kind_retry_from_history("audio")

    def test_09_two_pages_confirm_same_task_creates_one_retry(self):
        prompt = "retry-two-pages-same-task"
        orig_id = self._create_failed_task(prompt, CLIENT_A)
        before = self.upstream.count()
        self.upstream.delay_sec = 0.25
        captured: list[dict] = []
        capture_lock = threading.Lock()

        ctx1, page1 = self._new_page()
        ctx2, page2 = self._new_page()
        try:
            def on_request(req):
                if req.method == "POST" and req.url.endswith("/v1/images/tasks"):
                    with capture_lock:
                        captured.append(
                            {
                                "idempotency_key": req.headers.get("idempotency-key"),
                                "client_id": req.headers.get("x-client-id"),
                            }
                        )

            page1.on("request", on_request)
            page2.on("request", on_request)
            self._open_retry(page1, orig_id)
            self._open_retry(page2, orig_id)
            self.assertEqual(page1.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")
            self.assertEqual(page2.text_content("#pgHistRetryIdempKey"), f"retry:{orig_id}")

            page1.locator("#pgHistRetryConfirmBtn").click()
            page2.locator("#pgHistRetryConfirmBtn").click()
            new_id_1 = self._wait_retry_success(page1)
            new_id_2 = self._wait_retry_success(page2)
            self._drain()

            self.assertEqual(new_id_1, new_id_2)
            self.assertEqual(self._task_ids(), {orig_id, new_id_1})
            self.assertEqual(self.upstream.count() - before, 1)
            self.assertEqual(len(captured), 2)
            self.assertEqual({item["idempotency_key"] for item in captured}, {f"retry:{orig_id}"})
            self.assertEqual({item["client_id"] for item in captured}, {CLIENT_A})
        finally:
            self.upstream.delay_sec = 0.0
            ctx1.close()
            ctx2.close()

    def test_10_subkey_failed_task_console_master_key_retry_and_subkey_409(self):
        prompt = "subkey-created-failed-task-prompt"
        sub = api_keys.create_key(self.db_path, name="subkey-retry-scope", client_id=CLIENT_A)
        self.assertEqual(sub["client_id"], CLIENT_A)

        # 1) 子 Key 创建失败任务（首次触发 1 次模拟上游调用）
        self.upstream.fail_prompts.add(prompt)
        status, created = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": prompt},
            headers={"Authorization": f"Bearer {sub['api_key']}"},
        )
        self.assertEqual(status, 200, created)
        sub_orig_id = created["id"]
        self._drain()
        self.upstream.fail_prompts.discard(prompt)
        self.assertEqual(self.upstream.count(), 1)

        detail_status, detail = self._http_console(f"/api/v1-gateway/history/{sub_orig_id}")
        self.assertEqual(detail_status, 200, detail)
        self.assertEqual(detail["task"]["status"], "failed")
        self.assertEqual(detail["task"]["client_id"], CLIENT_A)
        self.assertTrue(detail["task"]["retry_preview"]["can_retry"])
        self.assertEqual(detail["task"]["retry_preview"]["idempotency_key"], f"retry:{sub_orig_id}")

        # 2) 控制台主 Key 首次明确确认重试：应使用 retry:<真实ID> + 原 X-Client-Id，新提交 1 单
        ctx, page = self._new_page()
        captured: list[dict] = []
        try:
            def on_request(req):
                if req.method == "POST" and req.url.endswith("/v1/images/tasks"):
                    captured.append(
                        {
                            "auth": req.headers.get("authorization"),
                            "idempotency_key": req.headers.get("idempotency-key"),
                            "client_id": req.headers.get("x-client-id"),
                            "body": json.loads(req.post_data or "{}"),
                        }
                    )

            page.on("request", on_request)
            self._open_retry(page, sub_orig_id)
            self.assertEqual(page.text_content("#pgHistRetryIdempKey"), f"retry:{sub_orig_id}")
            self.assertIn(CLIENT_A, page.locator("#pgHistRetryBody").inner_text())
            page.click("#pgHistRetryConfirmBtn")
            retry_id = self._wait_retry_success(page)
            self._drain()

            self.assertNotEqual(retry_id, sub_orig_id)
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["auth"], f"Bearer {FAKE_V1_KEY}")
            self.assertEqual(captured[0]["idempotency_key"], f"retry:{sub_orig_id}")
            self.assertEqual(captured[0]["client_id"], CLIENT_A)
            self.assertEqual(self._task_ids(), {sub_orig_id, retry_id})
            self.assertEqual(self.upstream.count(), 2)

            # 3) 重复点击确认重试：复用同一键，仅保留同一新单，模拟上游次数不增加
            page.evaluate("() => { const b = document.getElementById('pgHistRetrySuccess'); if (b) b.hidden = true; }")
            self._open_retry(page, sub_orig_id)
            page.click("#pgHistRetryConfirmBtn")
            replay_id = self._wait_retry_success(page)
            self._drain()
            self.assertEqual(replay_id, retry_id)
            self.assertEqual(len(captured), 2)
            self.assertEqual(captured[1]["idempotency_key"], f"retry:{sub_orig_id}")
            self.assertEqual(captured[1]["client_id"], CLIENT_A)
            self.assertEqual(self._task_ids(), {sub_orig_id, retry_id})
            self.assertEqual(self.upstream.count(), 2)
        finally:
            ctx.close()

        # 4) 原子 Key 使用与控制台首次重试完全相同的请求体、client_id 和幂等键（仅授权主体不同）-> 409 且不泄漏 retry_id
        same_body_status, same_body_resp = self._http(
            "/v1/images/tasks",
            captured[0]["body"],
            headers={
                "Authorization": f"Bearer {sub['api_key']}",
                "X-Client-Id": CLIENT_A,
                "Idempotency-Key": f"retry:{sub_orig_id}",
            },
        )
        self.assertEqual(same_body_status, 409, same_body_resp)
        self.assertNotIn(retry_id, json.dumps(same_body_resp, ensure_ascii=False))
        self.assertEqual(self._task_ids(), {sub_orig_id, retry_id})
        self.assertEqual(self.upstream.count(), 2)

        # 5) 保留异体覆盖：原子 Key 用同一重试键提交不同载荷 -> 同样返回 409，不新增单、不调用上游
        conflict_status, conflict_body = self._http(
            "/v1/images/tasks",
            {"model": MODEL_REF, "prompt": "different-prompt-from-subkey-same-retry-key"},
            headers={
                "Authorization": f"Bearer {sub['api_key']}",
                "Idempotency-Key": f"retry:{sub_orig_id}",
            },
        )
        self.assertEqual(conflict_status, 409, conflict_body)
        self.assertNotIn(retry_id, json.dumps(conflict_body, ensure_ascii=False))
        self.assertEqual(self._task_ids(), {sub_orig_id, retry_id})
        self.assertEqual(self.upstream.count(), 2)


if __name__ == "__main__":
    unittest.main()
