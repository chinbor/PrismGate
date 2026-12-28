# -*- coding: utf-8 -*-
"""管理路由 HTTP 集成测试：临时端口、假密钥、正反例，不访问真实服务或账号。"""
from __future__ import annotations

import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from tests.compat import http_host as app
from core import admin_http_security


class AdminHttpSecurityIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        admin_http_security.session_store().clear()
        self.addCleanup(admin_http_security.session_store().clear)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(self.server.server_close)
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join, 2)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port
        self.host = f"127.0.0.1:{self.port}"
        self.origin = f"http://{self.host}"
        self.enterContext(patch.object(app, "get_fast_status", return_value={"ok": True, "seq": 1}))
        self.enterContext(patch.object(app, "show_main_window"))
        self.enterContext(patch.object(app, "_v1_gateway_info", return_value={
            "base_url": f"http://127.0.0.1:{self.port}",
            "api_key": "gm_test_secret_never_log",
            "auth_required": True,
        }))
        self.enterContext(patch.dict(app._SETTINGS, {
            "require_v1_auth": True,
            "v1_api_key": "gm_test_secret_never_log",
            "v1_cors_allowed_origins": ["http://localhost:5173"],
        }))
        self.enterContext(patch.object(app.v1_gateway, "get_capabilities_catalog", return_value={"models": []}))
        self.enterContext(patch.object(app.v1_gateway, "cancel_task", return_value=(False, "missing")))
        self.enterContext(patch.object(app.v1_gateway, "list_tasks", return_value=[]))

    def _request(self, method: str, path: str, *, headers=None, body: bytes | None = None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, raw
        finally:
            conn.close()

    def _json(self, method: str, path: str, **kwargs):
        status, hdrs, raw = self._request(method, path, **kwargs)
        data = json.loads(raw.decode("utf-8")) if raw else {}
        return status, hdrs, data

    def test_local_tool_status_mcp_window_show_and_check_style_get_remain_available(self) -> None:
        status, _, data = self._json("GET", "/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(data["seq"], 1)

        status, _, data = self._json("GET", "/api/v1-gateway")
        self.assertEqual(status, 200)
        self.assertEqual(data["gateway"]["api_key"], "gm_test_secret_never_log")

        status, _, data = self._json("GET", "/api/v1-gateway/capabilities")
        self.assertEqual(status, 200)
        self.assertTrue(data.get("ok"))

        status, _, data = self._json(
            "POST",
            "/api/window/show",
            headers={"Content-Type": "application/json"},
            body=b"{}",
        )
        self.assertEqual(status, 200)
        self.assertTrue(data.get("ok"))
        app.show_main_window.assert_called()

        status, _, data = self._json(
            "POST",
            "/api/v1-gateway/tasks/cancel",
            headers={"Content-Type": "application/json"},
            body=b'{"id":"missing-task"}',
        )
        self.assertIn(status, (200, 404))
        self.assertNotEqual(status, 403)

    def test_console_first_open_sets_session_and_same_origin_calls_succeed(self) -> None:
        status, hdrs, raw = self._request("GET", "/", headers={
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
        })
        self.assertEqual(status, 200)
        self.assertIn(b"<html", raw.lower())
        self.assertNotIn("set-cookie", hdrs)

        status, hdrs, raw = self._request("GET", "/app.js", headers={
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Dest": "script",
        })
        self.assertEqual(status, 200)
        cookie = hdrs.get("set-cookie", "")
        self.assertIn(admin_http_security.COOKIE_NAME, cookie)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        pair = cookie.split(";", 1)[0]

        status, _, data = self._json("GET", "/api/status", headers={
            "Origin": self.origin,
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "cors",
            "Cookie": pair,
        })
        self.assertEqual(status, 200)
        self.assertEqual(data["seq"], 1)

        status, _, data = self._json("GET", "/api/v1-gateway", headers={
            "Origin": self.origin,
            "Sec-Fetch-Site": "same-origin",
            "Cookie": pair,
        })
        self.assertEqual(status, 200)
        self.assertEqual(data["gateway"]["api_key"], "gm_test_secret_never_log")

    def test_negative_host_origin_fetch_session_and_secret_redaction(self) -> None:
        status, _, data = self._json("GET", "/api/status", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)
        self.assertFalse(data.get("ok"))

        status, _, data = self._json("GET", "/api/status", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 403)

        status, _, data = self._json("GET", "/api/status", headers={
            "Origin": self.origin,
            "Sec-Fetch-Site": "same-origin",
        })
        self.assertEqual(status, 401)

        status, _, data = self._json(
            "POST",
            "/api/window/show",
            headers={"Origin": "https://evil.example", "Content-Type": "application/json"},
            body=b"{}",
        )
        self.assertEqual(status, 403)
        app.show_main_window.assert_not_called()

        status, hdrs, data = self._json("GET", "/api/v1-gateway", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(status, 200)
        self.assertEqual(data["gateway"]["api_key"], "")
        self.assertNotIn("gm_test_secret_never_log", json.dumps(data))
        for key in hdrs:
            self.assertFalse(key.startswith("access-control-"))

        status, _, _ = self._request("GET", "/", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)

    def test_v1_auth_media_and_admin_cors_contract_are_unchanged(self) -> None:
        status, hdrs, raw = self._request("GET", "/v1/models")
        self.assertEqual(status, 401)
        self.assertNotIn(b"gm_test_secret_never_log", raw)

        status, hdrs, _ = self._request(
            "OPTIONS",
            "/api/status",
            headers={"Origin": "http://localhost:5173", "Access-Control-Request-Method": "GET"},
        )
        self.assertEqual(status, 405)
        for key in hdrs:
            self.assertFalse(key.startswith("access-control-"))

        status, hdrs, _ = self._request("GET", "/api/status", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(status, 200)
        for key in hdrs:
            self.assertFalse(key.startswith("access-control-"))

        status, _, _ = self._request("GET", "/api/v1-gateway/assets/" + "c" * 32)
        self.assertEqual(status, 401)
