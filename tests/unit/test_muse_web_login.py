# -*- coding: utf-8 -*-
"""Muse 免插件网页登录单元测试：Cookie 提取、安全隔离、新增导入、同账号续登、脱敏白名单。"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from core import muse_accounts, muse_web_login
from core.muse_admin_http import MuseAdminSessions


class _FakeWebLoginManager:
    def __init__(self) -> None:
        self.started: list[tuple[str, str]] = []
        self.bound: list[tuple[str, str]] = []
        self.cancelled: list[str] = []
        self.forgotten: list[str] = []
        self.poll_result: dict = {"ok": True, "status": "pending", "account_id": ""}

    def start(self, account_id: str = "", label: str = "", headless: bool = False) -> dict:
        self.started.append((account_id, label))
        return {
            "ok": True,
            "session_id": "sess-muse-001",
            "status": "pending",
            "account_id": account_id,
            "reused": False,
        }

    def poll(self, session_id: str) -> dict:
        return dict(self.poll_result)

    def bind(self, session_id: str, account_id: str) -> dict:
        self.bound.append((session_id, account_id))
        return {"ok": True, "account_id": account_id}

    def cancel(self, session_id: str) -> dict:
        self.cancelled.append(session_id)
        return {"ok": True, "status": "cancelled"}

    def forget_profile(self, account_id: str) -> None:
        self.forgotten.append(account_id)


class MuseWebLoginUnitTests(unittest.TestCase):
    def test_extract_muse_cookies_filters_domain_and_ephemeral(self) -> None:
        raw = [
            {"name": "hatch_sess", "value": "fake-sess-token", "domain": ".muse.ai", "expires": 1900000000},
            {"name": "__Host-hatch_one_tap", "value": "fake-one-tap", "domain": "muse.ai", "expires": 1910000000},
            {"name": "hatch_vml", "value": "fake-vml", "domain": "muse.ai", "expires": -1},
            {"name": "hatch_csrf", "value": "ephemeral", "domain": "muse.ai", "expires": 1900000000},
            {"name": "other_site", "value": "nope", "domain": "example.com", "expires": 1900000000},
        ]
        jar, exp = muse_web_login.extract_muse_cookies(raw)
        self.assertEqual(set(jar.keys()), {"hatch_sess", "__Host-hatch_one_tap", "hatch_vml"})
        self.assertEqual(exp, {"hatch_sess": 1900000000, "__Host-hatch_one_tap": 1910000000})
        self.assertTrue(muse_web_login.has_essential_muse_cookies(jar))
        self.assertFalse(muse_web_login.has_essential_muse_cookies({"hatch_vml": "only-vml"}))

    def test_personal_browser_profile_rejected(self) -> None:
        local = os.environ.get("LOCALAPPDATA", "")
        if local:
            chrome_personal = os.path.join(local, "Google", "Chrome", "User Data", "Default")
            self.assertTrue(muse_web_login.is_personal_browser_profile(chrome_personal))
        with tempfile.TemporaryDirectory(prefix="pg_muse_profile_test_") as tmp:
            self.assertFalse(muse_web_login.is_personal_browser_profile(os.path.join(tmp, "acc-a1")))

    def test_web_login_start_poll_import_and_relogin_never_leak_cookies(self) -> None:
        fake_mgr = _FakeWebLoginManager()
        requests_seen: list[tuple[str, str, dict | None]] = []

        class _StubMuseAccounts(muse_accounts.MuseAccounts):
            def _request(self, method: str, path: str, *, body: bytes | None = None, timeout: float | None = None):
                parsed_body = json.loads(body.decode("utf-8")) if body else None
                requests_seen.append((method, path, parsed_body))
                if method == "POST" and path == "/admin/accounts":
                    return 200, {"added": [{"id": "acc_new_1", "label": "Muse 网页账号"}]}
                if method == "POST" and path == "/admin/accounts/acc_old_1/cookies":
                    return 200, {"ok": True, "id": "acc_old_1"}
                if method == "POST" and path.endswith("/test"):
                    return 200, {"ok": True}
                if method == "GET" and path == "/admin/accounts":
                    return 200, {
                        "accounts": [
                            {
                                "id": "acc_new_1",
                                "label": "Muse 网页账号",
                                "enabled": True,
                                "ok": True,
                                "essential_ok": True,
                                "cookie_count": 3,
                                "expires_at": 1900000000,
                            },
                            {
                                "id": "acc_old_1",
                                "label": "旧主号",
                                "enabled": True,
                                "ok": True,
                                "essential_ok": True,
                                "cookie_count": 3,
                                "expires_at": 1900000000,
                            },
                        ]
                    }
                if method == "DELETE" and path == "/admin/accounts/acc_old_1":
                    return 200, {"deleted": True, "id": "acc_old_1"}
                return 404, {"error": "not found"}

        client = _StubMuseAccounts(web_login_manager=fake_mgr)

        # 1. Start new account login
        s1 = client.dispatch("web-login-start", {})
        self.assertTrue(s1["ok"])
        self.assertEqual(s1["session_id"], "sess-muse-001")
        self.assertEqual(s1["status"], "pending")

        # 2. Poll pending
        p1 = client.dispatch("web-login-poll", {"session_id": "sess-muse-001"})
        self.assertTrue(p1["ok"])
        self.assertEqual(p1["status"], "pending")

        # 3. Poll captured -> creates account, binds profile, tests, returns sanitized list
        fake_mgr.poll_result = {
            "ok": True,
            "status": "captured",
            "cookies": {"hatch_sess": "SECRET_SESS_VALUE", "__Host-hatch_one_tap": "SECRET_ONETAP"},
            "expires": {"hatch_sess": 1900000000},
            "account_id": "",
            "label": "",
        }
        p2 = client.dispatch("web-login-poll", {"session_id": "sess-muse-001"})
        self.assertTrue(p2["ok"])
        self.assertEqual(p2["status"], "succeeded")
        self.assertEqual(p2["account_id"], "acc_new_1")
        self.assertTrue(p2["verified"])
        self.assertEqual(fake_mgr.bound[-1], ("sess-muse-001", "acc_new_1"))
        dumped = json.dumps(p2, ensure_ascii=False)
        self.assertNotIn("SECRET_SESS_VALUE", dumped)
        self.assertNotIn("SECRET_ONETAP", dumped)

        # 4. Relogin existing account updates in place with expected_id
        s2 = client.dispatch("web-login-start", {"id": "acc_old_1"})
        self.assertTrue(s2["ok"])
        self.assertEqual(s2["account_id"], "acc_old_1")
        fake_mgr.poll_result = {
            "ok": True,
            "status": "captured",
            "cookies": {"hatch_sess": "SECRET_NEW_SESS"},
            "expires": {"hatch_sess": 1910000000},
            "account_id": "acc_old_1",
            "label": "",
        }
        p3 = client.dispatch("web-login-poll", {"session_id": "sess-muse-001"})
        self.assertTrue(p3["ok"])
        self.assertEqual(p3["status"], "succeeded")
        self.assertEqual(p3["account_id"], "acc_old_1")
        self.assertTrue(
            any(m == "POST" and p == "/admin/accounts/acc_old_1/cookies" and (b or {}).get("expected_id") == "acc_old_1" for m, p, b in requests_seen)
        )
        self.assertNotIn("SECRET_NEW_SESS", json.dumps(p3, ensure_ascii=False))

        # 5. Cancel & delete cleanup
        c1 = client.dispatch("web-login-cancel", {"session_id": "sess-muse-001"})
        self.assertTrue(c1["ok"])
        self.assertEqual(c1["status"], "cancelled")
        self.assertIn("sess-muse-001", fake_mgr.cancelled)

        d1 = client.dispatch("delete", {"id": "acc_old_1"})
        self.assertTrue(d1["ok"])
        self.assertIn("acc_old_1", fake_mgr.forgotten)

    def test_web_login_rejects_credential_fields_in_incoming_payload(self) -> None:
        fake_mgr = _FakeWebLoginManager()
        client = muse_accounts.MuseAccounts(web_login_manager=fake_mgr)
        res = client.dispatch("web-login-start", {"cookies": {"hatch_sess": "nope"}})
        self.assertFalse(res["ok"])
        self.assertEqual(res["status_code"], 400)
        self.assertEqual(fake_mgr.started, [])

    def test_http_actions_include_web_login_routes(self) -> None:
        for act in ("web-login-start", "web-login-poll", "web-login-cancel"):
            self.assertIn(act, MuseAdminSessions.ACTIONS)


if __name__ == "__main__":
    unittest.main()
