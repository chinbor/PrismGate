# -*- coding: utf-8 -*-
"""Grok Build 刷新能力与到期时间展示的隔离 Playwright 回归测试。

使用临时端口与模拟数据托管真实 ui/ 资源，不读取真实配置、不连接真实服务。
覆盖双账号（正常 / 需重授权）、未知与无效时间、过期不直接判重登、无 Build 账号与 Web/Build 隔离。
"""
from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"

STATIC = {
    "/style.css": "text/css",
    "/history.css": "text/css",
    "/access.css": "text/css",
    "/model_details.css": "text/css",
    "/app.js": "application/javascript",
    "/history.js": "application/javascript",
    "/access.js": "application/javascript",
    "/model_details.js": "application/javascript",
    "/ops.js": "application/javascript",
    "/nav.js": "application/javascript",
    "/plugins.js": "application/javascript",
    "/plugins.css": "text/css",
}


class _MockGrokBuildState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.accounts: list[dict] = []
        self.posts: list[tuple[str, dict]] = []
        self.asset_queries: dict[str, str] = {}


def _make_handler(st: _MockGrokBuildState):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *_a) -> None:
            return

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, obj: dict) -> None:
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            p = parsed.path
            if p in ("/", "/index.html"):
                self._send(200, (UI_DIR / "index.html").read_bytes(), "text/html; charset=utf-8")
                return
            if p in STATIC:
                with st.lock:
                    st.asset_queries[p] = parsed.query
                self._send(200, (UI_DIR / p[1:]).read_bytes(), STATIC[p] + "; charset=utf-8")
                return
            if p == "/api/status":
                self._json(200, {"seq": 1, "timestamp": "20:52:00", "running_count": 1, "total_count": 1, "services": []})
                return
            if p == "/api/preflight":
                self._json(200, {"ok": True, "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []})
                return
            if p == "/api/account-sync":
                self._json(200, {"ok": True, "state": {"chrome_available": True, "healing": False, "accounts": []}})
                return
            self._json(200, {"ok": True, "accounts": [], "items": []})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            p = parsed.path
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8") or "{}")
            with st.lock:
                st.posts.append((p, body))
                accounts = list(st.accounts)
            if p in ("/api/grok-accounts/list", "/api/grok-accounts/auto-login"):
                self._json(200, {"ok": True, "authed": True, "channels": ["Web", "Build"], "accounts": accounts})
                return
            self._json(200, {"ok": True})

    return H


class GrokBuildRefreshUiE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockGrokBuildState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, args=(0.05,), daemon=True)
        cls.thread.start()
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(channel="msedge", headless=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(2)

    def _open_grok_tab(self, accounts: list[dict]):
        with self.state.lock:
            self.state.accounts = accounts
            self.state.posts.clear()
        ctx = self.browser.new_context(viewport={"width": 1360, "height": 820})
        page = ctx.new_page()
        page.goto(self.base + "/", wait_until="load")
        page.wait_for_selector("#desktopNav")
        page.click('.desktop-nav-item[data-view="accounts"]')
        page.wait_for_selector("#accountSyncModal.show")
        page.click("#accountTabGrok")
        page.wait_for_selector("#grokAuthedBox:not([hidden])")
        return ctx, page

    def _expected_local(self, page, iso_str: str) -> str:
        return page.evaluate(
            """(iso) => {
              const d = new Date(Date.parse(iso));
              const pad = (n) => String(n).padStart(2, '0');
              return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
            }""",
            iso_str,
        )

    def test_01_dual_accounts_normal_vs_reauth_and_web_build_isolation(self) -> None:
        due_iso = "2026-12-26T04:30:00Z"
        exp_iso = "2026-12-26T08:00:00Z"
        reauth_exp_iso = "2026-12-25T10:00:00Z"
        ctx, page = self._open_grok_tab(
            [
                {
                    "id": "grok_acc_ok",
                    "label": "DualNormal",
                    "provider": "web",
                    "enabled": True,
                    "web_id": "w_ok",
                    "web_status": "ok",
                    "web_quota": "150/200",
                    "build_id": "b_ok",
                    "build_status": "ok",
                    "build_quota": "令牌有效",
                    "build_needs_reauth": False,
                    "build_refreshable": True,
                    "build_refresh_due_at": due_iso,
                    "build_expires_at": exp_iso,
                },
                {
                    "id": "grok_acc_reauth",
                    "label": "DualReauth",
                    "provider": "web",
                    "enabled": True,
                    "web_id": "w_reauth",
                    "web_status": "ok",
                    "web_quota": "90/200",
                    "build_id": "b_reauth",
                    "build_status": "ok",
                    "build_needs_reauth": True,
                    "build_refreshable": True,
                    "build_refresh_due_at": due_iso,
                    "build_expires_at": reauth_exp_iso,
                },
            ]
        )
        try:
            page.wait_for_selector("[data-grok-account-id='grok_acc_ok']")
            page.wait_for_selector("[data-grok-account-id='grok_acc_reauth']")

            panel_text = page.text_content("#grokAccountPanel") or ""
            self.assertNotIn("console", panel_text.lower())

            # 账号 A（正常）：Build 行展示能力与本地时间，Web 行保持原额度语义
            exp_due_local = self._expected_local(page, due_iso)
            exp_tok_local = self._expected_local(page, exp_iso)
            ok_web = page.locator("[data-grok-account-id='grok_acc_ok'] [data-grok-channel='web']")
            ok_build = page.locator("[data-grok-account-id='grok_acc_ok'] [data-grok-channel='build']")
            self.assertEqual(ok_web.get_attribute("data-pg-live-state"), "ok")
            self.assertIn("150/200", ok_web.locator(".pg-gw-msg").inner_text())
            self.assertEqual(ok_build.get_attribute("data-pg-live-state"), "ok")
            ok_build_msg = ok_build.locator(".pg-gw-msg").inner_text()
            self.assertIn("支持自动刷新", ok_build_msg)
            self.assertIn(f"预计刷新 {exp_due_local}", ok_build_msg)
            self.assertIn(f"令牌到期 {exp_tok_local}", ok_build_msg)
            self.assertNotIn("需设备授权", ok_build_msg)

            # 账号 B（需重授权）：不被 Web 健康或 build_refreshable=true 覆盖，且 Web 独立保持健康
            reauth_web = page.locator("[data-grok-account-id='grok_acc_reauth'] [data-grok-channel='web']")
            reauth_build = page.locator("[data-grok-account-id='grok_acc_reauth'] [data-grok-channel='build']")
            self.assertEqual(reauth_web.get_attribute("data-pg-live-state"), "ok")
            self.assertIn("90/200", reauth_web.locator(".pg-gw-msg").inner_text())
            self.assertEqual(reauth_build.get_attribute("data-pg-live-state"), "err")
            reauth_build_msg = reauth_build.locator(".pg-gw-msg").inner_text()
            self.assertIn("需设备授权", reauth_build_msg)
            self.assertNotIn("支持自动刷新", reauth_build_msg)
            self.assertTrue(
                page.locator("[data-grok-account-id='grok_acc_reauth'] [data-pg-grok-action='build-sync']").is_visible()
            )

            # 未触发任何刷新动作且资源版本为 ps8
            refresh_posts = [p for p, _ in self.state.posts if p == "/api/grok-accounts/refresh"]
            self.assertEqual(refresh_posts, [])
            self.assertEqual(self.state.asset_queries.get("/access.js"), "v=20261228muse1")
        finally:
            ctx.close()

    def test_02_unknown_invalid_time_past_expiry_and_no_build_account(self) -> None:
        past_exp_iso = "2020-01-01T00:00:00Z"
        ctx, page = self._open_grok_tab(
            [
                {
                    "id": "grok_acc_unknown",
                    "label": "UnknownAndPastExp",
                    "provider": "web",
                    "enabled": True,
                    "web_id": "w_unk",
                    "web_status": "ok",
                    "web_quota": "70/200",
                    "build_id": "b_unk",
                    "build_status": "ok",
                    "build_needs_reauth": False,
                    "build_refreshable": None,
                    "build_refresh_due_at": "invalid-date-value",
                    "build_expires_at": past_exp_iso,
                },
                {
                    "id": "grok_acc_web_only",
                    "label": "WebOnlyNoBuild",
                    "provider": "web",
                    "enabled": True,
                    "web_id": "w_only",
                    "web_status": "ok",
                    "web_quota": "110/200",
                    "build_id": "",
                    "build_status": "missing",
                    "build_refreshable": True,
                    "build_refresh_due_at": "2026-12-26T04:30:00Z",
                    "build_expires_at": "2026-12-26T08:00:00Z",
                },
            ]
        )
        try:
            page.wait_for_selector("[data-grok-account-id='grok_acc_unknown']")
            page.wait_for_selector("[data-grok-account-id='grok_acc_web_only']")

            # 未知/无效时间不猜；过去到期不直接判成重登
            unk_build = page.locator("[data-grok-account-id='grok_acc_unknown'] [data-grok-channel='build']")
            self.assertEqual(unk_build.get_attribute("data-pg-live-state"), "ok")
            unk_msg = unk_build.locator(".pg-gw-msg").inner_text()
            self.assertNotIn("支持自动刷新", unk_msg)
            self.assertNotIn("不支持自动刷新", unk_msg)
            self.assertNotIn("预计刷新", unk_msg)
            self.assertNotIn("需设备授权", unk_msg)
            self.assertIn(f"令牌到期 {self._expected_local(page, past_exp_iso)}", unk_msg)

            # 无 Build 账号不显示额外信息
            web_only_build_msg = page.locator("[data-grok-account-id='grok_acc_web_only'] [data-grok-channel='build'] .pg-gw-msg").inner_text()
            self.assertNotIn("支持自动刷新", web_only_build_msg)
            self.assertNotIn("预计刷新", web_only_build_msg)
            self.assertNotIn("令牌到期", web_only_build_msg)

            refresh_posts = [p for p, _ in self.state.posts if p == "/api/grok-accounts/refresh"]
            self.assertEqual(refresh_posts, [])
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()
