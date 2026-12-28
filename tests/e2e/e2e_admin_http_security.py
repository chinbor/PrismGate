# -*- coding: utf-8 -*-
"""离线端到端回归：桌面首开、本地控制台、MCP/check 合法调用与管理权限反例。"""
from __future__ import annotations

import json
import threading
import unittest
import urllib.request
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch

import app
from core import admin_http_security


class AdminHttpSecurityE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        admin_http_security.session_store().clear()
        self.addCleanup(admin_http_security.session_store().clear)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(self.server.server_close)
        worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port
        self.base = f"http://127.0.0.1:{self.port}"
        self.origin = self.base
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.enterContext(patch.object(app, "get_fast_status", return_value={"ok": True, "seq": 7, "services": []}))
        self.enterContext(patch.object(app, "show_main_window"))
        self.enterContext(patch.object(app, "_v1_gateway_info", return_value={
            "base_url": self.base,
            "api_key": "gm_e2e_secret",
            "auth_required": True,
        }))
        self.enterContext(patch.dict(app._SETTINGS, {
            "require_v1_auth": True,
            "v1_api_key": "gm_e2e_secret",
        }))
        self.enterContext(patch.object(app.v1_gateway, "get_capabilities_catalog", return_value={"models": []}))
        self.enterContext(patch.object(app.v1_gateway, "cancel_task", return_value=(False, "missing")))
        self.enterContext(patch.object(app.v1_gateway, "list_tasks", return_value=[]))

    def _http(self, method: str, path: str, *, headers=None, body: bytes | None = None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, raw
        finally:
            conn.close()

    def test_desktop_first_open_console_mcp_and_negative_csrf(self) -> None:
        with self.opener.open(self.base + "/", timeout=4) as resp:
            html = resp.read()
            self.assertIsNone(resp.headers.get("Set-Cookie"))
        self.assertIn(b"PrismGate", html)
        with self.opener.open(self.base + "/app.js", timeout=4) as resp:
            cookie = resp.headers.get("Set-Cookie", "")
        self.assertIn(admin_http_security.COOKIE_NAME, cookie)
        pair = cookie.split(";", 1)[0]

        req = urllib.request.Request(
            self.base + "/api/status",
            headers={
                "Origin": self.origin,
                "Sec-Fetch-Site": "same-origin",
                "Cookie": pair,
            },
        )
        with self.opener.open(req, timeout=4) as resp:
            status_payload = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(status_payload["seq"], 7)

        with self.opener.open(self.base + "/api/v1-gateway/capabilities", timeout=4) as resp:
            caps = json.loads(resp.read().decode("utf-8"))
        self.assertTrue(caps.get("ok"))

        cancel_req = urllib.request.Request(
            self.base + "/api/v1-gateway/tasks/cancel",
            data=b'{"id":"e2e-missing"}',
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.opener.open(cancel_req, timeout=4) as resp:
            cancel_payload = json.loads(resp.read().decode("utf-8"))
        self.assertIn("ok", cancel_payload)

        show_req = urllib.request.Request(
            self.base + "/api/window/show",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.opener.open(show_req, timeout=4) as resp:
            self.assertTrue(json.loads(resp.read().decode("utf-8")).get("ok"))

        status, _, raw = self._http("GET", "/api/status", headers={
            "Origin": "https://evil.example",
            "Sec-Fetch-Site": "cross-site",
        })
        self.assertEqual(status, 403)

        status, _, raw = self._http("GET", "/api/v1-gateway", headers={
            "Origin": self.origin,
            "Sec-Fetch-Site": "same-origin",
            "Cookie": pair,
        })
        self.assertEqual(status, 200)
        self.assertIn(b"gm_e2e_secret", raw)

        status, _, raw = self._http("GET", "/api/v1-gateway", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 200)
        self.assertNotIn(b"gm_e2e_secret", raw)

        status, _, raw = self._http("GET", "/v1/models")
        self.assertEqual(status, 401)
        self.assertNotIn(b"gm_e2e_secret", raw)
