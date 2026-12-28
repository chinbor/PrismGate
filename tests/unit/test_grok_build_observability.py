# -*- coding: utf-8 -*-
"""Grok Build 刷新可观测性：白名单字段、未知保留、通道隔离。假上游与合成双账号。"""
from __future__ import annotations

import io
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlparse

from core import grok_admin_http
from core.grok_accounts import GrokAccounts, _group_accounts, _public_account

FAKE_PASSWORD = "fake-admin-pass-obs"
ACCESS = "access-token-obs"
REFRESH = "refresh-token-obs"
SECRET_SSO = "sso-should-never-leak-obs"
RAW_ERROR = "oauth refresh exploded with refresh_token=secret-rt"
PAST_EXPIRES = "2020-01-01T00:00:00Z"
FUTURE_EXPIRES = "2099-06-01T00:00:00Z"
DUE_AT = "2099-05-01T00:00:00Z"


def _dual_accounts() -> list[dict]:
    return [
        {
            "id": "10",
            "provider": "grok_web",
            "name": "pair-a-web",
            "email": "a.secret@example.test",
            "enabled": True,
            "authStatus": "active",
            "refreshable": False,
            "expiresAt": FUTURE_EXPIRES,
            "linkedAccounts": [{"id": "11", "provider": "grok_build"}],
            "sso": SECRET_SSO,
            "refreshToken": REFRESH,
            "lastRefreshErrorMessage": RAW_ERROR,
            "lastRefreshErrorResponse": {"detail": RAW_ERROR},
        },
        {
            "id": "11",
            "provider": "grok_build",
            "name": "pair-a-build",
            "email": "a.secret@example.test",
            "enabled": True,
            "authStatus": "reauthRequired",
            "refreshable": True,
            "refreshDueAt": DUE_AT,
            "expiresAt": PAST_EXPIRES,
            "linkedAccounts": [{"id": "10", "provider": "grok_web"}],
            "refreshToken": REFRESH,
            "lastRefreshErrorCode": "refresh_token_revoked",
            "lastRefreshErrorMessage": RAW_ERROR,
            "lastError": RAW_ERROR,
        },
        {
            "id": "20",
            "provider": "grok_web",
            "name": "pair-b-web",
            "enabled": True,
            "authStatus": "active",
            "linkedAccounts": [{"id": "21", "provider": "grok_build"}],
        },
        {
            "id": "21",
            "provider": "grok_build",
            "name": "pair-b-build",
            "enabled": True,
            "authStatus": "active",
            "refreshable": True,
            "refreshDueAt": "not-a-timestamp",
            "expiresAt": FUTURE_EXPIRES,
            "linkedAccounts": [{"id": "20", "provider": "grok_web"}],
        },
    ]


class _FakeAdminHandler(BaseHTTPRequestHandler):
    accounts = _dual_accounts()

    def log_message(self, format, *args):
        return

    def _json(self, status, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b"{}"
        if parsed.path == "/api/admin/v1/auth/login":
            payload = json.loads(body.decode("utf-8") or "{}")
            if payload.get("password") != FAKE_PASSWORD:
                self._json(401, {"error": {"message": "管理员账号或密码错误"}})
                return
            self._json(200, {"data": {"tokens": {"accessToken": ACCESS, "refreshToken": REFRESH}}})
            return
        if parsed.path == "/api/admin/v1/auth/logout":
            self._json(200, {"data": {"loggedOut": True}})
            return
        self._json(404, {"error": {"message": "missing"}})

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/admin/v1/accounts":
            self._json(404, {"error": {"message": "missing"}})
            return
        auth = self.headers.get("Authorization") or ""
        if auth != f"Bearer {ACCESS}":
            self._json(401, {"error": {"message": "管理员登录已失效"}})
            return
        query = parse_qs(parsed.query)
        page = int((query.get("page") or ["1"])[0])
        size = int((query.get("pageSize") or ["20"])[0])
        items = list(type(self).accounts)
        start = (page - 1) * size
        chunk = items[start:start + size]
        self._json(200, {"data": {"items": chunk, "page": page, "pageSize": size, "total": len(items)}})


class GrokBuildObservabilityTests(unittest.TestCase):
    def test_public_account_whitelists_canonical_refresh_fields(self) -> None:
        public = _public_account(_dual_accounts()[1])
        assert public is not None
        self.assertIs(public["refreshable"], True)
        self.assertEqual(public["refresh_due_at"], DUE_AT)
        self.assertEqual(public["expires_at"], PAST_EXPIRES)
        self.assertIs(public["needs_reauth"], True)
        self.assertEqual(public["status"], "expired")
        dumped = json.dumps(public, ensure_ascii=False)
        self.assertNotIn(REFRESH, dumped)
        self.assertNotIn(RAW_ERROR, dumped)
        self.assertNotIn("lastRefreshError", dumped)
        self.assertNotIn("refreshToken", dumped)

    def test_unknown_and_invalid_refresh_fields_stay_unknown(self) -> None:
        missing = _public_account({
            "id": "31",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "active",
        })
        invalid = _public_account({
            "id": "32",
            "provider": "grok_build",
            "enabled": True,
            "refreshable": "true",
            "refreshDueAt": 12345,
            "expiresAt": "yesterday",
            "authStatus": "mystery",
        })
        assert missing is not None and invalid is not None
        self.assertIsNone(missing["refreshable"])
        self.assertIsNone(missing["refresh_due_at"])
        self.assertIsNone(missing["expires_at"])
        self.assertIs(missing["needs_reauth"], False)
        self.assertIsNone(invalid["refreshable"])
        self.assertIsNone(invalid["refresh_due_at"])
        self.assertIsNone(invalid["expires_at"])
        self.assertIsNone(invalid["needs_reauth"])
        self.assertEqual(invalid["status"], "mystery")

    def test_expired_timestamp_does_not_imply_reauth_or_refresh_success(self) -> None:
        public = _public_account({
            "id": "41",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "active",
            "refreshable": True,
            "expiresAt": PAST_EXPIRES,
            "refreshDueAt": PAST_EXPIRES,
        })
        assert public is not None
        self.assertEqual(public["expires_at"], PAST_EXPIRES)
        self.assertIs(public["refreshable"], True)
        self.assertIs(public["needs_reauth"], False)
        self.assertEqual(public["status"], "ok")

        reauth = _public_account({
            "id": "42",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "reauthRequired",
            "refreshable": True,
            "expiresAt": FUTURE_EXPIRES,
        })
        assert reauth is not None
        self.assertIs(reauth["refreshable"], True)
        self.assertIs(reauth["needs_reauth"], True)
        self.assertEqual(reauth["status"], "expired")

    def test_group_keeps_web_ok_from_masking_build_refresh_state(self) -> None:
        publics = [_public_account(item) for item in _dual_accounts()]
        grouped = _group_accounts([row for row in publics if row])
        by_id = {row["id"]: row for row in grouped}
        pair_a = by_id["10"]
        pair_b = by_id["20"]

        self.assertEqual(pair_a["web_status"], "ok")
        self.assertIs(pair_a["web_needs_reauth"], False)
        self.assertEqual(pair_a["build_status"], "expired")
        self.assertIs(pair_a["build_needs_reauth"], True)
        self.assertIs(pair_a["web_refreshable"], False)
        self.assertIs(pair_a["build_refreshable"], True)
        self.assertEqual(pair_a["build_refresh_due_at"], DUE_AT)
        self.assertEqual(pair_a["build_expires_at"], PAST_EXPIRES)
        self.assertEqual(pair_a["web_expires_at"], FUTURE_EXPIRES)
        self.assertFalse(pair_a["needs_reauth"])
        self.assertEqual(pair_a["status"], "warn")
        self.assertFalse(pair_a["build_ready"])
        self.assertTrue(pair_a["web_ready"])

        self.assertEqual(pair_b["web_status"], "ok")
        self.assertEqual(pair_b["build_status"], "ok")
        self.assertIsNone(pair_b["web_refreshable"])
        self.assertIs(pair_b["build_refreshable"], True)
        self.assertIsNone(pair_b["build_refresh_due_at"])
        self.assertEqual(pair_b["build_expires_at"], FUTURE_EXPIRES)
        self.assertIs(pair_b["build_needs_reauth"], False)
        self.assertNotEqual(pair_a["build_refreshable"], pair_b["web_refreshable"])

    def test_list_and_admin_http_forward_whitelist_only(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_grok_obs_")
        self.addCleanup(tmp.cleanup)
        old = os.environ.get("PRISMGATE_GROK_PROFILES")
        os.environ["PRISMGATE_GROK_PROFILES"] = tmp.name
        self.addCleanup(lambda: os.environ.__setitem__("PRISMGATE_GROK_PROFILES", old) if old is not None else os.environ.pop("PRISMGATE_GROK_PROFILES", None))

        server = ThreadingHTTPServer(("127.0.0.1", 0), _FakeAdminHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)
        port = int(server.server_address[1])

        with patch("core.grok_adapter.grok_db_path", return_value=os.path.join(tmp.name, "missing.db")):
            client = GrokAccounts(port=port)
            self.assertTrue(client.dispatch("login", {"password": FAKE_PASSWORD}).get("ok"))
            listed = client.dispatch("list", {})
        self.assertTrue(listed.get("ok"), listed)
        dumped = json.dumps(listed, ensure_ascii=False)
        self.assertNotIn(SECRET_SSO, dumped)
        self.assertNotIn(REFRESH, dumped)
        self.assertNotIn(RAW_ERROR, dumped)
        self.assertNotIn("lastRefreshErrorMessage", dumped)

        grouped = {row["id"]: row for row in listed["accounts"]}
        self.assertIs(grouped["10"]["build_refreshable"], True)
        self.assertEqual(grouped["10"]["build_expires_at"], PAST_EXPIRES)
        self.assertIs(grouped["10"]["build_needs_reauth"], True)
        self.assertEqual(grouped["10"]["web_status"], "ok")
        self.assertIsNone(grouped["20"]["build_refresh_due_at"])

        fake_client = MagicMock()
        fake_client.dispatch.return_value = listed
        sessions = grok_admin_http.GrokAdminSessions(factory=lambda: fake_client)
        sid = sessions._remember("", fake_client)
        captured: dict = {}

        class _FakeHeaders(dict):
            def get_content_type(self):
                return "application/json"

        class _FakeHandler:
            def __init__(self):
                body = b"{}"
                self.headers = _FakeHeaders({
                    "Host": "127.0.0.1:18999",
                    "Origin": "http://127.0.0.1:18999",
                    "Sec-Fetch-Site": "same-origin",
                    "Content-Length": str(len(body)),
                    "Cookie": f"{grok_admin_http.GrokAdminSessions.COOKIE}={sid}",
                })
                self.rfile = io.BytesIO(body)
                self.wfile = io.BytesIO()
                self.server = MagicMock(server_port=18999)

            def send_response(self, status):
                captured["status"] = status

            def send_header(self, key, value):
                pass

            def end_headers(self):
                pass

        handler = _FakeHandler()
        sessions.handle(handler, "list")
        self.assertEqual(captured["status"], 200)
        body = json.loads(handler.wfile.getvalue().decode("utf-8"))
        row = next(item for item in body["accounts"] if item["id"] == "10")
        self.assertIs(row["build_refreshable"], True)
        self.assertEqual(row["build_refresh_due_at"], DUE_AT)
        self.assertEqual(row["build_expires_at"], PAST_EXPIRES)
        self.assertIs(row["build_needs_reauth"], True)
        self.assertEqual(row["web_status"], "ok")
        self.assertNotIn("refreshToken", row)
        self.assertNotIn("lastRefreshErrorMessage", row)
        self.assertNotIn("raw_accounts", body)
        http_dump = json.dumps(body, ensure_ascii=False)
        self.assertNotIn(SECRET_SSO, http_dump)
        self.assertNotIn(REFRESH, http_dump)
        self.assertNotIn(RAW_ERROR, http_dump)


if __name__ == "__main__":
    unittest.main()
