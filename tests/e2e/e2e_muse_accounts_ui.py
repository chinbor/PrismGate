# -*- coding: utf-8 -*-
"""独立隔离 E2E 测试：PrismGate 原生 Muse 多账号托管 UI（Playwright + Edge + 模拟后端）。

不依赖后端实现、不修改配置或真实账号、不连接任何在线客户端：
1. 首页凭据异常与新手引导均直接打开指定 Muse 页签，且仅调用只读 list，绝不自动触发保活/检测；
2. 每号展示标签与短 ID、当前健康与保活历史（明确「上次成功保活」）、临期/待续签、视频可用与冷却独立展示、缺失不臆造；
3. 添加/更新登录引导（含目标标签+ID、1.0.4 起支持指定更新、旧版仅新增、勿误判成功）；
4. 下载扩展与高级后台均通过 /api/open 由桌面系统浏览器打开；
5. 单号检测、立即保活、全部保活、行内重命名、启停、二次确认删除（默认焦点取消、Esc 只关确认框不删、确认才删并联动首页）；
6. 面板打开时轮询检测新增与状态变化、离线错误展示与恢复联动首页、关闭后停止轮询；
7. 1100×660 桌面紧凑视口 + 深浅双主题下无横向溢出。
"""
from __future__ import annotations

import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"


class _MockMuseState:
    def __init__(self, port: int) -> None:
        self.lock = threading.Lock()
        self.port = port
        self.reset()

    def reset(self) -> None:
        now = int(time.time())
        with self.lock:
            self.offline_mode = False
            self.offline_status = 503
            self.offline_error = "Muse2API 当前离线（模拟）"
            self.extension_url = "/admin/extension"
            self.admin_url = "http://127.0.0.1:18610/"
            self.next_test_502 = False
            self.keepalive_all_summary: dict | None = None
            self.keepalive_all_partial = False
            self.home_muse_extra: dict = {}
            self.status_calls = 0
            self.open_urls: list[str] = []
            self.muse_actions: list[tuple[str, dict]] = []
            self.home_muse_state = "err"
            self.home_muse_summary = "1/3 就绪 · 含临期与异常账号"
            self.accounts: list[dict] = [
                {
                    "id": "muse_alpha_11223344",
                    "label": "主力一号",
                    "enabled": True,
                    "state": "ok",
                    "usable": True,
                    "video_usable": True,
                    "expires_at": now + 14 * 86400,
                    "video_cooldown_until": None,
                    "one_tap_due": False,
                    "last_keepalive_at": now - 600,
                    "last_keepalive_status": "ok",
                    "reason": "",
                },
                {
                    "id": "muse_beta_55667788",
                    "label": "视频冷却号",
                    "enabled": True,
                    "state": "warn",
                    "usable": True,
                    "video_usable": False,
                    "expires_at": now + 3600,
                    "video_cooldown_until": now + 2400,
                    "one_tap_due": True,
                    "last_keepalive_at": now - 7200,
                    "last_keepalive_status": "ok",
                    "reason": "会话临近到期",
                },
                {
                    "id": "muse_missing_9900aabb",
                    "label": "未知字段号",
                    "enabled": True,
                    "state": "unknown",
                    "usable": None,
                    "video_usable": None,
                    "expires_at": None,
                    "video_cooldown_until": None,
                    "one_tap_due": None,
                    "last_keepalive_at": None,
                    "last_keepalive_status": None,
                    "reason": "",
                },
            ]

    def build_status(self) -> dict:
        with self.lock:
            self.status_calls += 1
            m_state = self.home_muse_state
            m_summary = self.home_muse_summary
            m_extra = dict(self.home_muse_extra)
        muse_account = {"state": m_state, "summary": m_summary}
        muse_account.update(m_extra)
        return {
            "seq": self.status_calls,
            "timestamp": "10:45:00",
            "running_count": 2,
            "total_count": 2,
            "model_total": 12,
            "proxy_url": "",
            "watchdog_enabled": True,
            "services": [
                {
                    "id": "aistudio2api",
                    "name": "AIStudio2API",
                    "port": 2048,
                    "running": True,
                    "mem_mb": 40,
                    "autostart": True,
                    "admin_url": "http://127.0.0.1:2048/",
                    "account": {"state": "ok", "summary": "正常"},
                },
                {
                    "id": "muse2api",
                    "name": "Muse2API",
                    "port": 18610,
                    "running": True,
                    "mem_mb": 34,
                    "autostart": True,
                    "admin_url": "http://127.0.0.1:18610/",
                    "account": muse_account,
                },
            ],
            "colab": {
                "installed": False,
                "authenticated": False,
                "state": "off",
                "summary": "未安装",
                "accounts": [],
            },
        }


def _make_handler(state: _MockMuseState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_bytes(self, code: int, body: bytes, ctype: str) -> None:
            try:
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                return

        def _send_json(self, code: int, obj: dict) -> None:
            self._send_bytes(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self._send_bytes(200, (UI_DIR / "index.html").read_bytes(), "text/html; charset=utf-8")
                return
            if path in ("/style.css", "/app.js", "/nav.js", "/plugins.js", "/plugins.css", "/history.css", "/history.js", "/access.css", "/access.js", "/model_details.css", "/model_details.js", "/ops.js"):
                mime = "text/css" if path.endswith(".css") else "application/javascript"
                self._send_bytes(200, (UI_DIR / path[1:]).read_bytes(), mime + "; charset=utf-8")
                return
            if path == "/logo.png":
                logo = BASE_DIR / "assets" / "logo.png"
                self._send_bytes(200, logo.read_bytes() if logo.exists() else b"", "image/png")
                return
            if path == "/api/status":
                self._send_json(200, state.build_status())
                return
            if path == "/api/preflight":
                self._send_json(200, {"ok": True, "summary": {"pass": 4, "warn": 0, "error": 0}, "checks": []})
                return
            if path == "/api/account-sync":
                self._send_json(200, {"ok": True, "state": {"chrome_available": True, "healing": False, "accounts": []}})
                return
            if path == "/api/logs":
                self._send_json(200, {"ok": True, "text": ""})
                return
            self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8") or "{}")

            if path == "/api/open":
                with state.lock:
                    if payload.get("kind") == "url" and payload.get("target"):
                        state.open_urls.append(str(payload["target"]))
                self._send_json(200, {"ok": True})
                return

            if path.startswith("/api/muse-accounts/"):
                action = path.rsplit("/", 1)[-1]
                now = int(time.time())
                with state.lock:
                    state.muse_actions.append((action, payload))
                    if state.offline_mode:
                        self._send_json(state.offline_status, {"ok": False, "error": state.offline_error})
                        return
                    if action == "list":
                        pass
                    elif action == "rename":
                        for acc in state.accounts:
                            if acc["id"] == payload.get("id"):
                                acc["label"] = str(payload.get("label") or acc["label"])
                    elif action == "enable":
                        for acc in state.accounts:
                            if acc["id"] == payload.get("id"):
                                en = bool(payload.get("enabled"))
                                acc["enabled"] = en
                                acc["state"] = "ok" if en else "disabled"
                    elif action == "delete":
                        state.accounts = [a for a in state.accounts if a["id"] != payload.get("id")]
                    elif action == "test":
                        if state.next_test_502:
                            state.next_test_502 = False
                            for acc in state.accounts:
                                if acc["id"] == payload.get("id"):
                                    acc["last_keepalive_status"] = "busy"
                            self._send_json(502, {"ok": False, "error": "账号会话测试未确认，请稍后重试"})
                            return
                        for acc in state.accounts:
                            if acc["id"] == payload.get("id"):
                                acc["state"] = "ok"
                                acc["usable"] = True
                                acc["reason"] = "单号检测通过"
                    elif action == "keepalive":
                        for acc in state.accounts:
                            if acc["id"] == payload.get("id"):
                                acc["last_keepalive_at"] = now
                                acc["last_keepalive_status"] = "ok"
                                acc["expires_at"] = now + 20 * 86400
                                acc["one_tap_due"] = False
                                acc["state"] = "ok"
                    elif action == "keepalive-all":
                        for acc in state.accounts:
                            if acc.get("enabled"):
                                acc["last_keepalive_at"] = now
                                acc["last_keepalive_status"] = "ok"
                        state.home_muse_state = "ok"
                        state.home_muse_summary = "全部就绪"
                    else:
                        self._send_json(400, {"ok": False, "error": "未知操作"})
                        return

                    resp = {
                        "ok": True,
                        "accounts": [dict(a) for a in state.accounts],
                        "extension_url": state.extension_url,
                        "admin_url": state.admin_url,
                        "checked_at": now,
                    }
                    if action == "keepalive-all" and state.keepalive_all_summary is not None:
                        resp["summary"] = dict(state.keepalive_all_summary)
                        resp["partial"] = bool(state.keepalive_all_partial)
                self._send_json(200, resp)
                return

            self._send_json(404, {"ok": False, "error": "not found"})

    return Handler


class MuseAccountsUiE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockMuseState(0)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.state.port = cls.server.server_port
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

        cls.pw = sync_playwright().start()
        try:
            cls.browser = cls.pw.chromium.launch(channel="msedge", headless=True)
        except Exception:
            cls.browser = cls.pw.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            cls.browser.close()
        except Exception:
            pass
        try:
            cls.pw.stop()
        except Exception:
            pass
        try:
            cls.server.shutdown()
            cls.server.server_close()
        except Exception:
            pass

    def _new_page(self):
        ctx = self.browser.new_context(viewport={"width": 1100, "height": 660})
        page = ctx.new_page()
        page.goto(self.base_url, wait_until="domcontentloaded")
        page.wait_for_selector("tbody#tbody tr")
        return ctx, page

    def _return_to_overview(self, page) -> None:
        close_btn = page.locator("#accountSyncModal .pg-page-close")
        self.assertTrue(close_btn.is_visible(), "账号页应显示可见的「返回概览」按钮")
        self.assertEqual(close_btn.inner_text().strip(), "返回概览")
        self.assertEqual(page.locator("#accountSyncModal button:has-text('关闭')").count(), 0)
        close_btn.click()
        page.wait_for_function("() => !document.getElementById('accountSyncModal').classList.contains('show')")
        page.wait_for_function(
            "() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'"
        )
        self.assertEqual(page.locator("body").get_attribute("data-pg-view"), "overview")
        self.assertTrue(page.locator("#desktopNav").is_visible())
        self.assertTrue(page.locator("tbody#tbody").is_visible())

    def test_01_home_and_onboarding_entries_and_full_muse_actions(self) -> None:
        self.state.reset()
        ctx, page = self._new_page()
        try:
            # 1) 首页异常清单直达 Muse 页签
            page.wait_for_selector("#btnIssuesPill:not([hidden])")
            page.click("#btnIssuesPill")
            page.locator(".issue-item[data-issue-id='cred:muse2api'] .issue-item-main").click()
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("#museAccountPanel:not([hidden])")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_11223344']")
            self.assertEqual(page.locator("#accountTabMuse").get_attribute("aria-selected"), "true")
            self.assertFalse(page.locator("#googleAccountPanel").is_visible())

            # 仅调用 list，绝未自动触发 test / keepalive / keepalive-all
            with self.state.lock:
                actions = [a for a, _ in self.state.muse_actions]
            self.assertTrue(actions and all(a == "list" for a in actions), f"不应自动触发保活或检测: {actions}")

            # 1.5) 顶部帮助默认收起、按钮语义与上次动作/当前状态分离
            self.assertIsNone(page.locator("#museAccountPanel details.ui-collapse").first.get_attribute("open"))
            self.assertEqual(page.locator("#btnMuseReload").inner_text().strip(), "刷新列表")
            self.assertEqual(page.locator("#btnMuseKeepaliveAll").inner_text().strip(), "全部尝试续期")
            card_a_html = page.locator("[data-muse-account-id='muse_alpha_11223344']").inner_html()
            self.assertIn("检测可用性", card_a_html)
            self.assertIn("尝试续期", card_a_html)
            self.assertIn("不承诺不续期", card_a_html)
            self.assertNotIn("不会续期", card_a_html)
            self.assertIn("当前状态", card_a_html)
            self.assertIn("上次动作（保活）", card_a_html)

            # 2) 验证每号渲染：短 ID、保活历史文案、临期、视频冷却单独展示、缺失不臆造、无凭证输入框
            self.assertEqual(page.locator("#museAccountPanel input[type='password'], #museAccountPanel textarea").count(), 0)
            card_a = page.locator("[data-muse-account-id='muse_alpha_11223344']").inner_text()
            self.assertIn("主力一号", card_a)
            self.assertIn("#muse_alp", card_a)
            self.assertIn("视频可用", card_a)
            self.assertIn("上次成功保活", card_a)

            card_b = page.locator("[data-muse-account-id='muse_beta_55667788']").inner_text()
            self.assertIn("临期 · 待续签", card_b)
            self.assertIn("冷却中", card_b)
            self.assertIn("成功（历史）", card_b)
            self.assertEqual(page.locator("[data-muse-account-id='muse_beta_55667788'] .pg-badge-ok").count(), 0)

            card_c = page.locator("[data-muse-account-id='muse_missing_9900aabb']").inner_text()
            self.assertIn("可用性未上报", card_c)
            self.assertIn("有效期：未上报", card_c)
            self.assertIn("未上报视频可用与冷却状态", card_c)
            self.assertIn("上次成功保活 未记录", card_c)
            self.assertEqual(page.locator("[data-muse-account-id='muse_missing_9900aabb'] .pg-badge-ok").count(), 0)

            # 3) 下载扩展 & 高级后台均通过 /api/open（系统浏览器打开）
            page.click("#btnMuseDownloadExt")
            page.click("#btnMuseOpenAdmin")
            page.wait_for_function("() => true")
            time.sleep(0.15)
            with self.state.lock:
                opened = list(self.state.open_urls)
            self.assertIn("http://127.0.0.1:18610/admin/extension", opened)
            self.assertIn("http://127.0.0.1:18610/", opened)

            # 4) 更新登录引导：显示目标标签+短 ID+完整 ID + 1.0.4 起提示
            page.locator("[data-muse-account-id='muse_beta_55667788'] [data-pg-muse-action='guide-update']").click()
            page.wait_for_selector("#museGuideBox:not([hidden])")
            guide_text = page.locator("#museGuideBox").inner_text()
            self.assertIn("视频冷却号", guide_text)
            self.assertIn("muse_bet", guide_text)
            self.assertIn("muse_beta_55667788", guide_text)
            self.assertIn("1.0.4 起", guide_text)
            self.assertIn("旧版扩展", guide_text)

            # 5) 主动操作：单号检测、立即保活、全部保活、重命名、启停
            page.locator("[data-muse-account-id='muse_missing_9900aabb'] [data-pg-muse-action='test']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_missing_9900aabb\"]').innerText.includes('单号检测通过')"
            )
            page.locator("[data-muse-account-id='muse_beta_55667788'] [data-pg-muse-action='keepalive']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_beta_55667788\"]').getAttribute('data-pg-live-status') === 'ok'"
            )
            page.click("#btnMuseKeepaliveAll")
            page.wait_for_function("() => document.getElementById('btnIssuesPill').hidden === true")

            # 行内重命名
            page.locator("[data-muse-account-id='muse_alpha_11223344'] [data-pg-muse-action='rename-start']").click()
            page.fill("#museRenameInput", "主力改名一号")
            page.keyboard.press("Enter")
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_11223344\"]').innerText.includes('主力改名一号')"
            )

            # 停用 -> 启用
            page.locator("[data-muse-account-id='muse_alpha_11223344'] [data-pg-muse-action='toggle']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_11223344\"]').getAttribute('data-muse-enabled') === '0'"
            )
            self.assertEqual(page.locator("[data-muse-account-id='muse_alpha_11223344'] .pg-badge-ok").count(), 0)

            # 6) 二次确认删除：默认焦点取消、Esc 只关确认框不删、确认后删除
            page.locator("[data-muse-account-id='muse_missing_9900aabb'] [data-pg-muse-action='delete']").click()
            page.wait_for_selector("#pgMuseDeleteOverlay.show")
            self.assertEqual(page.evaluate("() => document.activeElement && document.activeElement.id"), "pgBtnCancelMuseDelete")
            page.keyboard.press("Escape")
            page.wait_for_function("() => !document.getElementById('pgMuseDeleteOverlay').classList.contains('show')")
            self.assertTrue(page.locator("#accountSyncModal").evaluate("el => el.classList.contains('show')"))
            self.assertEqual(page.locator("[data-muse-account-id='muse_missing_9900aabb']").count(), 1)

            page.locator("[data-muse-account-id='muse_missing_9900aabb'] [data-pg-muse-action='delete']").click()
            page.wait_for_selector("#pgMuseDeleteOverlay.show")
            page.click("#pgBtnConfirmMuseDelete")
            page.wait_for_function("() => !document.querySelector('[data-muse-account-id=\"muse_missing_9900aabb\"]')")

            # 返回概览后验证不再轮询，且导航回到概览
            self._return_to_overview(page)
            with self.state.lock:
                list_count_after_close = sum(1 for a, _ in self.state.muse_actions if a == "list")
            time.sleep(0.3)
            with self.state.lock:
                self.assertEqual(
                    sum(1 for a, _ in self.state.muse_actions if a == "list"),
                    list_count_after_close,
                )

            # 7) 新手引导入口直达 Muse 页签
            page.evaluate("() => { const b = document.getElementById('onboardingBanner'); if (b) b.style.display = 'flex'; }")
            page.locator("#onboardingBanner [data-pg-action='open-muse']").click()
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("#museAccountPanel:not([hidden])")
            self.assertEqual(page.locator("#accountTabMuse").get_attribute("aria-selected"), "true")
        finally:
            ctx.close()

    def test_02_polling_detection_offline_recovery_and_themes_1100x660(self) -> None:
        self.state.reset()
        ctx, page = self._new_page()
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_11223344']")

            # 打开更新引导，验证轮询检测到新增号时给出旧版扩展警告而不是误判成功
            page.locator("[data-muse-account-id='muse_beta_55667788'] [data-pg-muse-action='guide-update']").click()
            page.wait_for_selector("#museGuideBox:not([hidden])")

            now = int(time.time())
            with self.state.lock:
                self.state.accounts.append({
                    "id": "muse_polled_new_01",
                    "label": "轮询新号",
                    "enabled": True,
                    "state": "ok",
                    "usable": True,
                    "video_usable": True,
                    "expires_at": now + 864000,
                    "video_cooldown_until": None,
                    "one_tap_due": False,
                    "last_keepalive_at": None,
                    "last_keepalive_status": None,
                    "reason": "",
                })

            # 等待自然轮询（约 4 秒）捕获新增账号
            page.wait_for_selector("[data-muse-account-id='muse_polled_new_01']", timeout=10000)
            page.wait_for_selector("[data-muse-guide-notice='warn']", timeout=5000)
            self.assertIn("尚未更新", page.locator("#museGuideBox").inner_text())

            # 仅时间变化不视为授权成功：更新冷却号有效期但保持 warn -> 必须提示 warn 引导核验
            with self.state.lock:
                for acc in self.state.accounts:
                    if acc["id"] == "muse_beta_55667788":
                        acc["expires_at"] = now + 86400 * 25
            page.locator("#museGuideBox [data-pg-muse-action='reload']").click()
            page.wait_for_function(
                "() => (document.getElementById('museGuideBox') || {}).innerText.includes('不能仅凭时间变化视为授权成功')",
                timeout=5000,
            )
            self.assertIn("不能仅凭时间变化视为授权成功", page.locator("#museGuideBox").inner_text())

            # 网络超时（504）区分：明确提示网络错误而非账号失效
            with self.state.lock:
                self.state.offline_mode = True
                self.state.offline_status = 504
                self.state.offline_error = "请求 Muse2API 超时（模拟）"
            page.click("#btnMuseReload")
            page.wait_for_selector("#museErrorBox:not([hidden])")
            self.assertEqual(page.locator("#museErrorBox").get_attribute("data-muse-error-kind"), "network")
            self.assertIn("网络或连接错误（非账号失效）", page.locator("#museErrorTitle").inner_text())

            # 离线错误展示与恢复
            with self.state.lock:
                self.state.offline_mode = True
                self.state.offline_status = 503
                self.state.offline_error = "Muse2API 当前离线（模拟）"
            page.click("#btnMuseReload")
            page.wait_for_function(
                "() => (document.getElementById('museErrorText') || {}).innerText.includes('Muse2API 当前离线（模拟）')",
                timeout=5000,
            )
            self.assertIn("Muse2API 当前离线（模拟）", page.locator("#museErrorText").inner_text())

            with self.state.lock:
                self.state.offline_mode = False
            page.click("#btnMuseRetry")
            page.wait_for_function("() => document.getElementById('museErrorBox').hidden === true")

            # 深浅双主题 + 1100×660 与窄窗 720×660 视口均无横向溢出（含引导展开与删除确认框）
            for vp in ({"width": 1100, "height": 660}, {"width": 720, "height": 660}):
                page.set_viewport_size(vp)
                for theme in ("dark", "light"):
                    page.evaluate("(t) => document.documentElement.setAttribute('data-theme', t)", theme)
                    no_overflow = page.evaluate(
                        """() => {
                          const body = document.querySelector('#accountSyncModal .modal-body');
                          return body.scrollWidth <= body.clientWidth + 2;
                        }"""
                    )
                    self.assertTrue(no_overflow, f"{theme} 主题 {vp['width']}x{vp['height']} 下 Muse 账号面板存在横向溢出")

                    page.locator("[data-muse-account-id='muse_alpha_11223344'] [data-pg-muse-action='delete']").click()
                    page.wait_for_selector("#pgMuseDeleteOverlay.show")
                    dlg_metrics = page.evaluate(
                        """() => {
                          const dlg = document.querySelector('#pgMuseDeleteOverlay .pg-confirm-dialog');
                          const r = dlg.getBoundingClientRect();
                          return {
                            inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1,
                            noOverflow: dlg.scrollWidth <= dlg.clientWidth + 2,
                          };
                        }"""
                    )
                    self.assertTrue(dlg_metrics["inViewport"], f"{theme} {vp['width']}x{vp['height']} 删除确认框超出视口")
                    self.assertTrue(dlg_metrics["noOverflow"], f"{theme} {vp['width']}x{vp['height']} 删除确认框存在横向溢出")
                    page.click("#pgBtnCancelMuseDelete")
                    page.wait_for_function("() => !document.getElementById('pgMuseDeleteOverlay').classList.contains('show')")
        finally:
            ctx.close()

    def test_03_keepalive_summary_502_refresh_busy_chinese_trusted_urls_and_cooldown_home(self) -> None:
        self.state.reset()
        with self.state.lock:
            self.state.home_muse_state = "warn"
            self.state.home_muse_summary = "1/1 就绪 · 含临期/冷却告警"
            self.state.home_muse_extra = {
                "total": 1,
                "active": 1,
                "video_active": 0,
                "bad_accounts": [],
                "per_account": {
                    "muse_beta_55667788": {
                        "id": "muse_beta_55667788",
                        "label": "视频冷却号",
                        "state": "warn",
                        "healthy": True,
                        "usable": True,
                        "video_usable": False,
                        "reason": "video_cooldown",
                    }
                },
            }
        ctx, page = self._new_page()
        try:
            # 1) 首页仅视频冷却：不标凭据异常，新手引导认可已完成
            page.wait_for_selector("#btnIssuesPill:not([hidden])")
            page.click("#btnIssuesPill")
            issues_txt = page.locator("#issuesList").inner_text()
            self.assertNotIn("凭据异常", issues_txt)
            self.assertIn("Muse2API 视频通道冷却中", issues_txt)

            page.evaluate("() => { const b = document.getElementById('onboardingBanner'); if (b) b.style.display = 'flex'; }")
            self.assertEqual(page.locator("#onboardingBanner [data-pg-step='muse']").get_attribute("data-pg-step-status"), "done")

            # 点击视频冷却条目直达 Muse 页签
            page.locator(".issue-item[data-issue-id='cooldown:muse2api'] .issue-item-main").click()
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_11223344']")

            # 2) 单号检测返回 502 暂未确认 -> 立即只读 list 刷新、中文渲染 busy、保留原错误、绝不报服务离线
            with self.state.lock:
                self.state.next_test_502 = True
            page.locator("[data-muse-account-id='muse_alpha_11223344'] [data-pg-muse-action='test']").click()
            page.wait_for_selector("#museErrorBox:not([hidden])")
            self.assertIn("账号会话测试未确认", page.locator("#museErrorText").inner_text())
            self.assertNotIn("离线", page.locator("#museErrorTitle").inner_text())
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_11223344\"]').innerText.includes('忙碌中')"
            )

            # 3) keepalive-all 返回五计数混合汇总与 partial=true -> 清晰展示全部计数且标红/告警
            with self.state.lock:
                self.state.keepalive_all_summary = {
                    "succeeded": 1,
                    "failed": 1,
                    "busy": 1,
                    "skipped": 1,
                    "unknown": 1,
                }
                self.state.keepalive_all_partial = True
            page.click("#btnMuseKeepaliveAll")
            page.wait_for_selector("#museKeepaliveSummaryBox:not([hidden])")
            sum_txt = page.locator("#museKeepaliveSummaryBox").inner_text()
            for kw in ("部分失败", "成功 1", "失败 1", "未确认 1", "忙碌 1", "跳过 1"):
                self.assertIn(kw, sum_txt)
            self.assertEqual(page.locator("#museKeepaliveSummaryBox").get_attribute("data-muse-keepalive-summary-tone"), "warn")

            # 4) 严格限制扩展与后台链接：服务端返回非法外链时阻止打开 /api/open
            with self.state.lock:
                self.state.extension_url = "https://evil.example/admin/extension"
                self.state.admin_url = "http://127.0.0.1:9999/"
                self.state.open_urls.clear()
            page.click("#btnMuseReload")
            page.wait_for_function("() => !document.getElementById('btnMuseReload').disabled")
            page.click("#btnMuseDownloadExt")
            page.click("#btnMuseOpenAdmin")
            time.sleep(0.15)
            with self.state.lock:
                self.assertEqual(self.state.open_urls, [], "非法外链或非预期端口必须被拦截，不得调用 /api/open")
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()
