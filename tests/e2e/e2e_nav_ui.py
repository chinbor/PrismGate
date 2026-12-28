# -*- coding: utf-8 -*-
"""第一批桌面导航与概览的隔离 Playwright 回归。

使用临时端口与假数据托管真实 ui/ 资源，不连接真实服务、账号或付费接口。
覆盖五入口往返、空状态、异常状态、密钥默认隐藏、1100×660 / 1360×820 无整页溢出。
"""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"
SHOT_DIR = Path.home() / "AppData" / "Local" / "Temp" / "prismgate-ui-nav-batch6"


def _services(mode="ok"):
    rows = [
        ("aistudio2api", "AIStudio2API", 2048, True, {"state": "ok", "summary": "2 个正常账号"}),
        ("gemini2api", "Gemini2API", 8007, True, {"state": "ok", "summary": "1 个正常账号"}),
        ("flowmusic2api", "FlowMusic2API", 8008, True, {"state": "ok", "summary": "正常 · 180 积分", "credits": 180}),
        ("flow2api", "Flow2API", 8009, True, {"state": "ok", "summary": "正常 · 320 积分", "credits": 320}),
        ("vids2api", "Vids2API", 8687, True, {"state": "ok", "summary": "1 个正常账号"}),
        ("muse2api", "Muse2API", 18610, True, {"state": "ok", "summary": "Muse 已就绪"}),
        ("grok2api", "Grok2API", 8010, True, {"state": "ok", "summary": "Web / Build 可用"}),
    ]
    out = []
    for sid, name, port, running, account in rows:
        item = {
            "id": sid,
            "name": name,
            "desc": "独立账号 · Web / Build" if sid == "grok2api" else f"{name} 网关",
            "port": port,
            "admin_url": f"http://127.0.0.1:{port}/",
            "running": running,
            "user_stopped": False,
            "pid": 1000 + port,
            "mem_mb": 32.0,
            "autostart": True,
            "watchdog_restarts": 0,
            "account": dict(account),
        }
        out.append(item)
    if mode == "empty":
        for item in out:
            item["running"] = False
            item["user_stopped"] = True
            item["pid"] = None
            item["account"] = {"state": "unknown", "summary": "尚未登录"}
    elif mode == "account_issue":
        out[0]["account"] = {
            "state": "err",
            "summary": "凭据过期",
            "detail": "demo.expired@example.test 需要重新登录",
            "email": "demo.expired@example.test",
        }
        out[6]["account"] = {
            "state": "warn",
            "summary": "Web 可用 · Build 需重新登录",
            "detail": "仅 Web / Build",
        }
    return out


class _MockNavState:
    def __init__(self):
        self.lock = threading.Lock()
        self.mode = "ok"
        self.status_fail = False
        self.settings_fail = False

    def reset(self, mode="ok"):
        with self.lock:
            self.mode = mode
            self.status_fail = False
            self.settings_fail = False

    def build_status(self):
        with self.lock:
            services = _services(self.mode)
            running = sum(1 for s in services if s.get("running"))
            return {
                "seq": 1,
                "timestamp": "15:10:00",
                "running_count": running,
                "total_count": len(services),
                "autostart_count": len(services),
                "all_autostart": True,
                "manager_autostart": False,
                "watchdog_enabled": True,
                "notify_enabled": True,
                "low_credit_warn": 200,
                "cookie_expire_warn_days": 7,
                "colab_idle_stop_minutes": 30,
                "proxy_url": "http://127.0.0.1:7897",
                "total_log_mb": 1.2,
                "model_total": 121,
                "model_alias_count": 7,
                "total_watchdog_restarts": 0,
                "services": services,
                "colab": {
                    "installed": True,
                    "authenticated": True,
                    "active_sessions": 0,
                    "state": "ok",
                    "summary": "已授权 · 12.50 CU",
                    "total_cu_text": "12.50 CU",
                },
            }


def _handler(state, port_holder):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send(self, code, body, content_type):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code, obj):
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path in ("/", "/index.html"):
                self._send(200, (UI_DIR / "index.html").read_bytes(), "text/html; charset=utf-8")
                return
            static = {
                "/style.css": "text/css",
                "/app.js": "application/javascript",
                "/history.css": "text/css",
                "/history.js": "application/javascript",
                "/access.css": "text/css",
                "/access.js": "application/javascript",
                "/model_details.css": "text/css",
                "/model_details.js": "application/javascript",
                "/ops.js": "application/javascript",
                "/nav.js": "application/javascript",
                "/plugins.js": "application/javascript",
                "/plugins.css": "text/css",
            }
            if path in static:
                self._send(200, (UI_DIR / path[1:]).read_bytes(), static[path] + "; charset=utf-8")
                return
            if path == "/logo.png":
                logo = BASE_DIR / "assets" / "logo.png"
                self._send(200, logo.read_bytes() if logo.exists() else b"", "image/png")
                return
            if path == "/api/status":
                if state.status_fail:
                    self._json(503, {"ok": False, "message": "mock status unreachable"})
                    return
                self._json(200, state.build_status())
                return
            if path == "/api/preflight":
                self._json(200, {"ok": True, "checked_at": "15:10:00", "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []})
                return
            if path == "/api/account-sync":
                accounts = []
                if state.mode != "empty":
                    ok_gws = {
                        "aistudio2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                        "gemini2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                        "flow2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                        "flowmusic2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                        "vids2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                    }
                    accounts = [{
                        "email": "demo.ok@example.test",
                        "tier": "Pro",
                        "live_status": "ok",
                        "profile_ready": True,
                        "sync_aistudio2api": True,
                        "sync_gemini2api": True,
                        "sync_flow2api": True,
                        "sync_flowmusic2api": True,
                        "sync_vids2api": True,
                        "auto_heal": True,
                        "gateways": ok_gws,
                    }, {
                        "email": "demo.unknown@example.test",
                        "tier": "",
                        "live_status": "unknown",
                        "profile_ready": True,
                        "sync_aistudio2api": True,
                        "sync_gemini2api": True,
                        "sync_flow2api": True,
                        "sync_flowmusic2api": True,
                        "sync_vids2api": True,
                        "auto_heal": True,
                        "gateways": {},
                    }, {
                        "email": "demo.verify@example.test",
                        "tier": "Free",
                        "live_status": "warn",
                        "profile_ready": True,
                        "sync_aistudio2api": True,
                        "sync_gemini2api": True,
                        "sync_flow2api": True,
                        "sync_flowmusic2api": True,
                        "sync_vids2api": True,
                        "auto_heal": True,
                        "gateways": {
                            "aistudio2api": {
                                "state": "unknown",
                                "label": "状态未知",
                                "sync_status": "unconfirmed",
                                "sync_outcome": "unconfirmed",
                                "needs_manual_verify": True,
                                "can_query_original": False,
                                "sync_message": "导入结果未确认",
                            },
                            "gemini2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                            "flow2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                            "flowmusic2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                            "vids2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                        },
                    }]
                    if state.mode == "account_issue":
                        accounts.append({
                            "email": "demo.expired@example.test",
                            "tier": "Free",
                            "live_status": "err",
                            "profile_ready": True,
                            "sync_aistudio2api": True,
                            "sync_gemini2api": True,
                            "sync_flow2api": True,
                            "sync_flowmusic2api": True,
                            "sync_vids2api": True,
                            "auto_heal": True,
                            "gateways": {
                                "aistudio2api": {"state": "err", "label": "凭据过期", "usable": False, "reason": "expired"},
                                "gemini2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                                "flow2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                                "flowmusic2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                                "vids2api": {"state": "ok", "label": "正常", "usable": True, "reason": "ok"},
                            },
                        })
                self._json(200, {"ok": True, "state": {"chrome_available": True, "healing": False, "accounts": accounts}})
                return
            if path == "/api/v1-gateway":
                self._json(200, {
                    "ok": True,
                    "gateway": {
                        "openai_base_url": f"http://127.0.0.1:{port_holder['port']}/v1",
                        "api_key": "demo-fake-key-nav-e2e-0001",
                        "auth_required": True,
                        "max_concurrent": 4,
                        "model_total": 0 if state.mode == "empty" else 2,
                        "endpoints": [{"method": "GET", "path": "/v1/models", "desc": "模型"}],
                    },
                })
                return
            if path == "/v1/models":
                data = [] if state.mode == "empty" else [
                    {"id": "auto/image-best", "object": "model", "is_alias": True, "gateway": "auto", "gateway_name": "智能场景路由", "category": "image", "recommended": True, "use_case": "自动选择当前可用的图片模型", "targets": ["aistudio2api/imagen-demo"], "health": {"status": "untested"}},
                    {"id": "aistudio2api/imagen-demo", "object": "model", "gateway": "aistudio2api", "gateway_name": "AIStudio2API", "category": "image", "recommended": True, "use_case": "文生图", "health": {"status": "passed", "checked_at": "2026-12-23T10:00:00"}},
                    {"id": "gemini2api/flash-demo", "object": "model", "gateway": "gemini2api", "gateway_name": "Gemini2API", "category": "text", "recommended": True, "use_case": "文本对话", "health": {"status": "untested"}},
                    {"id": "grok/web-chat", "object": "model", "gateway": "grok2api", "gateway_name": "Grok2API", "category": "text", "recommended": True, "use_case": "Grok Web 对话"},
                    {"id": "Console/chat", "object": "model", "gateway": "grok2api", "gateway_name": "Grok2API", "category": "text", "use_case": "不应展示"},
                ]
                self._json(200, {"object": "list", "data": data})
                return
            if path == "/api/v1-gateway/stats":
                self._json(200, {"ok": True, "stats": {"total": 0, "success_rate": None, "avg_latency_ms": 0, "active_tasks": 0, "recent": []}})
                return
            if path.startswith("/api/v1-gateway/tasks"):
                self._json(200, {"ok": True, "tasks": []})
                return
            if path.startswith("/api/v1-gateway/history"):
                tasks = [] if state.mode == "empty" else [
                    {"id": "task-run-001", "kind": "video", "status": "processing", "service": "flow2api", "model": "veo-demo", "prompt_preview": "进行中样本", "created_at": 1766500300, "duration_ms": 1200},
                    {"id": "task-fail-002", "kind": "image", "status": "failed", "service": "aistudio2api", "model": "imagen-demo", "prompt_preview": "失败样本", "error_preview": "额度不足", "created_at": 1766500200, "duration_ms": 800},
                    {"id": "task-ok-003", "kind": "image", "status": "succeeded", "service": "gemini2api", "model": "flash-demo", "prompt_preview": "完成样本", "created_at": 1766500100, "duration_ms": 640},
                ]
                if path != "/api/v1-gateway/history":
                    tid = path.rsplit("/", 1)[-1]
                    found = next((item for item in tasks if item["id"] == tid), None)
                    if not found:
                        self._json(404, {"ok": False, "message": "not found"})
                        return
                    self._json(200, {"ok": True, "task": dict(found, media_summary={"counts": {}, "images": [], "videos": [], "audios": []})})
                    return
                status = ""
                if parsed.query:
                    for part in parsed.query.split("&"):
                        if part.startswith("status="):
                            status = part.split("=", 1)[1]
                if status and status != "all":
                    group = {"active": {"queued", "processing"}, "failed": {"failed"}, "succeeded": {"succeeded"}, "cancelled": {"cancelled"}}.get(status, set())
                    tasks = [item for item in tasks if item["status"] in group]
                self._json(200, {"ok": True, "tasks": tasks, "total": len(tasks), "has_more": False})
                return
            self._json(200, {"ok": True, "accounts": [], "items": []})

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length:
                self.rfile.read(length)
            path = urlparse(self.path).path
            if path == "/api/settings":
                if state.settings_fail:
                    self._send(500, b"save failed", "text/plain; charset=utf-8")
                    return
                self._json(200, {"ok": True, "message": "设置已保存", "status": state.build_status()})
                return
            if path.startswith("/api/grok-accounts/"):
                self._json(200, {"ok": True, "accounts": [], "channels": ["Web", "Build"]})
                return
            if path.startswith("/api/muse-accounts/"):
                self._json(200, {"ok": True, "accounts": []})
                return
            self._json(200, {"ok": True, "status": state.build_status()})

    return Handler


class NavUiPlaywrightE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        SHOT_DIR.mkdir(parents=True, exist_ok=True)
        cls.state = _MockNavState()
        cls.port_holder = {"port": 0}
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(cls.state, cls.port_holder))
        cls.port = cls.server.server_address[1]
        cls.port_holder["port"] = cls.port
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(channel="msedge", headless=True)

    @classmethod
    def tearDownClass(cls):
        try:
            cls.browser.close()
        finally:
            cls.pw.stop()
            cls.server.shutdown()
            cls.server.server_close()

    def _page(self, width=1100, height=660):
        ctx = self.browser.new_context(viewport={"width": width, "height": height})
        page = ctx.new_page()
        page.goto(f"http://127.0.0.1:{self.port}/", wait_until="domcontentloaded")
        page.wait_for_selector("#desktopNav")
        page.wait_for_function("() => document.getElementById('statPill').textContent.indexOf('运行中') >= 0 || document.getElementById('connectionBanner').hidden === false")
        return ctx, page

    def _shot(self, page, name):
        page.screenshot(path=str(SHOT_DIR / f"{name}.png"), full_page=False)

    def _assert_no_overflow(self, page, label):
        overflow = page.evaluate(
            """() => ({
              doc: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
              body: document.body.scrollWidth > document.body.clientWidth + 2
            })"""
        )
        self.assertFalse(overflow["doc"] or overflow["body"], f"{label} 出现整页横向溢出")

    def _hit_info(self, page, selector):
        return page.evaluate(
            """(sel) => {
              const el = document.querySelector(sel);
              if (!el) return { ok: false, reason: 'missing', sel };
              const r = el.getBoundingClientRect();
              const x = r.left + r.width / 2;
              const y = r.top + r.height / 2;
              const hit = document.elementFromPoint(x, y);
              const ok = !!(hit && (hit === el || el.contains(hit)));
              return {
                ok,
                sel,
                x,
                y,
                width: r.width,
                height: r.height,
                top: r.top,
                bottom: r.bottom,
                hit: hit ? (hit.id || String(hit.className) || hit.tagName) : null,
                hidden: !!el.hidden,
              };
            }""",
            selector,
        )

    def _mouse_click_hit(self, page, selector, label):
        info = self._hit_info(page, selector)
        self.assertTrue(info.get("ok"), f"{label} 真实命中失败: {info}")
        self.assertGreater(info.get("width") or 0, 8, f"{label} 宽度不足: {info}")
        self.assertGreater(info.get("height") or 0, 8, f"{label} 高度不足: {info}")
        page.mouse.click(info["x"], info["y"])
        return info

    def _assert_add_button_hittable(self, page, label):
        info = self._hit_info(page, "#btnAccountAddJump")
        self.assertTrue(info.get("ok"), f"{label} 添加按钮被遮挡: {info}")
        nav = self._hit_info(page, '.desktop-nav-item[data-view="accounts"]')
        self.assertTrue(nav.get("ok"), f"{label} 账号导航被遮挡: {nav}")
        return info

    def test_01_five_entries_roundtrip_and_original_buttons(self):
        self.state.reset("ok")
        ctx, page = self._page(1360, 820)
        try:
            self.assertEqual(page.locator('.desktop-nav-item[aria-current="page"]').inner_text().strip(), "概览")
            self.assertTrue(page.locator("#btnAccountSyncTop").is_visible())
            self.assertTrue(page.locator("#btnV1Gateway").is_visible())
            self.assertTrue(page.locator("#btnAlertSettings").is_visible())
            self.assertEqual(page.get_by_role("button", name="账号托管").count(), 0)

            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '账号'")
            page.wait_for_selector("#accountSyncList .pg-acc-card, #accountSyncList [data-account-email]")
            page.wait_for_function("() => document.getElementById('googleAddFold').hidden === true")
            self.assertEqual(page.locator("#btnAccountAddJump").get_attribute("aria-expanded"), "false")
            self._shot(page, "1360x820-accounts")
            page.click('.desktop-nav-item[data-view="overview"]')
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")
            self.assertFalse(page.locator("#accountSyncModal").evaluate("el => el.classList.contains('show')"))

            page.click('.desktop-nav-item[data-view="tasks"]')
            page.wait_for_selector("#v1Overlay.show")
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '任务与作品'")
            self._shot(page, "1360x820-tasks")
            page.click('.desktop-nav-item[data-view="overview"]')
            page.wait_for_function("() => !document.getElementById('v1Overlay').classList.contains('show')")

            page.click('.desktop-nav-item[data-view="models"]')
            page.wait_for_selector("#v1Overlay.show")
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '模型'")
            page.wait_for_function(
                "() => Boolean(document.querySelector('.v1-tab[data-tab=\"models\"]') && document.querySelector('.v1-tab[data-tab=\"models\"]').classList.contains('active'))",
                timeout=8000,
            )
            self.assertTrue(page.locator('.v1-tab[data-tab="models"]').evaluate("el => el.classList.contains('active')"))
            page.keyboard.press("Escape")
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")

            page.click("#btnAlertSettings")
            page.wait_for_selector("#alertSettingsModal.show")
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '设置'")
            page.click('.desktop-nav-item[data-view="overview"]')
            page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")

            page.click("#btnV1Gateway")
            page.wait_for_selector("#v1Overlay.show")
            key_text = page.locator("#v1ApiKey").inner_text()
            self.assertNotIn("demo-fake-key-nav-e2e-0001", key_text)
            page.keyboard.press("Escape")
        finally:
            ctx.close()

    def test_02_overview_ok_empty_and_account_issue(self):
        self.state.reset("ok")
        ctx, page = self._page(1100, 660)
        try:
            page.wait_for_selector("tr[data-service-id='aistudio2api']")
            table_y = page.locator(".table-card").bounding_box()["y"]
            self.assertLessEqual(table_y, 180, f"1100 小窗服务表起点过高: {table_y}")
            self.assertTrue(page.locator("#overviewIssueBar").is_hidden())
            self.assertIn("7 / 7", page.locator("#statPill").inner_text())
            self.assertNotIn("Console", page.locator("body").inner_text())
            self.assertNotIn("当前位置", page.locator("body").inner_text())
            self._assert_no_overflow(page, "1100x660 ok")
            self._shot(page, "1100x660-overview-ok-dark")
            page.evaluate("() => document.documentElement.setAttribute('data-theme', 'light')")
            page.wait_for_timeout(220)
            self._shot(page, "1100x660-overview-ok-light")
        finally:
            ctx.close()

        self.state.reset("empty")
        ctx, page = self._page(1100, 660)
        try:
            page.wait_for_selector("#overviewIssueBar:not([hidden])")
            self.assertIn("当前没有可用服务", page.locator("#overviewIssueBar").inner_text())
            self._assert_no_overflow(page, "1100x660 empty")
            self._shot(page, "1100x660-overview-empty")
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_function("() => document.getElementById('googleAddFold').hidden === true")
            page.click("#btnAccountAddJump")
            page.wait_for_function("() => document.getElementById('googleAddFold').hidden === false")
            self.assertTrue(page.locator("#asNewEmail").is_visible())
            page.click("#btnAccountAddJump")
            page.wait_for_function("() => document.getElementById('googleAddFold').hidden === true")
            self._shot(page, "1100x660-accounts-empty")
        finally:
            ctx.close()

        self.state.reset("account_issue")
        ctx, page = self._page(1360, 820)
        try:
            page.wait_for_selector("#overviewIssueBar:not([hidden])")
            action_text = page.locator("#overviewActionList").inner_text()
            self.assertTrue("凭据" in action_text or "重新登录" in action_text or "处理" in action_text)
            page.locator("#overviewActionList .btn").first.click()
            page.wait_for_selector("#accountSyncModal.show")
            self._shot(page, "1360x820-overview-account-issue")
        finally:
            ctx.close()

    def test_03_disconnect_and_keyboard_focus(self):
        self.state.reset("ok")
        self.state.status_fail = True
        ctx, page = self._page(1100, 660)
        try:
            page.wait_for_selector("#connectionBanner:not([hidden])", timeout=12000)
            page.wait_for_selector("#overviewIssueBar:not([hidden])")
            self.assertIn("立即重试", page.locator("#overviewIssueBar").inner_text())
            self._shot(page, "1100x660-overview-disconnect")
            page.locator('.desktop-nav-item[data-view="overview"]').focus()
            page.keyboard.press("ArrowRight")
            focused = page.evaluate("() => document.activeElement && document.activeElement.getAttribute('data-view')")
            self.assertEqual(focused, "accounts")
            outline = page.evaluate(
                """() => {
                  const el = document.activeElement;
                  const st = getComputedStyle(el);
                  return { outline: st.outlineStyle, width: st.outlineWidth };
                }"""
            )
            self.assertNotEqual(outline["outline"], "none")
            self._assert_no_overflow(page, "1100x660 disconnect")
        finally:
            ctx.close()

        self.state.reset("ok")
        ctx, page = self._page(1360, 820)
        try:
            self._assert_no_overflow(page, "1360x820 ok")
            self._shot(page, "1360x820-overview-ok")
            page.click('.desktop-nav-item[data-view="models"]')
            page.wait_for_selector("#v1Overlay.show")
            self._assert_no_overflow(page, "1360x820 models")
            page.click('.desktop-nav-item[data-view="overview"]')
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#btnAccountAddJump")
            page.wait_for_selector("#asNewEmail")
            page.fill("#asNewEmail", "keep-input@example.test")
            page.evaluate("() => { document.getElementById('btnSyncAllAccounts').disabled = true; document.getElementById('btnSyncAllAccounts').textContent = '批量同步中...'; }")
            page.evaluate("() => { document.getElementById('accountSyncList').innerHTML = '<div class=\"pg-acc-card\" data-account-email=\"demo.ok@example.test\">demo.ok@example.test</div>'; }")
            self.assertEqual(page.locator("#asNewEmail").input_value(), "keep-input@example.test")
        finally:
            ctx.close()

    def test_04_compact_accounts_and_task_filters(self):
        self.state.reset("ok")
        for width, height in ((1100, 660), (1360, 820)):
            ctx, page = self._page(width, height)
            try:
                page.click("#btnAccountSyncTop")
                page.wait_for_selector("#accountSyncList .pg-acc-card[data-pg-compact='1']")
                cards = page.locator("#accountSyncList .pg-acc-card")
                self.assertGreaterEqual(cards.count(), 3)
                first_h = cards.first.bounding_box()["height"]
                self.assertLess(first_h, 180, f"{width} 账号摘要过高: {first_h}")
                unknown_card = page.locator(".pg-acc-card[data-account-email='demo.unknown@example.test']")
                unknown_text = unknown_card.inner_text()
                self.assertEqual(unknown_text.count("状态尚未确认"), 1)
                self.assertNotIn("原因 未知", unknown_text)
                self.assertTrue(page.locator(".pg-acc-card[data-account-email='demo.verify@example.test'] .pg-acc-risk-clone").first.is_visible())
                self.assertFalse(page.locator(".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-gw-matrix").is_visible())
                page.locator(".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-acc-detail > summary").click()
                page.wait_for_function("() => document.querySelector(\".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-acc-detail\").open === true")
                self.assertTrue(page.locator(".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-gw-matrix").is_visible())
                page.click("#btnAccountAddJump")
                page.wait_for_function("() => document.getElementById('googleAddFold').hidden === false")
                self.assertEqual(page.locator("#btnAccountAddJump").get_attribute("aria-expanded"), "true")
                self.assertEqual(page.locator("#googleAccountPanel").inner_text().count("添加 Google 账号"), 0)
                verify_text = page.locator(".pg-acc-card[data-account-email='demo.verify@example.test']").inner_text()
                self.assertIn("待人工核实", verify_text)
                self.assertNotIn("状态未知 · 结果待确认", verify_text)
                page.fill("#asNewEmail", "keep-add@example.test")
                self.assertTrue(page.locator("#btnAccountAddJump").is_visible())
                page.click("#btnAccountAddJump")
                page.wait_for_function("() => document.getElementById('googleAddFold').hidden === true")
                self.assertEqual(page.locator("#btnAccountAddJump").get_attribute("aria-expanded"), "false")
                page.locator(".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-acc-detail > summary").click()
                page.wait_for_function("() => document.querySelector(\".pg-acc-card[data-account-email='demo.ok@example.test'] .pg-acc-detail\").open === false")
                self._assert_no_overflow(page, f"{width}x{height} accounts")
                self._shot(page, f"{width}x{height}-accounts-compact-dark")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'light')")
                page.wait_for_timeout(180)
                self._shot(page, f"{width}x{height}-accounts-compact-light")

                page.click('.desktop-nav-item[data-view="tasks"]')
                page.wait_for_selector("#v1PanelHistory.active")
                self.assertEqual(page.locator("#v1ModalTitle").inner_text().strip(), "任务与作品")
                self.assertFalse(page.get_by_role("button", name="重新生成 Key").is_visible())
                self.assertFalse(page.locator('.v1-tab[data-tab="models"]').is_visible())
                self.assertTrue(page.locator('.v1-tab[data-tab="monitor"]').is_visible())
                page.wait_for_selector("#pgHistList .pg-hist-row")
                self.assertTrue(page.locator("#pgHistStatusChips").is_visible())
                self.assertFalse(page.locator("#pgHistMoreFilters").evaluate("el => el.open"))
                self.assertEqual(page.locator("#pgHistList .pg-hist-row").count(), 3)
                self.assertTrue(page.locator(".pg-hist-preview-btn").first.is_visible())
                self.assertTrue(page.locator(".pg-hist-download-btn").first.is_visible())
                page.click("#pgHistStatusChips [data-status='failed']")
                page.wait_for_function("() => document.querySelectorAll('#pgHistList .pg-hist-row').length === 1")
                self.assertIn("失败", page.locator("#pgHistList").inner_text())
                page.click("#pgHistStatusChips [data-status='all']")
                page.wait_for_function("() => document.querySelectorAll('#pgHistList .pg-hist-row').length === 3")
                page.locator(".pg-hist-detail-btn").first.click()
                page.wait_for_selector("#pgHistDetailView:not([hidden])")
                page.click("#pgHistBackBtn")
                page.wait_for_selector("#pgHistListView:not([hidden])")
                self._shot(page, f"{width}x{height}-tasks-light")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'dark')")
                page.wait_for_timeout(180)
                self._shot(page, f"{width}x{height}-tasks-dark")
                page.keyboard.press("Escape")
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")
            finally:
                ctx.close()

        self.state.reset("empty")
        ctx, page = self._page(1100, 660)
        try:
            page.click('.desktop-nav-item[data-view="tasks"]')
            page.wait_for_selector("#v1PanelHistory.active")
            page.wait_for_function("() => document.getElementById('pgHistList').innerText.indexOf('暂无') >= 0")
            self._shot(page, "1100x660-tasks-empty")
        finally:
            ctx.close()

    def test_05_models_and_gateway_entry_roundtrip(self):
        self.state.reset("ok")
        for width, height in ((1100, 660), (1360, 820)):
            ctx, page = self._page(width, height)
            try:
                page.click('.desktop-nav-item[data-view="models"]')
                page.wait_for_selector("#v1Overlay.show")
                page.wait_for_function("() => document.getElementById('v1ModalTitle').textContent.trim() === '模型'")
                self.assertFalse(page.locator("#v1Tabs").is_visible())
                self.assertFalse(page.get_by_role("button", name="重新生成 Key").is_visible())
                self.assertNotIn("demo-fake-key-nav-e2e-0001", page.locator("body").inner_text())
                self.assertNotIn("Grok Console", page.locator("body").inner_text())
                page.wait_for_selector("#v1ModelList .md-card, #v1ModelList .v1-model-empty, #v1ModelList article")
                page.fill("#v1ModelSearch", "imagen")
                page.wait_for_function("() => document.getElementById('v1ModelList').innerText.indexOf('imagen-demo') >= 0")
                self.assertNotIn("flash-demo", page.locator("#v1ModelList").inner_text())
                page.fill("#v1ModelSearch", "")
                page.wait_for_function("() => document.getElementById('v1ModelList').innerText.indexOf('flash-demo') >= 0")
                page.wait_for_selector("#v1ServiceFilter")
                if page.locator("#v1ServiceFilter option").count() > 1:
                    page.locator("#v1ServiceFilter").select_option("AIStudio2API")
                    page.wait_for_function("() => document.getElementById('v1ModelList').innerText.indexOf('imagen-demo') >= 0 && document.getElementById('v1ModelList').innerText.indexOf('flash-demo') < 0")
                    self.assertNotIn("flash-demo", page.locator("#v1ModelList").inner_text())
                    page.select_option("#v1ServiceFilter", "all")
                copy_btn = page.locator("#v1ModelList").get_by_role("button", name="复制 ID").first
                self.assertTrue(copy_btn.is_visible())
                detail_btn = page.locator("#v1ModelList").get_by_role("button", name="路由详情").first
                rec_box = page.locator("label.pg-model-rec").bounding_box()
                rec_input = page.locator("#v1OnlyRecommended").bounding_box()
                rec_text = page.locator("label.pg-model-rec span").bounding_box()
                self.assertLess(rec_text["x"] - (rec_input["x"] + rec_input["width"]), 16)
                self.assertLess(rec_box["width"], 140)
                self.assertLess(rec_input["width"], 24)
                detail_btn.click()
                page.wait_for_function("() => document.querySelector('#v1ModelList .pg-route-detail') !== null")
                detail_text = page.locator("#v1ModelList .pg-route-detail").first.inner_text()
                self.assertIn("用途", detail_text)
                self.assertTrue("未测试" in detail_text or "未知" in detail_text)
                self.assertLessEqual(detail_text.count("费用未知"), 1)
                self.assertLessEqual(detail_text.count("未测试"), 1)
                self.assertFalse(page.locator("#v1ModelList .md-example-box").first.is_visible())
                self._assert_no_overflow(page, f"{width}x{height} models")
                self._shot(page, f"{width}x{height}-models-dark")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'light')")
                page.wait_for_timeout(180)
                self._shot(page, f"{width}x{height}-models-light")

                page.click("#btnV1Gateway")
                page.wait_for_function("() => document.getElementById('v1ModalTitle').textContent.trim() === '聚合网关'")
                self.assertTrue(page.get_by_role("button", name="重新生成 Key").is_visible())
                self.assertTrue(page.locator('.v1-tab[data-tab="connect"]').is_visible())
                self.assertTrue(page.locator("#v1ApiKey").is_visible())
                self._shot(page, f"{width}x{height}-gateway-light")

                page.click('.desktop-nav-item[data-view="tasks"]')
                page.wait_for_function("() => document.getElementById('v1ModalTitle').textContent.trim() === '任务与作品'")
                self.assertFalse(page.get_by_role("button", name="重新生成 Key").is_visible())
                page.locator('.desktop-nav-item[data-view="models"]').focus()
                page.keyboard.press("Enter")
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '模型'")
                page.keyboard.press("Escape")
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")
            finally:
                ctx.close()

        self.state.reset("empty")
        ctx, page = self._page(1100, 660)
        try:
            page.click('.desktop-nav-item[data-view="models"]')
            page.wait_for_selector("#v1Overlay.show")
            page.wait_for_function("() => document.getElementById('v1ModalTitle').textContent.trim() === '模型'")
            self._shot(page, "1100x660-models-empty")
        finally:
            ctx.close()

    def test_06_settings_page_save_fail_cancel_and_roundtrip(self):
        self.state.reset("ok")
        for width, height in ((1100, 660), (1360, 820)):
            ctx, page = self._page(width, height)
            try:
                page.click('.desktop-nav-item[data-view="settings"]')
                page.wait_for_selector("#alertSettingsModal.show")
                page.wait_for_function("() => document.getElementById('alertSettingsTitle').textContent.trim() === '设置'")
                self.assertTrue(page.locator("#settingsGroupCommon").is_visible())
                self.assertTrue(page.locator("#settingsGroupBoot").is_visible())
                self.assertTrue(page.locator("#settingsGroupNotify").is_visible())
                self.assertTrue(page.locator("#settingsGroupAdvanced").is_visible())
                self.assertTrue(page.locator("#btnSaveAlertSettings").is_visible())
                self.assertTrue(page.locator("#alertSettingsModal .settings-actions .btn:not(.btn-primary)").is_visible())
                self.assertTrue(page.locator("#cfgNotifyEnabled.switch-input").is_visible())
                self.assertTrue(page.locator("section[aria-labelledby='settingsGroupBoot'] #cfgColabIdleStop").is_visible())
                self.assertEqual(page.locator("#settingsGroupNotify #cfgColabIdleStop").count(), 0)
                action_bar = page.locator(".settings-actions-bar").bounding_box()
                self.assertLessEqual(action_bar["y"] + action_bar["height"], height + 1)
                body_box = page.locator("#alertSettingsModal .modal-body").bounding_box()
                self.assertLessEqual(body_box["y"] + body_box["height"], action_bar["y"] + 1)
                self.assertNotIn("Grok Console", page.locator("#alertSettingsModal").inner_text())
                modal_box = page.locator("#alertSettingsModal .modal").bounding_box()
                self.assertGreater(modal_box["width"], width * 0.8)
                self.assertEqual(page.locator("#cfgProxyUrl").input_value(), "http://127.0.0.1:7897")
                self._assert_no_overflow(page, f"{width}x{height} settings")
                self._shot(page, f"{width}x{height}-settings-dark")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'light')")
                page.wait_for_timeout(180)
                self._shot(page, f"{width}x{height}-settings-light")

                page.fill("#cfgProxyUrl", "http://127.0.0.1:7898")
                page.click("#btnSaveAlertSettings")
                page.wait_for_function("() => document.getElementById('toast').textContent.indexOf('设置已保存') >= 0")
                page.wait_for_function("() => !document.getElementById('alertSettingsModal').classList.contains('show')")

                page.click('.desktop-nav-item[data-view="settings"]')
                page.wait_for_selector("#alertSettingsModal.show")
                self.state.settings_fail = True
                page.fill("#cfgProxyUrl", "http://127.0.0.1:7899")
                page.click("#btnSaveAlertSettings")
                page.wait_for_timeout(400)
                self.assertTrue(page.locator("#alertSettingsModal").evaluate("el => el.classList.contains('show')"))
                self.assertEqual(page.locator("#cfgProxyUrl").input_value(), "http://127.0.0.1:7899")
                self.state.settings_fail = False

                page.click("#alertSettingsModal .settings-actions .btn:not(.btn-primary)")
                page.wait_for_selector("#unsavedConfirmModal.show")
                page.click("#btnUnsavedKeepEditing")
                page.wait_for_function("() => !document.getElementById('unsavedConfirmModal').classList.contains('show')")
                self.assertTrue(page.locator("#alertSettingsModal").evaluate("el => el.classList.contains('show')"))
                page.keyboard.press("Escape")
                page.wait_for_selector("#unsavedConfirmModal.show")
                page.click("#btnUnsavedDiscard")
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")

                page.click("#btnV1Gateway")
                page.wait_for_selector("#v1Overlay.show")
                self.assertEqual(page.locator("#v1ModalTitle").inner_text().strip(), "聚合网关")
                page.keyboard.press("Escape")
            finally:
                ctx.close()

    def _contrast_ratio(self, page, selector):
        return page.evaluate(
            """(sel) => {
              const el = document.querySelector(sel);
              const parse = (c) => {
                const m = String(c).match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
                return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
              };
              const lum = (rgb) => {
                const f = rgb.map((v) => {
                  const s = v / 255;
                  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
                });
                return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2];
              };
              const st = getComputedStyle(el);
              let bg = st.backgroundColor;
              let node = el;
              while (node && (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')) {
                node = node.parentElement;
                bg = node ? getComputedStyle(node).backgroundColor : 'rgb(255,255,255)';
              }
              const l1 = lum(parse(st.color));
              const l2 = lum(parse(bg));
              const hi = Math.max(l1, l2);
              const lo = Math.min(l1, l2);
              return (hi + 0.05) / (lo + 0.05);
            }""",
            selector,
        )

    def test_07_five_page_visual_keyboard_scroll_and_gateway(self):
        self.state.reset("ok")
        for width, height in ((1100, 660), (1360, 820)):
            ctx, page = self._page(width, height)
            try:
                page.locator('.desktop-nav-item[data-view="overview"]').focus()
                page.keyboard.press("ArrowRight")
                self.assertEqual(page.evaluate("() => document.activeElement && document.activeElement.getAttribute('data-view')"), "accounts")
                page.keyboard.press("Enter")
                page.wait_for_selector("#accountSyncModal.show")
                self.assertEqual(page.locator("#accountSyncTitle").inner_text().strip(), "账号")
                self.assertEqual(page.locator("#accountSyncModal .pg-page-close").inner_text().strip(), "返回概览")
                page.wait_for_selector("#accountSyncList .pg-acc-card")
                self.assertGreaterEqual(page.locator("#accountSyncList .pg-acc-card").count(), 3)
                self._shot(page, f"{width}x{height}-accept-accounts-dark")

                page.click('.desktop-nav-item[data-view="tasks"]')
                page.wait_for_selector("#v1PanelHistory.active")
                self.assertEqual(page.locator("#v1ModalTitle").inner_text().strip(), "任务与作品")
                self.assertEqual(page.locator("#btnV1PageClose").inner_text().strip(), "返回概览")
                page.wait_for_selector("#pgHistList .pg-hist-row")
                self._shot(page, f"{width}x{height}-accept-tasks-dark")

                page.click('.desktop-nav-item[data-view="models"]')
                page.wait_for_function("() => document.getElementById('v1ModalTitle').textContent.trim() === '模型'")
                page.wait_for_selector("#v1CatFilter .v1-cat-btn")
                for theme in ("dark", "light"):
                    page.evaluate("(t) => document.documentElement.setAttribute('data-theme', t)", theme)
                    page.wait_for_timeout(120)
                    ratio = self._contrast_ratio(page, "#v1CatFilter .v1-cat-btn:not(.active)")
                    self.assertGreaterEqual(ratio, 4.5, f"{theme} 未选中能力标签对比度不足: {ratio}")
                    tier_ratio = self._contrast_ratio(page, "#v1TierFilter .v1-cat-btn:not(.active)")
                    self.assertGreaterEqual(tier_ratio, 4.5, f"{theme} 未选中梯队标签对比度不足: {tier_ratio}")
                    body_ratio = self._contrast_ratio(page, "#v1ModalTitle")
                    self.assertGreaterEqual(body_ratio, 4.5, f"{theme} 标题对比度不足: {body_ratio}")
                self.assertEqual(page.locator("#btnV1PageClose").inner_text().strip(), "返回概览")
                self._shot(page, f"{width}x{height}-accept-models-light")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'dark')")
                page.wait_for_timeout(120)
                self._shot(page, f"{width}x{height}-accept-models-dark")

                page.click('.desktop-nav-item[data-view="settings"]')
                page.wait_for_selector("#alertSettingsModal.show")
                self.assertEqual(page.locator("#alertSettingsTitle").inner_text().strip(), "设置")
                self.assertTrue(page.locator("#btnSaveAlertSettings").is_visible())
                self._shot(page, f"{width}x{height}-accept-settings-dark")

                page.click("#btnV1Gateway")
                page.wait_for_selector("#v1Overlay.show")
                self.assertEqual(page.locator("#v1ModalTitle").inner_text().strip(), "聚合网关")
                self.assertEqual(page.locator("#btnV1PageClose").inner_text().strip(), "关闭")
                self.assertNotIn("demo-fake-key-nav-e2e-0001", page.locator("#v1ApiKey").inner_text())
                page.keyboard.press("Escape")
                page.click('.desktop-nav-item[data-view="overview"]')
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")
                self._shot(page, f"{width}x{height}-accept-overview-dark")
                page.evaluate("() => document.documentElement.setAttribute('data-theme', 'light')")
                page.wait_for_timeout(120)
                self._shot(page, f"{width}x{height}-accept-overview-light")
            finally:
                ctx.close()

    def test_08_narrow_add_button_hit_and_nav_after_scroll_resize(self):
        self.state.reset("empty")
        ctx, page = self._page(1280, 900)
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_function("() => document.getElementById('googleAddFold') && document.getElementById('googleAddFold').hidden === true")

            series = (
                ("google", "#accountTabGoogle", "googleAddFold", "#googleAccountPanel"),
                ("grok", "#accountTabGrok", "grokAddFold", "#grokAccountPanel"),
                ("muse", "#accountTabMuse", "museAddFold", "#museAccountPanel"),
            )
            viewports = ((1280, 900), (720, 800), (390, 780))

            for width, height in viewports:
                page.set_viewport_size({"width": width, "height": height})
                page.wait_for_timeout(180)
                page.wait_for_function(
                    """() => {
                      const topbar = document.querySelector('.topbar');
                      const overlay = document.getElementById('accountSyncModal');
                      if (!topbar || !overlay) return false;
                      return overlay.getBoundingClientRect().top + 0.5 >= topbar.getBoundingClientRect().bottom;
                    }"""
                )
                for tab, tab_sel, panel_id, panel_sel in series:
                    self._mouse_click_hit(page, tab_sel, f"{width} {tab} tab")
                    page.wait_for_function(
                        f"() => document.querySelector('{panel_sel}') && document.querySelector('{panel_sel}').hidden === false"
                    )
                    page.wait_for_function(
                        f"() => document.getElementById('btnAccountAddJump').getAttribute('aria-controls') === '{panel_id}'"
                    )
                    self._assert_add_button_hittable(page, f"{width} {tab} before toggle")
                    for round_i in range(2):
                        before_hidden = page.evaluate(f"() => document.getElementById('{panel_id}').hidden")
                        self._mouse_click_hit(page, "#btnAccountAddJump", f"{width} {tab} toggle {round_i}a")
                        page.wait_for_function(
                            f"() => document.getElementById('{panel_id}').hidden === {str(not before_hidden).lower()}"
                        )
                        self._mouse_click_hit(page, "#btnAccountAddJump", f"{width} {tab} toggle {round_i}b")
                        page.wait_for_function(
                            f"() => document.getElementById('{panel_id}').hidden === {str(before_hidden).lower()}"
                        )
                    self._shot(page, f"{width}x{height}-{tab}-add-hit")

                self._mouse_click_hit(page, '.desktop-nav-item[data-view="overview"]', f"{width} nav overview")
                page.wait_for_function("() => document.querySelector('.desktop-nav-item[aria-current=\"page\"]').textContent.trim() === '概览'")
                self._mouse_click_hit(page, "#btnAccountSyncTop", f"{width} nav accounts")
                page.wait_for_selector("#accountSyncModal.show")
                self._assert_add_button_hittable(page, f"{width} after nav roundtrip")

                page.evaluate(
                    """() => {
                      const body = document.querySelector('#accountSyncModal .modal-body');
                      if (body) body.scrollTop = body.scrollHeight;
                      window.scrollTo(0, document.body.scrollHeight);
                    }"""
                )
                page.wait_for_timeout(120)
                self._assert_add_button_hittable(page, f"{width} after scroll")
                panel_id = page.evaluate("() => document.getElementById('btnAccountAddJump').getAttribute('aria-controls')")
                before_hidden = page.evaluate(f"() => document.getElementById('{panel_id}').hidden")
                self._mouse_click_hit(page, "#btnAccountAddJump", f"{width} click after scroll")
                page.wait_for_function(
                    f"() => document.getElementById('{panel_id}').hidden === {str(not before_hidden).lower()}"
                )
                self._mouse_click_hit(page, "#btnAccountAddJump", f"{width} collapse after scroll")
                page.wait_for_function(
                    f"() => document.getElementById('{panel_id}').hidden === {str(before_hidden).lower()}"
                )
                self._assert_no_overflow(page, f"{width}x{height} accounts hit")
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()
