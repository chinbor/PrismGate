# -*- coding: utf-8 -*-
"""隔离 Playwright + Edge UI 回归验证：受保护媒体页内预览、桌面桥受控保存与非桌面显式授权。

完全使用临时目录、临时 SQLite、临时资产目录、随机回环端口与假凭据运行真实 app.ManagerRequestHandler，
不触碰在线客户端、真实配置或任何上游。
"""
from __future__ import annotations

import base64
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright

import app as gm_app
from core import api_keys, asset_store, v1_gateway, v1_task_store

# 1x1 合法 PNG（便于浏览器真实解码渲染验证 naturalWidth > 0）
SAMPLE_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


class ProtectedMediaUiE2ETests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_dir = self.tmp / "databases"
        self.db_dir.mkdir(parents=True)
        self.db_path = self.db_dir / "v1-tasks.db"
        self.assets_dir = self.tmp / "assets"

        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path))
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()

        b64 = base64.b64encode(SAMPLE_PNG_BYTES).decode("ascii")
        self.asset = asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            f"data:image/png;base64,{b64}",
            kind="image",
            task_id="ui-media-task-1",
            service="aistudio2api",
            model="demo-img",
        )
        self.aid = self.asset["id"]
        self.task = {
            "id": "ui-media-task-1",
            "kind": "image",
            "status": "succeeded",
            "model": "demo-img",
            "service": "aistudio2api",
            "prompt": "isolated ui media preview test",
            "created_at": time.time(),
            "updated_at": time.time(),
            "media": {"images": [f"/api/v1-gateway/assets/{self.aid}"], "videos": [], "audios": []},
        }
        v1_task_store.persist_task(str(self.db_path), self.task)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS[self.task["id"]] = self.task

        self.sub_key = api_keys.create_key(str(self.db_path), name="IsolatedBrowser", client_id="browser-test")
        self.settings_patch = patch.dict(
            gm_app._SETTINGS,
            {"require_v1_auth": True, "v1_api_key": "fake-master-key-never-exposed", "v1_cors_allowed_origins": []},
        )
        self.settings_patch.start()
        self.addCleanup(self.settings_patch.stop)

        # 隔离 /api/status 与 /api/v1-gateway，避免后台探测本机服务或展示主 Key
        self.status_patch = patch.object(
            gm_app,
            "get_fast_status",
            return_value={
                "seq": 1,
                "timestamp": "10:00:00",
                "running_count": 0,
                "total_count": 0,
                "model_total": 0,
                "services": [],
                "colab": {"installed": False, "authenticated": False, "active_sessions": 0},
            },
        )
        self.status_patch.start()
        self.addCleanup(self.status_patch.stop)

        self.gw_info_patch = patch.object(
            gm_app,
            "_v1_gateway_info",
            return_value={
                "base_url": "http://127.0.0.1:18999",
                "openai_base_url": "http://127.0.0.1:18999/v1",
                "api_key": "",
                "auth_required": True,
                "cors_allowed_origins": [],
                "max_concurrent": 4,
                "model_total": 0,
                "models_by_category": {},
                "models_by_gateway": {},
                "endpoints": [],
            },
        )
        self.gw_info_patch.start()
        self.addCleanup(self.gw_info_patch.stop)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        self.port = self.server.server_port
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.worker.join)
        self.addCleanup(self.server.shutdown)

    def tearDown(self):
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

    def _open_detail(self, page):
        page.goto(self.base_url + "/", wait_until="domcontentloaded")
        page.wait_for_selector("#btnV1Gateway", timeout=10000)
        page.click("#btnV1Gateway")
        page.wait_for_selector("#v1Overlay.show", timeout=10000)
        page.locator("#v1TabHistory").click()
        page.wait_for_selector(".pg-hist-detail-btn", timeout=10000)
        page.locator(".pg-hist-detail-btn").first.click()
        page.wait_for_selector(".pg-hist-asset-preview-btn", timeout=10000)

    def test_desktop_bridge_inline_preview_and_controlled_save(self):
        bridge = gm_app.DesktopAssetBridge(lambda: str(self.db_path), lambda: None)
        preview_payload = bridge.preview_asset(self.aid)
        self.assertTrue(preview_payload["ok"])

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="msedge", headless=True)
            try:
                page = browser.new_page(viewport={"width": 1200, "height": 760})
                # 注入模拟受信任 pywebview 桌面桥（返回真实 DesktopAssetBridge 预览载荷与受控保存响应）
                page.add_init_script(
                    f"""
                    window.__bridgeCalls = [];
                    window.pywebview = {{
                      api: {{
                        preview_asset: async (aid) => {{
                          window.__bridgeCalls.push({{ fn: 'preview_asset', aid }});
                          return {json_dumps_safe(preview_payload)};
                        }},
                        save_asset: async (aid) => {{
                          window.__bridgeCalls.push({{ fn: 'save_asset', aid }});
                          return {{ ok: true, file_name: 'saved_demo.png', size_bytes: {len(SAMPLE_PNG_BYTES)} }};
                        }}
                      }}
                    }};
                    """
                )
                self._open_detail(page)

                # 本地资产绝不渲染 target="_blank" 或直接下载链接
                self.assertEqual(page.locator("#pgHistDetailView .pg-hist-media-list a[target='_blank']").count(), 0)
                self.assertEqual(page.locator("#pgHistDetailView .pg-hist-media-list a[download]").count(), 0)

                # 点击页内预览 -> 走受信任桌面桥并在页内渲染真实 PNG（blob: URL）
                page.locator(".pg-hist-asset-preview-btn").first.click()
                page.wait_for_function(
                    "() => { const img = document.querySelector('#pgHistAssetPreviewStage img'); return img && img.complete && img.naturalWidth > 0 && img.src.startsWith('blob:'); }",
                    timeout=10000,
                )

                # 点击保存到本地 -> 走受信任桌面桥 save_asset
                page.locator(".pg-hist-asset-save-btn").first.click()
                page.wait_for_function(
                    "() => (document.querySelector('#pgHistAssetPreviewStatus')?.textContent || '').includes('saved_demo.png')",
                    timeout=10000,
                )

                calls = page.evaluate("() => window.__bridgeCalls")
                self.assertEqual([c["fn"] for c in calls], ["preview_asset", "save_asset"])
                self.assertTrue(all(c["aid"] == self.aid for c in calls))

                # 确认页面、URL 与浏览器存储均未泄露主 Key
                leaked = page.evaluate(
                    """() => ({
                      href: location.href,
                      htmlHasMaster: document.documentElement.innerHTML.includes('fake-master-key-never-exposed'),
                      lsLen: localStorage.length,
                      ssLen: sessionStorage.length
                    })"""
                )
                self.assertNotIn("fake-master-key", leaked["href"])
                self.assertFalse(leaked["htmlHasMaster"])
            finally:
                browser.close()

    def test_browser_mode_requires_explicit_key_without_leaking_master_key(self):
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="msedge", headless=True)
            try:
                page = browser.new_page(viewport={"width": 1200, "height": 760})
                asset_requests: list[dict] = []
                page.on(
                    "request",
                    lambda req: asset_requests.append({"url": req.url, "auth": req.headers.get("authorization")})
                    if "/v1/assets/" in req.url
                    else None,
                )

                self._open_detail(page)

                # 非桌面浏览器首次点击页内预览：无免密 Cookie，后端返回 401 -> 弹出页内显式凭据输入框
                page.locator(".pg-hist-asset-preview-btn").first.click()
                page.wait_for_selector("#pgHistAssetAuthBox:not([hidden])", timeout=10000)

                # 输入有效子 Key 后确认继续 -> 页内成功渲染图片，且凭据只走 Authorization 头，不进 URL/存储
                page.fill("#pgHistAssetTokenInput", self.sub_key["api_key"])
                page.locator("#pgHistAssetTokenApply").click()
                page.wait_for_function(
                    "() => { const img = document.querySelector('#pgHistAssetPreviewStage img'); return img && img.complete && img.naturalWidth > 0 && img.src.startsWith('blob:'); }",
                    timeout=10000,
                )

                self.assertGreaterEqual(len(asset_requests), 2)
                self.assertIsNone(asset_requests[0]["auth"])
                self.assertEqual(asset_requests[-1]["auth"], f"Bearer {self.sub_key['api_key']}")
                self.assertTrue(all("?" not in r["url"] and self.sub_key["api_key"] not in r["url"] for r in asset_requests))

                # 确认输入框已清空、存储无凭据
                storage_check = page.evaluate(
                    """(tok) => ({
                      inputVal: document.querySelector('#pgHistAssetTokenInput')?.value || '',
                      inLs: JSON.stringify(localStorage).includes(tok),
                      inSs: JSON.stringify(sessionStorage).includes(tok),
                      inHtml: document.documentElement.innerHTML.includes(tok)
                    })""",
                    self.sub_key["api_key"],
                )
                self.assertEqual(storage_check["inputVal"], "")
                self.assertFalse(storage_check["inLs"])
                self.assertFalse(storage_check["inSs"])
                self.assertFalse(storage_check["inHtml"])
            finally:
                browser.close()


def json_dumps_safe(obj) -> str:
    import json

    return json.dumps(obj, ensure_ascii=False)


if __name__ == "__main__":
    unittest.main()
