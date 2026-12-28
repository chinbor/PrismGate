# -*- coding: utf-8 -*-
"""首页与账号托管读取 product_status 的隔离可见入口回归。

临时端口托管真实 ui/ 资源，只用合成假数据，不连接在线实例或真实账号。
"""
from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

from tests.unit.test_product_status_ui import _build_fixtures

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"
FAKE_EMAIL = "demo.product@example.test"


def _service(sid, name, port, account):
    return {
        "id": sid,
        "name": name,
        "desc": "独立账号 · Web / Build" if sid == "grok2api" else f"{name} 网关",
        "port": port,
        "admin_url": f"http://127.0.0.1:{port}/",
        "running": True,
        "user_stopped": False,
        "pid": 1000 + port,
        "mem_mb": 32.0,
        "autostart": True,
        "watchdog_restarts": 0,
        "account": account,
    }


def _status_payload(fixtures, mode="unified"):
    home = fixtures["home"]
    if mode == "legacy":
        services = [
            _service("aistudio2api", "AIStudio2API", 2048, {"state": "ok", "summary": "2 个正常账号"}),
            _service("gemini2api", "Gemini2API", 8007, {"state": "ok", "summary": "1 个正常账号"}),
            _service("flowmusic2api", "FlowMusic2API", 8008, {"state": "ok", "summary": "正常 · 180 积分"}),
            _service("flow2api", "Flow2API", 8009, {"state": "ok", "summary": "正常 · 320 积分"}),
            _service("vids2api", "Vids2API", 8687, {"state": "ok", "summary": "1/1 在线"}),
            _service("muse2api", "Muse2API", 18610, {"state": "ok", "summary": "Muse 已就绪"}),
            _service("grok2api", "Grok2API", 8010, {"state": "ok", "summary": "Web / Build 可用"}),
        ]
    else:
        services = [
            _service("aistudio2api", "AIStudio2API", 2048, {"state": "ok", "summary": "2 个正常账号", "product_status": home["pending"]}),
            _service("gemini2api", "Gemini2API", 8007, {"state": "ok", "summary": "1 个正常账号"}),
            _service("flowmusic2api", "FlowMusic2API", 8008, {"state": "ok", "summary": "正常 · 180 积分"}),
            _service("flow2api", "Flow2API", 8009, {"state": "ok", "summary": "1/1 在线", "product_status": home["disabled"]}),
            _service("vids2api", "Vids2API", 8687, {"state": "ok", "summary": "1/1 在线", "product_status": home["vids"]}),
            _service("muse2api", "Muse2API", 18610, {"state": "ok", "summary": "Muse 已就绪", "product_status": home["muse"]}),
            _service("grok2api", "Grok2API", 8010, {"state": "ok", "summary": "Console 可用", "product_status": home["grok"]}),
        ]
    return {
        "seq": 1,
        "timestamp": "17:20:00",
        "running_count": 7,
        "total_count": 7,
        "autostart_count": 7,
        "all_autostart": True,
        "manager_autostart": False,
        "watchdog_enabled": True,
        "notify_enabled": True,
        "low_credit_warn": 200,
        "cookie_expire_warn_days": 7,
        "colab_idle_stop_minutes": 30,
        "proxy_url": "",
        "total_log_mb": 1.2,
        "model_total": 2,
        "model_alias_count": 1,
        "total_watchdog_restarts": 0,
        "services": services,
        "colab": {"installed": True, "authenticated": False, "active_sessions": 0, "state": "unknown", "summary": "未授权"},
    }


def _gw(state, label, product_status=None, **extra):
    row = {
        "state": state,
        "label": label,
        "health_state": state,
        "health_label": label,
        "usable": state == "ok",
        "reason": "ok" if state == "ok" else state,
        "enabled": True,
        "sync_status": "ok",
        "sync_outcome": "verified_health",
    }
    row.update(extra)
    if product_status is not None:
        row["product_status"] = product_status
    return row


class _MockState:
    def __init__(self):
        self.fixtures = _build_fixtures()
        self.mode = "unified"


def _handler(state):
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
            path = urlparse(self.path).path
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
                self._json(200, _status_payload(state.fixtures, state.mode))
                return
            if path == "/api/preflight":
                self._json(200, {"ok": True, "checked_at": "17:20:00", "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []})
                return
            if path == "/api/account-sync":
                hosting = state.fixtures["hosting"]
                accounts = [{
                    "email": FAKE_EMAIL,
                    "tier": "Pro",
                    "live_status": "warn",
                    "profile_ready": True,
                    "sync_aistudio2api": True,
                    "sync_gemini2api": True,
                    "sync_flow2api": True,
                    "sync_flowmusic2api": True,
                    "sync_vids2api": True,
                    "auto_heal": True,
                    "gateways": {
                        "aistudio2api": _gw("ok", "正常", hosting["google_pending"]),
                        "gemini2api": _gw("ok", "正常"),
                        "flow2api": _gw("ok", "正常", hosting["google_disabled"]),
                        "flowmusic2api": _gw("ok", "正常"),
                        "vids2api": _gw("ok", "正常", hosting["google_quota"]),
                    },
                }]
                self._json(200, {"ok": True, "state": {"chrome_available": True, "healing": False, "accounts": accounts}})
                return
            self._json(200, {"ok": True, "accounts": [], "items": []})

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length:
                self.rfile.read(length)
            path = urlparse(self.path).path
            if path.startswith("/api/grok-accounts/"):
                grok = dict(state.fixtures["hosting"]["grok_account"])
                grok.update({
                    "label": "Grok Demo",
                    "status": "ok",
                    "web_ready": True,
                    "build_ready": True,
                    "web_status": "ok",
                    "build_status": "ok",
                    "providers": ["web", "build"],
                })
                self._json(200, {"ok": True, "accounts": [grok], "channels": ["Web", "Build", "Console"], "build_enabled": True})
                return
            if path.startswith("/api/muse-accounts/"):
                payload = dict(state.fixtures["hosting"]["muse_list"])
                payload["ok"] = True
                self._json(200, payload)
                return
            self._json(200, {"ok": True})

    return Handler


class ProductStatusVisibleUiE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = _MockState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(cls.state))
        cls.port = cls.server.server_address[1]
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

    def _open(self):
        ctx = self.browser.new_context(viewport={"width": 1360, "height": 820})
        page = ctx.new_page()
        page.goto(f"http://127.0.0.1:{self.port}/", wait_until="domcontentloaded")
        page.wait_for_selector("tr[data-service-id='vids2api']")
        return ctx, page

    def test_home_and_hosting_visible_entries_follow_product_status(self):
        self.state.mode = "unified"
        ctx, page = self._open()
        try:
            page.wait_for_function(
                """() => {
                  const text = (id) => (document.querySelector(`tr[data-service-id="${id}"]`) || {}).innerText || '';
                  return text('vids2api').includes('额度')
                    && text('flow2api').includes('已停用')
                    && text('aistudio2api').includes('待确认')
                    && text('muse2api').includes('仅视频冷却')
                    && text('grok2api').includes('Web')
                    && text('grok2api').includes('Build')
                    && !/console/i.test(text('grok2api'));
                }"""
            )
            page.click("#btnIssuesPill")
            page.wait_for_function(
                """() => {
                  const text = (document.getElementById('issuesList') || {}).innerText || '';
                  return text.includes('已停用')
                    && text.includes('待确认')
                    && /额度|配额/.test(text)
                    && text.includes('部分可用')
                    && text.includes('Build 冷却')
                    && !text.includes('需要后端字段')
                    && !/console/i.test(text);
                }"""
            )
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector("#accountSyncList .pg-acc-card")
            page.wait_for_function(
                """() => {
                  const card = document.querySelector('#accountSyncList .pg-acc-card');
                  const text = card ? card.innerText : '';
                  return text.includes('待确认') && text.includes('已停用') && /额度/.test(text);
                }"""
            )
            page.click("#accountTabGrok")
            page.wait_for_selector("[data-grok-account-id]")
            page.wait_for_function(
                """() => {
                  const card = document.querySelector('[data-grok-account-id]');
                  const text = card ? card.innerText : '';
                  return text.includes('Web') && /冷却/.test(text) && !/console/i.test(text);
                }"""
            )
            page.click("#accountTabMuse")
            page.wait_for_selector("[data-muse-account-id='acc_a']")
            page.wait_for_function(
                """() => {
                  const a = document.querySelector('[data-muse-account-id="acc_a"]');
                  const b = document.querySelector('[data-muse-account-id="acc_b"]');
                  return a && b
                    && a.querySelector('[data-muse-video-state="ok"]')
                    && b.querySelector('[data-muse-video-state="cooldown"]');
                }"""
            )
            body = page.inner_text("body")
            self.assertNotRegex(body, r"(?i)(cookie=|sso=|password=|access_token)")
        finally:
            ctx.close()

    def test_legacy_home_response_still_shows_summary(self):
        self.state.mode = "legacy"
        ctx, page = self._open()
        try:
            page.wait_for_function(
                """() => {
                  const row = document.querySelector('tr[data-service-id="vids2api"]');
                  return row && row.innerText.includes('1/1 在线');
                }"""
            )
        finally:
            ctx.close()
            self.state.mode = "unified"


if __name__ == "__main__":
    unittest.main()
