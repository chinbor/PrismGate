# -*- coding: utf-8 -*-
"""管理路由权限单元测试：Host / Origin / Fetch Metadata / 可信控制会话。"""
from __future__ import annotations

import unittest

from core import admin_http_security as sec


class FakeHeaders(dict):
    def get(self, key, default=None):
        for name, value in self.items():
            if str(name).lower() == str(key).lower():
                return value
        return default


class AdminHttpSecurityUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sec.ControlSessionStore(idle_seconds=30, max_sessions=4)
        self.port = 18999
        self.host = f"127.0.0.1:{self.port}"
        self.origin = f"http://{self.host}"

    def _headers(self, **extra):
        data = {"Host": self.host}
        data.update(extra)
        return FakeHeaders(data)

    def test_host_origin_and_fetch_metadata_helpers(self) -> None:
        self.assertTrue(sec.host_is_trusted(self.host, self.port))
        self.assertTrue(sec.host_is_trusted(f"localhost:{self.port}", self.port))
        self.assertFalse(sec.host_is_trusted("evil.example:18999", self.port))
        self.assertFalse(sec.host_is_trusted("127.0.0.1", self.port))
        self.assertTrue(sec.origin_is_console(self.origin, self.host, self.port))
        self.assertFalse(sec.origin_is_console("https://evil.example", self.host, self.port))
        self.assertFalse(sec.origin_is_console("null", self.host, self.port))
        self.assertTrue(sec.is_management_api_path("/api/status"))
        self.assertFalse(sec.is_management_api_path("/v1/models"))
        self.assertTrue(sec.is_protected_media_read_path("/api/v1-gateway/assets/" + "a" * 32))
        self.assertFalse(sec.is_management_api_path("/api/v1-gateway/assets/" + "a" * 32))
        self.assertTrue(sec.is_mcp_legal_call("GET", "/api/v1-gateway/capabilities"))
        self.assertTrue(sec.is_mcp_legal_call("POST", "/api/v1-gateway/tasks/cancel"))
        self.assertFalse(sec.is_mcp_legal_call("POST", "/api/settings"))

    def test_local_tool_and_mcp_calls_remain_allowed_without_browser_headers(self) -> None:
        for method, path in (
            ("GET", "/api/status"),
            ("GET", "/api/v1-gateway/capabilities"),
            ("POST", "/api/v1-gateway/tasks/cancel"),
            ("POST", "/api/window/show"),
            ("POST", "/api/v1-gateway/queue"),
        ):
            decision = sec.authorize_management_request(
                method, path, self._headers(), self.port, store=self.store
            )
            self.assertTrue(decision["allowed"], msg=f"{method} {path}")
            self.assertTrue(decision["reveal_secrets"], msg=f"{method} {path}")

    def test_rejects_untrusted_host_forwarding_cross_site_and_foreign_origin_mutation(self) -> None:
        cases = (
            self._headers(Host="evil.example:18999"),
            self._headers(**{"X-Forwarded-Host": "evil.example"}),
            self._headers(**{"Sec-Fetch-Site": "cross-site"}),
            self._headers(**{"Sec-Fetch-Site": "same-site"}),
        )
        for headers in cases:
            decision = sec.authorize_management_request(
                "GET", "/api/status", headers, self.port, store=self.store
            )
            self.assertFalse(decision["allowed"])
            self.assertEqual(decision["status"], 403)

        denied = sec.authorize_management_request(
            "POST",
            "/api/settings",
            self._headers(Origin="https://evil.example"),
            self.port,
            store=self.store,
        )
        self.assertFalse(denied["allowed"])
        self.assertEqual(denied["status"], 403)

        null_origin = sec.authorize_management_request(
            "POST",
            "/api/action",
            self._headers(Origin="null"),
            self.port,
            store=self.store,
        )
        self.assertFalse(null_origin["allowed"])

    def test_console_browser_requires_session_and_hides_secrets_without_trust(self) -> None:
        browser = self._headers(Origin=self.origin, **{"Sec-Fetch-Site": "same-origin"})
        missing = sec.authorize_management_request(
            "GET", "/api/status", browser, self.port, store=self.store
        )
        self.assertFalse(missing["allowed"])
        self.assertEqual(missing["status"], 401)

        token = self.store.issue()
        browser_ok = self._headers(
            Origin=self.origin,
            Cookie=f"{sec.COOKIE_NAME}={token}",
            **{"Sec-Fetch-Site": "same-origin"},
        )
        allowed = sec.authorize_management_request(
            "POST", "/api/settings", browser_ok, self.port, store=self.store
        )
        self.assertTrue(allowed["allowed"])
        self.assertTrue(allowed["reveal_secrets"])

        cors_probe = sec.authorize_management_request(
            "GET",
            "/api/v1-gateway",
            self._headers(Origin="http://localhost:5173"),
            self.port,
            store=self.store,
        )
        self.assertTrue(cors_probe["allowed"])
        self.assertFalse(cors_probe["reveal_secrets"])
        redacted = sec.redact_gateway_info({"api_key": "gm_secret", "base_url": "http://127.0.0.1:18999"}, reveal_secrets=False)
        self.assertEqual(redacted["api_key"], "")
        self.assertEqual(redacted["base_url"], "http://127.0.0.1:18999")

    def test_console_document_issues_session_only_for_trusted_first_open(self) -> None:
        first_open = sec.authorize_console_document(
            self._headers(**{"Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate"}),
            self.port,
        )
        self.assertTrue(first_open["allowed"])
        self.assertTrue(first_open["issue_session"])

        rebound = sec.authorize_console_document(self._headers(Host="evil.example:18999"), self.port)
        self.assertFalse(rebound["allowed"])

        cross = sec.authorize_console_document(
            self._headers(**{"Sec-Fetch-Site": "cross-site"}),
            self.port,
        )
        self.assertFalse(cross["allowed"])

    def test_session_store_expiry_and_cookie_parse(self) -> None:
        token = self.store.issue()
        self.assertTrue(self.store.touch(token))
        self.assertEqual(sec.parse_cookie_header(f"{sec.COOKIE_NAME}={token}; Path=/"), token)
        self.assertEqual(sec.parse_cookie_header("other=1"), "")
        cookie = sec.format_session_cookie(token)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        self.store.clear()
        self.assertFalse(self.store.touch(token))

    def test_media_and_v1_paths_are_out_of_management_scope(self) -> None:
        media = "/api/v1-gateway/assets/" + "b" * 32
        decision = sec.authorize_management_request(
            "GET",
            media,
            self._headers(Host="evil.example:18999", Origin="https://evil.example"),
            self.port,
            store=self.store,
        )
        self.assertTrue(decision["allowed"])
        v1 = sec.authorize_management_request(
            "GET", "/v1/models", self._headers(Host="evil.example"), self.port, store=self.store
        )
        self.assertTrue(v1["allowed"])
