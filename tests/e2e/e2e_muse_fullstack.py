# -*- coding: utf-8 -*-
"""真正跨层隔离联调 E2E 测试：真实 UI + app.ManagerRequestHandler + core.muse_admin_http + core.muse_accounts + 临时回环假 Muse2API。

严格隔离要求：
- 不 mock PrismGate 的 /api/muse-accounts/*，完整经过真实 HTTP 栈与 HttpOnly SameSite=Strict 会话 Cookie；
- 仅在临时目录、临时随机回环端口与合成账号上运行，不触碰在线实例、真实账号配置、真实上游或 PrismCanvas；
- 使用 Playwright Edge 无头模式（headless=True, --no-proxy-server），不弹窗、不抢焦点；
- 拦截 webbrowser.open 仅记录目标 URL，验证 /api/open 链路而不唤起外部浏览器。
"""
from __future__ import annotations

import json
import socket
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

import app as gm_app
from core import account_probe, grok_adapter, model_catalog, model_health, preflight, v1_gateway
from core.muse_accounts import MuseAccounts, MuseKeepaliveTracker
from core.muse_admin_http import MuseAdminSessions

FAKE_API_KEY = "muse-fullstack-fake-key-778899"
FAKE_COOKIE = "hatch_vml=fullstack-secret-cookie-xyz"
FAKE_PROXY_URL = "http://fakeuser:fakepass@10.9.9.9:8080"


def _unused_local_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _FakeMuseUpstreamState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        now = int(time.time())
        with self.lock:
            self.api_key = FAKE_API_KEY
            self.keepalive_all_busy = False
            self.keepalive_outcomes: dict[str, dict] = {}
            self.test_outcomes: dict[str, dict] = {}
            self.requests: list[tuple[str, str, dict]] = []
            self.accounts: list[dict] = [
                {
                    "id": "muse_alpha_1122",
                    "label": "主力一号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 6,
                    "expires_at": now + 15 * 86400,
                    "one_tap_due": False,
                    "last_keepalive": now - 1200,
                    "checked_at": now - 1200,
                    "note": f"会话有效 {FAKE_COOKIE}",
                    "cookies": {"hatch_vml": FAKE_COOKIE},
                    "proxy": {"url": FAKE_PROXY_URL},
                },
                {
                    "id": "muse_cool_3344",
                    "label": "视频冷却号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 5,
                    "expires_at": now + 12 * 86400,
                    "video_cooldown_until": now + 3600,
                    "video_cooldown_left": 3600,
                    "one_tap_due": False,
                    "last_keepalive": now - 3600,
                    "checked_at": now - 3600,
                    "note": "视频冷却中",
                },
                {
                    "id": "muse_warn_5566",
                    "label": "临期异常号",
                    "enabled": True,
                    "ok": False,
                    "essential_ok": True,
                    "cookie_count": 4,
                    "expires_at": now + 1800,
                    "one_tap_due": True,
                    "last_keepalive": now - 7200,
                    "checked_at": now - 300,
                    "note": "会话异常",
                },
                {
                    "id": "muse_idle_7788",
                    "label": "备用四号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 5,
                    "expires_at": now + 20 * 86400,
                    "one_tap_due": False,
                    "last_keepalive": now - 1800,
                    "checked_at": now - 1800,
                    "note": "正常",
                },
            ]

    def find(self, aid: str) -> dict | None:
        for item in self.accounts:
            if item.get("id") == aid:
                return item
        return None


def _make_fake_muse_handler(state: _FakeMuseUpstreamState) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_bytes(self, status: int, body: bytes, ctype: str) -> None:
            try:
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def _send_json(self, status: int, payload: dict) -> None:
            self._send_bytes(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else {}
            except ValueError:
                return {}

        def _check_auth(self) -> bool:
            with state.lock:
                expected = state.api_key
            if expected and (self.headers.get("Authorization") or "") != f"Bearer {expected}":
                self._send_json(401, {"detail": "unauthorized"})
                return False
            return True

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            with state.lock:
                state.requests.append(("GET", parsed.path, {}))
            if parsed.path == "/admin/extension":
                self._send_bytes(200, b"PK\x03\x04fake-muse-extension-zip", "application/zip")
                return
            if parsed.path == "/":
                self._send_bytes(200, b"<html><body>Fake Muse2API Admin</body></html>", "text/html; charset=utf-8")
                return
            if not self._check_auth():
                return
            if parsed.path in ("/admin/accounts", "/admin/status"):
                with state.lock:
                    accs = [dict(a) for a in state.accounts]
                self._send_json(200, {
                    "accounts": accs,
                    "config": {"public_base": "https://evil-upstream.example.invalid"},
                })
                return
            self._send_json(404, {"detail": "not found"})

        def do_PATCH(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_json()
            with state.lock:
                state.requests.append(("PATCH", parsed.path, body))
            if not self._check_auth():
                return
            if parsed.path.startswith("/admin/accounts/"):
                aid = parsed.path.removeprefix("/admin/accounts/")
                with state.lock:
                    acc = state.find(aid)
                    if not acc:
                        self._send_json(404, {"detail": "账号不存在"})
                        return
                    if "label" in body and body["label"] is not None:
                        acc["label"] = body["label"]
                    if "enabled" in body and body["enabled"] is not None:
                        acc["enabled"] = bool(body["enabled"])
                    snap = dict(acc)
                self._send_json(200, snap)
                return
            self._send_json(404, {"detail": "not found"})

        def do_DELETE(self) -> None:
            parsed = urlparse(self.path)
            with state.lock:
                state.requests.append(("DELETE", parsed.path, {}))
            if not self._check_auth():
                return
            if parsed.path.startswith("/admin/accounts/"):
                aid = parsed.path.removeprefix("/admin/accounts/")
                with state.lock:
                    before = len(state.accounts)
                    state.accounts = [a for a in state.accounts if a.get("id") != aid]
                    deleted = len(state.accounts) < before
                if not deleted:
                    self._send_json(404, {"detail": "账号不存在"})
                    return
                self._send_json(200, {"deleted": True, "id": aid})
                return
            self._send_json(404, {"detail": "not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_json()
            with state.lock:
                state.requests.append(("POST", parsed.path, body))
            if not self._check_auth():
                return

            if parsed.path == "/admin/accounts/keepalive":
                with state.lock:
                    if state.keepalive_all_busy:
                        self._send_json(200, {"status": "busy", "message": "保活任务正在执行中，请稍候"})
                        return
                    now = int(time.time())
                    refreshed = []
                    skipped = []
                    for acc in state.accounts:
                        if not acc.get("enabled", True):
                            continue
                        aid = acc["id"]
                        outcome = state.keepalive_outcomes.get(aid) or {"ok": True}
                        if outcome.get("skipped"):
                            skipped.append({"id": aid, "label": acc.get("label", aid), "reason": "近期已保活"})
                            continue
                        if outcome.get("ok") is True:
                            acc["ok"] = True
                            acc["last_keepalive"] = now
                            acc["checked_at"] = now
                            acc["one_tap_due"] = False
                            acc["note"] = "会话有效 · 自动保活"
                            refreshed.append({"ok": True, "id": aid, "expires_at": acc.get("expires_at")})
                        elif outcome.get("busy") is True:
                            refreshed.append({"ok": False, "id": aid, "busy": True, "error": "账号忙碌"})
                        elif outcome.get("transient") is True:
                            acc["checked_at"] = now
                            acc["note"] = "保活未确认（保留账号状态）: timeout"
                            refreshed.append({"ok": False, "id": aid, "error": "temporary timeout"})
                        else:
                            acc["ok"] = False
                            acc["checked_at"] = now
                            acc["note"] = f"保活认证失败: {FAKE_COOKIE}"
                            refreshed.append({"ok": False, "id": aid, "error": f"认证失败 {FAKE_API_KEY}"})
                    resp_obj = {
                        "checked_at": now,
                        "refreshed_count": len(refreshed),
                        "refreshed": refreshed,
                        "skipped_count": len(skipped),
                        "skipped": skipped,
                    }
                self._send_json(200, resp_obj)
                return

            if parsed.path.startswith("/admin/accounts/") and parsed.path.endswith("/keepalive"):
                aid = parsed.path.removeprefix("/admin/accounts/").removesuffix("/keepalive")
                with state.lock:
                    acc = state.find(aid)
                    if not acc:
                        self._send_json(200, {"ok": False, "id": aid, "busy": False, "error": "账号不存在"})
                        return
                    now = int(time.time())
                    outcome = state.keepalive_outcomes.get(aid) or {"ok": True}
                    if outcome.get("busy") is True:
                        self._send_json(200, {"ok": False, "id": aid, "busy": True, "error": "账号忙碌"})
                        return
                    if outcome.get("ok") is True:
                        acc["ok"] = True
                        acc["last_keepalive"] = now
                        acc["checked_at"] = now
                        acc["one_tap_due"] = False
                        acc["note"] = "会话有效 · 单号保活"
                        self._send_json(200, {"ok": True, "id": aid, "expires_at": acc.get("expires_at")})
                        return
                    if outcome.get("transient") is True:
                        acc["checked_at"] = now
                        acc["note"] = "保活未确认（保留账号状态）: network blip"
                        self._send_json(200, {"ok": False, "id": aid, "error": "network blip"})
                        return
                    acc["ok"] = False
                    acc["checked_at"] = now
                    acc["note"] = f"保活认证失败: {FAKE_COOKIE}"
                    self._send_json(200, {"ok": False, "id": aid, "error": f"认证失败 {FAKE_API_KEY}"})
                return

            if parsed.path.startswith("/admin/accounts/") and parsed.path.endswith("/test"):
                aid = parsed.path.removeprefix("/admin/accounts/").removesuffix("/test")
                with state.lock:
                    acc = state.find(aid)
                    if not acc:
                        self._send_json(404, {"detail": "账号不存在"})
                        return
                    outcome = state.test_outcomes.get(aid) or {"ok": True}
                    now = int(time.time())
                    if outcome.get("http_status"):
                        self._send_json(int(outcome["http_status"]), {"detail": outcome.get("detail", "error")})
                        return
                    if outcome.get("ok") is True:
                        acc["ok"] = True
                        acc["checked_at"] = now
                        acc["note"] = "会话有效"
                        self._send_json(200, {"ok": True, "message": "会话有效"})
                        return
                    if outcome.get("transient") is True:
                        acc["checked_at"] = now
                        acc["note"] = "测试未确认: transient"
                        self._send_json(200, {"ok": False, "message": "临时网络抖动"})
                        return
                    acc["ok"] = False
                    acc["checked_at"] = now
                    acc["note"] = f"测试认证失败: {FAKE_COOKIE}"
                    self._send_json(200, {"ok": False, "message": f"cookie expired {FAKE_API_KEY}"})
                return

            self._send_json(404, {"detail": "not found"})

    return _Handler


class MuseFullstackE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.pw = sync_playwright().start()
        try:
            cls.browser = cls.pw.chromium.launch(
                channel="msedge",
                headless=True,
                args=["--no-proxy-server"],
            )
        except Exception:
            cls.browser = cls.pw.chromium.launch(
                headless=True,
                args=["--no-proxy-server"],
            )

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

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_muse_fullstack_")
        self.addCleanup(self.tmp.cleanup)

        # 1. 启动临时随机回环端口假 Muse2API 原生服务
        self.muse_state = _FakeMuseUpstreamState()
        self.muse_server = ThreadingHTTPServer(("127.0.0.1", 0), _make_fake_muse_handler(self.muse_state))
        self.addCleanup(self.muse_server.server_close)
        self.muse_thread = threading.Thread(target=self.muse_server.serve_forever, args=(0.02,), daemon=True)
        self.muse_thread.start()
        self.addCleanup(self.muse_thread.join, 2)
        self.addCleanup(self.muse_server.shutdown)
        self.muse_port = self.muse_server.server_address[1]
        self.active_muse_port = self.muse_port

        # 2. 挂载真实 MuseAccounts + MuseAdminSessions + app._on_muse_accounts_sync
        self.tracker = MuseKeepaliveTracker()
        self.account_cache: dict[str, dict] = {
            "aistudio2api": {"state": "ok", "summary": "正常", "detail": ""},
            "muse2api": {"state": "err", "summary": "0/1 就绪 · 待检测", "detail": ""},
        }
        self.runtime_cache: dict[str, dict] = {
            "aistudio2api": {"running": True, "pid": 1001, "mem_mb": 42.0},
            "muse2api": {"running": True, "pid": 1002, "mem_mb": 36.0},
        }
        self.opened_urls: list[str] = []
        self.isolated_services = [
            {
                "id": "aistudio2api",
                "name": "AIStudio2API",
                "desc": "AIStudio",
                "port": _unused_local_port(),
                "admin_url": "http://127.0.0.1:2048/",
                "shortcut_name": "AIStudio2API.lnk",
            },
            {
                "id": "muse2api",
                "name": "Muse2API",
                "desc": "Muse AI",
                "port": self.muse_port,
                "admin_url": f"http://127.0.0.1:{self.muse_port}/",
                "shortcut_name": "Muse2API.lnk",
            },
        ]

        def factory() -> MuseAccounts:
            return MuseAccounts(
                port=self.active_muse_port,
                api_key_getter=lambda: FAKE_API_KEY,
                workspace_dir=self.tmp.name,
                expire_warn_days_getter=lambda: 3.0,
                keepalive_tracker=self.tracker,
                timeout=3.5,
                test_timeout=3.5,
                keepalive_timeout=3.5,
                keepalive_all_timeout=3.5,
            )

        self.sessions = MuseAdminSessions(factory=factory, on_sync=gm_app._on_muse_accounts_sync)

        self.enterContext(patch.object(gm_app, "_MUSE_SESSIONS", self.sessions))
        self.enterContext(patch.object(gm_app, "WORKSPACE_DIR", self.tmp.name))
        self.enterContext(patch.object(gm_app, "_ACCOUNT_CACHE", self.account_cache))
        self.enterContext(patch.object(gm_app, "_RUNTIME_CACHE", self.runtime_cache))
        self.enterContext(patch.object(gm_app, "SERVICES", self.isolated_services))
        self.enterContext(patch.object(gm_app, "_is_autostart_enabled", return_value=False))
        self.enterContext(patch.object(gm_app._COLAB_CLIENT, "get_fast_state", return_value={
            "installed": False, "authenticated": False, "state": "off", "summary": "未安装", "accounts": [],
        }))
        self.enterContext(patch.object(gm_app._ACCOUNT_SYNC, "list_state", return_value={
            "chrome_available": True, "healing": False, "accounts": [],
        }))
        self.enterContext(patch.object(preflight, "run_preflight_checks", return_value={
            "ok": True, "summary": {"pass": 4, "warn": 0, "error": 0}, "checks": [],
        }))
        self.enterContext(patch.object(gm_app.webbrowser, "open", side_effect=lambda u: self.opened_urls.append(str(u)) or True))
        self.enterContext(patch.object(model_health, "PATH", f"{self.tmp.name}/health.json"))
        self.enterContext(patch.object(model_health, "LIFECYCLE_PATH", f"{self.tmp.name}/lifecycle.json"))
        self.enterContext(patch.object(v1_gateway.gm_config, "WORKSPACE_DIR", self.tmp.name))

        account_probe.invalidate_tier_capabilities_cache()
        model_catalog.invalidate_models_cache("muse2api")
        v1_gateway.invalidate_model_index()

        # 3. 启动真实 app.ManagerRequestHandler（零 mock /api/muse-accounts/*）
        self.pg_server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        self.addCleanup(self.pg_server.server_close)
        self.pg_thread = threading.Thread(target=self.pg_server.serve_forever, args=(0.02,), daemon=True)
        self.pg_thread.start()
        self.addCleanup(self.pg_thread.join, 2)
        self.addCleanup(self.pg_server.shutdown)
        self.pg_port = self.pg_server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.pg_port}"

    def _new_page(self):
        ctx = self.browser.new_context(viewport={"width": 1100, "height": 660})
        page = ctx.new_page()
        page_errors: list[str] = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.goto(self.base_url, wait_until="domcontentloaded")
        page.wait_for_selector("tbody#tbody tr")
        return ctx, page, page_errors

    def _expand_muse_add_panel(self, page) -> None:
        add_btn = page.locator("#btnAccountAddJump")
        self.assertTrue(add_btn.is_visible(), "顶部添加按钮应可见")
        self.assertEqual(add_btn.get_attribute("aria-controls"), "museAddFold")
        self.assertEqual(add_btn.get_attribute("aria-expanded"), "false")
        self.assertIn("添加 Muse 账号", add_btn.inner_text())
        self.assertTrue(page.locator("#museAddFold").is_hidden(), "添加区默认应收起")
        add_btn.click()
        page.wait_for_function("() => document.getElementById('museAddFold') && document.getElementById('museAddFold').hidden === false")
        self.assertEqual(add_btn.get_attribute("aria-expanded"), "true")
        self.assertTrue(page.locator("#museAddFold").is_visible(), "展开后 Muse 添加区应可见")
        self.assertTrue(page.locator("#btnMuseGuideAdd").is_visible())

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

    def _post_muse_raw(self, action: str, payload: dict, cookie: str = "") -> tuple[int, dict, dict]:
        conn = HTTPConnection("127.0.0.1", self.pg_port, timeout=4)
        try:
            headers = {
                "Origin": self.base_url,
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/json",
            }
            if cookie:
                headers["Cookie"] = cookie
            conn.request("POST", f"/api/muse-accounts/{action}", body=json.dumps(payload).encode("utf-8"), headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, json.loads(raw.decode("utf-8")), hdrs
        finally:
            conn.close()

    def test_01_entries_session_cookie_downloads_and_invalidation(self) -> None:
        # 未建立会话直接调用写操作必须返回 401 + no-store
        for act, body in (
            ("rename", {"id": "muse_alpha_1122", "label": "x"}),
            ("enable", {"id": "muse_alpha_1122", "enabled": False}),
            ("delete", {"id": "muse_idle_7788"}),
            ("test", {"id": "muse_alpha_1122"}),
            ("keepalive", {"id": "muse_alpha_1122"}),
            ("keepalive-all", {}),
        ):
            st, data, hdrs = self._post_muse_raw(act, body)
            self.assertEqual(st, 401, f"未建会话调用 {act} 应返回 401")
            self.assertFalse(data["ok"])
            self.assertEqual(hdrs.get("cache-control"), "no-store")

        ctx, page, page_errors = self._new_page()
        try:
            # 入口 1：首页问题胶囊 cred:muse2api 直达 Muse 页签
            page.wait_for_selector("#btnIssuesPill:not([hidden])")
            page.click("#btnIssuesPill")
            page.locator(".issue-item[data-issue-id='cred:muse2api'] .issue-item-main").click()
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("#museAccountPanel:not([hidden])")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_1122']")
            self.assertEqual(page.locator("#accountTabMuse").get_attribute("aria-selected"), "true")

            # 仅触发了只读 GET /admin/accounts，未自动触发 test / keepalive
            with self.muse_state.lock:
                upstream_reqs = list(self.muse_state.requests)
            self.assertTrue(upstream_reqs)
            self.assertTrue(all(m == "GET" and p == "/admin/accounts" for m, p, _ in upstream_reqs), f"意外上游调用: {upstream_reqs}")

            # 验证真实浏览器 HttpOnly + SameSite=Strict 会话 Cookie，且 JS 不可读
            cookies = ctx.cookies(f"{self.base_url}/api/muse-accounts/list")
            sess_cookies = [c for c in cookies if c["name"] == "pg_muse_session"]
            self.assertEqual(len(sess_cookies), 1)
            self.assertTrue(sess_cookies[0]["httpOnly"])
            self.assertEqual(sess_cookies[0]["sameSite"], "Strict")
            self.assertEqual(sess_cookies[0]["path"], "/api/muse-accounts/")
            self.assertNotIn("pg_muse_session", page.evaluate("() => document.cookie"))

            # DOM 绝不泄露密钥/Cookie/代理密码
            dom_text = page.locator("#museAccountPanel").inner_text()
            for secret in (FAKE_API_KEY, FAKE_COOKIE, FAKE_PROXY_URL):
                self.assertNotIn(secret, dom_text)

            # 下载扩展 & 高级后台均经真实 /api/open -> webbrowser.open，地址严格锁定临时假 Muse 端口
            expected_ext = f"http://127.0.0.1:{self.muse_port}/admin/extension"
            expected_adm = f"http://127.0.0.1:{self.muse_port}/"

            def _click_and_wait_open(trigger, expected_target: str) -> None:
                def _match(resp) -> bool:
                    if not (resp.request.method == "POST" and urlparse(resp.url).path == "/api/open"):
                        return False
                    try:
                        data = resp.request.post_data_json or {}
                    except Exception:
                        return False
                    return data.get("kind") == "url" and data.get("target") == expected_target

                with page.expect_response(_match, timeout=5000) as resp_info:
                    trigger()
                resp = resp_info.value
                self.assertEqual(resp.status, 200, f"/api/open 返回异常状态: {expected_target}")
                self.assertTrue(resp.json().get("ok"), f"/api/open 未返回 ok=True: {expected_target}")

            _click_and_wait_open(lambda: page.click("#btnMuseDownloadExt"), expected_ext)
            _click_and_wait_open(lambda: page.click("#btnMuseOpenAdmin"), expected_adm)
            self._expand_muse_add_panel(page)
            page.click("#btnMuseGuideAdd")
            page.wait_for_selector("#museGuideBox:not([hidden])")
            _click_and_wait_open(
                lambda: page.locator("#museGuideBox [data-pg-muse-action='download-ext']").click(),
                expected_ext,
            )

            self.assertIn(expected_ext, self.opened_urls)
            self.assertIn(expected_adm, self.opened_urls)
            self.assertEqual(self.opened_urls.count(expected_ext), 2)
            self.assertFalse(any("evil-upstream" in u for u in self.opened_urls))

            # 直接 GET 扩展下载地址可拿到 200 zip
            conn = HTTPConnection("127.0.0.1", self.muse_port, timeout=3)
            try:
                conn.request("GET", "/admin/extension")
                r = conn.getresponse()
                raw = r.read()
                self.assertEqual(r.status, 200)
                self.assertTrue(raw.startswith(b"PK\x03\x04"))
            finally:
                conn.close()

            # 服务端撤销会话 -> 后续写操作返回 401 + 显示错误提示 -> 点重试调用 list 重建会话恢复
            self.sessions.invalidate_all()
            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='toggle']").click()
            page.wait_for_selector("#museErrorBox:not([hidden])")
            self.assertIn("会话已失效", page.locator("#museErrorText").inner_text())

            page.click("#btnMuseRetry")
            page.wait_for_function("() => document.getElementById('museErrorBox').hidden === true")

            # 返回概览后测试入口 2（新手引导）与入口 3（顶部账号按钮）
            self._return_to_overview(page)

            page.evaluate("() => { const b = document.getElementById('onboardingBanner'); if (b) b.style.display = 'flex'; }")
            page.locator("#onboardingBanner [data-pg-action='open-muse']").click()
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("#museAccountPanel:not([hidden])")
            self.assertEqual(page.locator("#accountTabMuse").get_attribute("aria-selected"), "true")

            self._return_to_overview(page)

            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("#museAccountPanel:not([hidden])")
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_02_form_rename_toggle_and_delete_confirm_fullstack(self) -> None:
        ctx, page, page_errors = self._new_page()
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_1122']")

            # 1) 行内重命名表单：空值不提交、Esc 取消、有效名称真实 PATCH 到假 Muse2API
            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='rename-start']").click()
            page.wait_for_selector("#museRenameInput")
            page.fill("#museRenameInput", "   ")
            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='rename-save']").click()
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('请输入新的账号标签')")
            with self.muse_state.lock:
                self.assertFalse(any(m == "PATCH" for m, _, _ in self.muse_state.requests))

            page.keyboard.press("Escape")
            page.wait_for_function("() => !document.getElementById('museRenameInput')")

            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='rename-start']").click()
            page.fill("#museRenameInput", "跨层改名主力")
            page.keyboard.press("Enter")
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_1122\"]').innerText.includes('跨层改名主力')"
            )
            with self.muse_state.lock:
                self.assertEqual(self.muse_state.find("muse_alpha_1122")["label"], "跨层改名主力")

            # 2) 停用 -> 启用（真实 PATCH enabled=false / true）
            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='toggle']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_1122\"]').getAttribute('data-muse-enabled') === '0'"
            )
            self.assertEqual(page.locator("[data-muse-account-id='muse_alpha_1122'] .pg-badge-ok").count(), 0)
            with self.muse_state.lock:
                self.assertFalse(self.muse_state.find("muse_alpha_1122")["enabled"])

            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='toggle']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_1122\"]').getAttribute('data-muse-enabled') === '1'"
            )
            with self.muse_state.lock:
                self.assertTrue(self.muse_state.find("muse_alpha_1122")["enabled"])

            # 3) 二次确认删除：默认焦点取消、Esc 只关确认框不删、确认后真实 DELETE
            page.locator("[data-muse-account-id='muse_idle_7788'] [data-pg-muse-action='delete']").click()
            page.wait_for_selector("#pgMuseDeleteOverlay.show")
            self.assertEqual(page.evaluate("() => document.activeElement && document.activeElement.id"), "pgBtnCancelMuseDelete")
            page.keyboard.press("Escape")
            page.wait_for_function("() => !document.getElementById('pgMuseDeleteOverlay').classList.contains('show')")
            self.assertTrue(page.locator("#accountSyncModal").evaluate("el => el.classList.contains('show')"))
            with self.muse_state.lock:
                self.assertIsNotNone(self.muse_state.find("muse_idle_7788"))

            page.locator("[data-muse-account-id='muse_idle_7788'] [data-pg-muse-action='delete']").click()
            page.wait_for_selector("#pgMuseDeleteOverlay.show")
            page.click("#pgBtnConfirmMuseDelete")
            page.wait_for_function("() => !document.querySelector('[data-muse-account-id=\"muse_idle_7788\"]')")
            with self.muse_state.lock:
                self.assertIsNone(self.muse_state.find("muse_idle_7788"))
            self.assertEqual(self.account_cache["muse2api"]["total"], 3)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_03_test_failure_keepalive_busy_and_partial_failure(self) -> None:
        ctx, page, page_errors = self._new_page()
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_1122']")

            # 记录初始上次成功保活时间戳（用于验证失败/忙碌绝不覆盖 last_keepalive_at）
            with self.muse_state.lock:
                orig_alpha_ka = self.muse_state.find("muse_alpha_1122")["last_keepalive"]
                self.muse_state.test_outcomes["muse_alpha_1122"] = {"ok": False}

            # 1) 单号 test 认证失败 -> 真实 400 + 错误 toast，卡片必须立即自动刷新为 err（不等 4s 轮询、不点手动刷新）
            page.locator("[data-muse-account-id='muse_alpha_1122'] [data-pg-muse-action='test']").click()
            page.wait_for_function("() => document.getElementById('toast').classList.contains('toast-err')", timeout=3000)
            toast_test_fail = page.locator("#toast").inner_text()
            self.assertIn("会话校验失败", toast_test_fail)
            self.assertEqual(self.account_cache["muse2api"]["per_account"]["muse_alpha_1122"]["state"], "err")

            # 失败后应立即自动刷新卡片状态，绝不能仍停留在绿色正常态
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_1122\"]').getAttribute('data-pg-live-status') === 'err'",
                timeout=1500,
            )
            with self.muse_state.lock:
                self.assertEqual(self.muse_state.find("muse_alpha_1122")["last_keepalive"], orig_alpha_ka)

            # 2) 单号 test 瞬时未确认（HTTP 502）-> 仅提示错误，绝不误报「Muse2API 服务离线或不可达」
            with self.muse_state.lock:
                self.muse_state.test_outcomes["muse_idle_7788"] = {"transient": True}
            page.locator("[data-muse-account-id='muse_idle_7788'] [data-pg-muse-action='test']").click()
            page.wait_for_function(
                "() => document.getElementById('toast').textContent.includes('未确认')",
                timeout=3000,
            )
            self.assertTrue(page.locator("#toast").evaluate("el => el.classList.contains('toast-err')"))
            err_box_visible = page.locator("#museErrorBox").is_visible()
            if err_box_visible:
                self.assertNotIn("离线", page.locator("#museErrorTitle").inner_text(), "单号 502 瞬时失败不应误报服务离线")

            # 3) 单号 keepalive 忙碌 -> 真实 409 + 错误 toast，绝不误报成功
            with self.muse_state.lock:
                self.muse_state.keepalive_outcomes["muse_idle_7788"] = {"busy": True}
            page.locator("[data-muse-account-id='muse_idle_7788'] [data-pg-muse-action='keepalive']").click()
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('正在执行任务或检测')", timeout=3000)
            self.assertTrue(page.locator("#toast").evaluate("el => el.classList.contains('toast-err')"))

            # 4) 全部保活 busy -> 真实 409 + 错误 toast，绝不误报成功
            with self.muse_state.lock:
                self.muse_state.keepalive_all_busy = True
            page.click("#btnMuseKeepaliveAll")
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('保活任务正在执行中')", timeout=3000)
            self.assertTrue(page.locator("#toast").evaluate("el => el.classList.contains('toast-err')"))

            # 5) 全部保活部分失败：alpha 成功、warn 认证失败、idle 忙碌、cool 跳过
            with self.muse_state.lock:
                self.muse_state.keepalive_all_busy = False
                self.muse_state.keepalive_outcomes = {
                    "muse_alpha_1122": {"ok": True},
                    "muse_warn_5566": {"ok": False},
                    "muse_idle_7788": {"busy": True},
                    "muse_cool_3344": {"skipped": True},
                }
            with page.expect_response("**/api/muse-accounts/keepalive-all", timeout=5000) as resp_info:
                page.click("#btnMuseKeepaliveAll")
            ka_resp_data = resp_info.value.json()
            self.assertTrue(ka_resp_data.get("ok"))
            self.assertIs(ka_resp_data.get("partial"), True, f"混合结果应返回 partial=True: {ka_resp_data}")
            self.assertEqual(
                ka_resp_data.get("summary"),
                {"succeeded": 1, "failed": 1, "busy": 1, "skipped": 1, "unknown": 0},
                f"keepalive-all 顶层 summary 计数不匹配: {ka_resp_data}",
            )

            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_alpha_1122\"]').getAttribute('data-pg-live-status') === 'ok'",
                timeout=3000,
            )

            # 混合结果绝不得弹出全绿「全部 Muse 账号保活已完成」
            toast_text = page.locator("#toast").inner_text()
            toast_is_err = page.locator("#toast").evaluate("el => el.classList.contains('toast-err')")
            self.assertTrue(
                toast_is_err and "全部 Muse 账号保活已完成" not in toast_text,
                f"混合保活结果不应弹出全绿成功提示: text={toast_text!r}, toast_err={toast_is_err}",
            )

            # 验证每张卡片保活历史状态均真实反映各自结果，且忙碌必须为中文
            warn_foot = page.locator("[data-muse-account-id='muse_warn_5566'] [data-muse-keepalive-history]").inner_text()
            cool_foot = page.locator("[data-muse-account-id='muse_cool_3344'] [data-muse-keepalive-history]").inner_text()
            idle_foot = page.locator("[data-muse-account-id='muse_idle_7788'] [data-muse-keepalive-history]").inner_text()
            self.assertIn("上次成功保活", warn_foot)
            self.assertIn("明确失效", warn_foot)
            self.assertIn("需重新授权", warn_foot)
            self.assertIn("已跳过", cool_foot)
            self.assertIn("忙碌", idle_foot, f"忙碌状态应使用中文展示而非原始英文: {idle_foot}")
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_04_plugin_add_update_refresh_and_homepage_sync(self) -> None:
        now = int(time.time())
        with self.muse_state.lock:
            self.muse_state.accounts = [
                {
                    "id": "muse_exp_001",
                    "label": "待更新号",
                    "enabled": True,
                    "ok": False,
                    "essential_ok": True,
                    "cookie_count": 4,
                    "expires_at": now + 1800,
                    "one_tap_due": True,
                    "last_keepalive": now - 7200,
                    "checked_at": now - 300,
                    "note": "登录失效",
                }
            ]

        ctx, page, page_errors = self._new_page()
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_exp_001']")
            self.assertEqual(self.account_cache["muse2api"]["active"], 0)

            # 1) 打开「添加账号」引导 -> 模拟原生插件新增账号 -> 点击刷新检测 -> 引导确认 + 首页联动
            self._expand_muse_add_panel(page)
            page.click("#btnMuseGuideAdd")
            page.wait_for_selector("#museGuideBox:not([hidden])")
            with self.muse_state.lock:
                self.muse_state.accounts.append({
                    "id": "muse_plug_new_02",
                    "label": "插件新号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 6,
                    "expires_at": now + 20 * 86400,
                    "one_tap_due": False,
                    "last_keepalive": now - 60,
                    "checked_at": now - 60,
                    "note": "插件导入",
                })
            page.locator("#museGuideBox [data-pg-muse-action='reload']").click()
            page.wait_for_selector("[data-muse-account-id='muse_plug_new_02']")
            page.wait_for_selector("[data-muse-guide-notice='ok']")
            self.assertIn("插件新号", page.locator("#museGuideBox").inner_text())
            self.assertEqual(self.account_cache["muse2api"]["active"], 1)
            self.assertEqual(self.account_cache["muse2api"]["total"], 2)

            # 2) 打开「更新登录」引导 -> 先模拟旧版扩展误新增 -> 必须警告尚未更新
            page.locator("[data-muse-account-id='muse_exp_001'] [data-pg-muse-action='guide-update']").click()
            page.wait_for_selector("[data-muse-guide-target='muse_exp_001']")
            guide_text = page.locator("#museGuideBox").inner_text()
            self.assertIn("待更新号", guide_text)
            self.assertIn("muse_exp_001", guide_text)
            self.assertIn("1.0.4 起", guide_text)

            with self.muse_state.lock:
                self.muse_state.accounts.append({
                    "id": "muse_old_ext_dup_03",
                    "label": "旧版误增号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 5,
                    "expires_at": now + 15 * 86400,
                    "one_tap_due": False,
                    "last_keepalive": now - 30,
                    "checked_at": now - 30,
                    "note": "",
                })
            page.locator("#museGuideBox [data-pg-muse-action='reload']").click()
            page.wait_for_selector("[data-muse-account-id='muse_old_ext_dup_03']")
            page.wait_for_selector("[data-muse-guide-notice='warn']")
            self.assertIn("尚未更新", page.locator("#museGuideBox").inner_text())

            # 3) 再模拟 1.0.4+ 扩展更新目标账号 muse_exp_001 -> 刷新后引导确认 + 首页完全就绪（问题胶囊消失）
            with self.muse_state.lock:
                acc = self.muse_state.find("muse_exp_001")
                acc["ok"] = True
                acc["expires_at"] = now + 25 * 86400
                acc["one_tap_due"] = False
                acc["note"] = "1.0.4 扩展已更新"
            page.locator("#museGuideBox [data-pg-muse-action='reload']").click()
            page.wait_for_function(
                "() => document.querySelector('[data-muse-account-id=\"muse_exp_001\"]').getAttribute('data-pg-live-status') === 'ok'"
            )
            page.wait_for_selector("[data-muse-guide-notice='ok']")
            self.assertEqual(self.account_cache["muse2api"]["state"], "ok")
            self.assertEqual(self.account_cache["muse2api"]["active"], 3)

            # 首页同步：返回概览后验证首页无 cred:muse2api 异常且 Muse 行显示 3/3 可用
            self._return_to_overview(page)
            page.wait_for_function("() => document.getElementById('btnIssuesPill').hidden === true", timeout=8000)
            self.assertIn("3/3 可用", page.locator("tbody#tbody").inner_text())
            self.assertEqual(page.locator(".issue-item[data-issue-id='cred:muse2api']").count(), 0)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_05_video_cooldown_does_not_block_overall_and_offline_recovery(self) -> None:
        now = int(time.time())
        with self.muse_state.lock:
            self.muse_state.accounts = [
                {
                    "id": "muse_cool_only_01",
                    "label": "仅视频冷却号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 6,
                    "expires_at": now + 15 * 86400,
                    "video_cooldown_until": now + 3600,
                    "video_cooldown_left": 3600,
                    "one_tap_due": False,
                    "last_keepalive": now - 600,
                    "checked_at": now - 600,
                    "note": "视频冷却中",
                }
            ]

        ctx, page, page_errors = self._new_page()
        try:
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_cool_only_01']")

            # UI 卡片：健康行明确「对话/生图可用」，视频通道行独立展示「冷却中」
            health_row = page.locator("[data-muse-account-id='muse_cool_only_01'] [data-muse-row='health']").inner_text()
            video_row = page.locator("[data-muse-account-id='muse_cool_only_01'] [data-muse-row='video']").inner_text()
            self.assertIn("对话/生图可用", health_row)
            self.assertIn("冷却中", video_row)

            # 首页摘要：active=1（对话/生图整体可用），video_active=0
            self.assertEqual(self.account_cache["muse2api"]["total"], 1)
            self.assertEqual(self.account_cache["muse2api"]["active"], 1)
            self.assertEqual(self.account_cache["muse2api"]["video_active"], 0)

            # 仅视频冷却不应在首页标为「凭据异常」，且新手引导应认可 Muse 账号已就绪
            page.evaluate("() => window.pollStatus && window.pollStatus({ manual: true })")
            time.sleep(0.25)
            muse_issue_text = page.evaluate(
                """() => {
                  const el = document.querySelector(".issue-item[data-issue-id='cred:muse2api']");
                  return el ? el.innerText : "";
                }"""
            )
            self.assertNotIn("凭据异常", muse_issue_text, f"仅视频冷却不应在首页标为凭据异常: {muse_issue_text!r}")

            page.evaluate("() => { const b = document.getElementById('onboardingBanner'); if (b) b.style.display = 'flex'; }")
            muse_step_info = page.evaluate(
                """() => {
                  const el = document.querySelector("#onboardingBanner [data-pg-step='muse']")
                    || document.querySelector("#onboardingBanner [data-pg-action='open-muse']");
                  if (!el) return { found: false, text: "", cls: "" };
                  const card = el.closest(".ob-step, .onboarding-step-card, [data-pg-step]") || el;
                  return { found: true, text: card.innerText || "", cls: card.className || "" };
                }"""
            )
            self.assertTrue(muse_step_info["found"], "未找到新手引导中的 Muse 步骤")
            self.assertTrue(
                ("已完成" in muse_step_info["text"]) or ("已就绪" in muse_step_info["text"]) or ("done" in muse_step_info["cls"]),
                f"仅视频冷却账号应被新手引导认可为已就绪: {muse_step_info}",
            )

            # 路由验证：auto/image-best 与 auto/chat-best 仍可路由到 muse2api，仅 auto/video-best 不可用 (503)
            muse_models = [
                model_catalog.classify_model_meta("muse2api", "muse-spark", "Muse Spark"),
                model_catalog.classify_model_meta("muse2api", "muse-image-2.0", "Muse Image 2.0"),
                model_catalog.classify_model_meta("muse2api", "muse-video-2.0", "Muse Video 2.0"),
            ]
            services = [{"id": "muse2api", "name": "Muse2API", "port": self.muse_port}]

            def fake_probe_http(port, path, headers=None, timeout=1.5):
                if port == 18610 and path == "/admin/status":
                    with self.muse_state.lock:
                        return {"accounts": [dict(a) for a in self.muse_state.accounts]}
                raise RuntimeError("offline")

            with (
                patch.object(account_probe, "_http_get_json", side_effect=fake_probe_http),
                patch.object(model_catalog, "list_service_models", return_value={"ok": True, "models": muse_models}),
                patch.object(grok_adapter, "is_configured", return_value=False),
                patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}),
            ):
                caps = account_probe.get_gateway_tier_capabilities(self.tmp.name, force_refresh=True, get_api_key=lambda _: FAKE_API_KEY)
                self.assertEqual(caps["muse2api"]["account_count"], 1)
                self.assertEqual(caps["muse2api"]["video_account_count"], 0)
                cands_img = v1_gateway.resolve_model_candidates("auto/image-best", services, lambda _: FAKE_API_KEY, tier_caps=caps)
                cands_chat = v1_gateway.resolve_model_candidates("auto/chat-best", services, lambda _: FAKE_API_KEY, tier_caps=caps)
                self.assertEqual((cands_img[0][0], cands_img[0][1]), ("muse2api", "muse-image-2.0"))
                self.assertEqual((cands_chat[0][0], cands_chat[0][1]), ("muse2api", "muse-spark"))
                with self.assertRaises(v1_gateway.V1Error) as vid_err:
                    v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: FAKE_API_KEY, tier_caps=caps)
                self.assertEqual(vid_err.exception.status, 503)

            # 离线 -> 恢复全链路
            self.active_muse_port = _unused_local_port()
            self.sessions.invalidate_all()
            page.click("#btnMuseReload")
            page.wait_for_selector("#museErrorBox:not([hidden])")
            self.assertIn("无法连接 Muse2API", page.locator("#museErrorText").inner_text())
            self.assertEqual(self.account_cache["muse2api"]["state"], "offline")

            self.active_muse_port = self.muse_port
            self.sessions.invalidate_all()
            page.click("#btnMuseRetry")
            page.wait_for_function("() => document.getElementById('museErrorBox').hidden === true")
            self.assertEqual(self.account_cache["muse2api"]["active"], 1)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_06_initial_status_race_deterministic_and_malicious_urls_rejected(self) -> None:
        # 确定性复现首帧竞态：延迟 access.js 加载，确保首轮 /api/status 在 access.js 执行前完成 applyState
        ctx = self.browser.new_context(viewport={"width": 1100, "height": 660})
        page = ctx.new_page()
        page_errors: list[str] = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        status_done = threading.Event()
        open_requests: list[dict] = []

        def _track_open(request) -> None:
            if request.method == "POST" and urlparse(request.url).path == "/api/open":
                try:
                    open_requests.append(request.post_data_json or {})
                except Exception:
                    open_requests.append({})

        page.on("request", _track_open)

        def _on_status(route) -> None:
            resp = route.fetch()
            route.fulfill(response=resp)
            status_done.set()

        def _delay_access_js(route) -> None:
            # 最多等待首轮 /api/status 放行后再返回 access.js，确定性构造“脚本加载前状态已到”
            status_done.wait(timeout=3.0)
            time.sleep(0.08)
            route.continue_()

        page.route("**/api/status", _on_status)
        page.route("**/access.js*", _delay_access_js)

        try:
            page.goto(self.base_url, wait_until="domcontentloaded")
            page.wait_for_selector("tbody#tbody tr")
            self.assertTrue(status_done.is_set(), "首轮 /api/status 应在页面加载完成前返回")
            self.assertNotEqual(self.muse_port, 18610, "测试应使用非默认临时端口")

            # 立刻打开 Muse 页签（不等下一次 3s 轮询）并验证合法非默认端口下载链接与高级后台均成功打开
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='muse_alpha_1122']")

            expected_ext = f"http://127.0.0.1:{self.muse_port}/admin/extension"
            expected_adm = f"http://127.0.0.1:{self.muse_port}/"

            def _click_and_expect_open(selector: str, expected_target: str) -> None:
                def _match(resp) -> bool:
                    if not (resp.request.method == "POST" and urlparse(resp.url).path == "/api/open"):
                        return False
                    try:
                        data = resp.request.post_data_json or {}
                    except Exception:
                        return False
                    return data.get("kind") == "url" and data.get("target") == expected_target

                with page.expect_response(_match, timeout=5000) as info:
                    page.click(selector)
                r = info.value
                self.assertEqual(r.status, 200)
                self.assertTrue(r.json().get("ok"))

            _click_and_expect_open("#btnMuseDownloadExt", expected_ext)
            _click_and_expect_open("#btnMuseOpenAdmin", expected_adm)
            self.assertIn(expected_ext, self.opened_urls)
            self.assertIn(expected_adm, self.opened_urls)
            self.assertFalse(any(":18610" in u for u in self.opened_urls))

            # 恶意地址拒绝：通过路由篡改 /api/muse-accounts/list 返回恶意 URL，确认拦截且绝不触发 /api/open
            bad_cases = [
                ("https://evil.example/admin/extension", "//evil.example/"),
                (f"http://127.0.0.1:{self.muse_port}/admin/extension?next=evil", f"http://127.0.0.1:{self.muse_port}/?redirect=evil"),
                ("http://127.0.0.1:18610/admin/extension", "http://127.0.0.1:18610/"),
            ]
            open_count_before = len(open_requests)
            opened_len_before = len(self.opened_urls)
            current_bad = {"ext": "", "adm": ""}

            def _inject_bad_urls(route) -> None:
                resp = route.fetch()
                payload = json.loads(resp.text())
                payload["extension_url"] = current_bad["ext"]
                payload["admin_url"] = current_bad["adm"]
                route.fulfill(
                    status=resp.status,
                    headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                    body=json.dumps(payload, ensure_ascii=False),
                )

            page.route("**/api/muse-accounts/list", _inject_bad_urls)
            for bad_ext, bad_adm in bad_cases:
                current_bad["ext"] = bad_ext
                current_bad["adm"] = bad_adm
                with page.expect_response(lambda r: urlparse(r.url).path == "/api/muse-accounts/list", timeout=5000):
                    page.click("#btnMuseReload")
                page.wait_for_function("() => !document.getElementById('btnMuseDownloadExt').disabled")
                page.click("#btnMuseDownloadExt")
                page.wait_for_function("() => document.getElementById('toast').textContent.includes('未通过本机安全校验')")
                page.click("#btnMuseOpenAdmin")
                page.wait_for_function("() => document.getElementById('toast').textContent.includes('未通过本机安全校验')")

            self.assertEqual(len(open_requests), open_count_before, f"恶意地址不应发出 /api/open 请求: {open_requests[open_count_before:]}")
            self.assertEqual(len(self.opened_urls), opened_len_before, f"恶意地址不应调用 webbrowser.open: {self.opened_urls[opened_len_before:]}")
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()
