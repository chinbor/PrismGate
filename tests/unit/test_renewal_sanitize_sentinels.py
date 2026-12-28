# -*- coding: utf-8 -*-
"""三系续期失败处理与脱敏的合成哨兵回归。

只用临时目录、假账号、假上游和合成密钥。不读取真实账号/日志/配置，不访问外网。
不重复覆盖既有 Google 稳定性、Muse 保活持久化、窗口前置或 CI 首启测试。
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock, patch

from core import account_sync, diagnostics, log_manager
from core.grok_auto_heal import _heal, _read_state, _write_state, read_heal_records
from core.muse_accounts import sanitize_text

SENTINEL_COOKIE = "SENTINEL_JSON_COOKIE_ccc333"
SENTINEL_HATCH = "SENTINEL_HATCH_SESS_ddd444"
SENTINEL_SSO = "SENTINEL_SSO_TOKEN_eee555"
SENTINEL_SID = "SENTINEL_GOOGLE_SID_fff666"
SENTINEL_JWT_PAYLOAD = "SENTINELPAYLOAD"
SENTINEL_YA29 = "SENTINEL_GOOGLE_OAUTH_jjj000aaa"
HTTP_ERROR_BODY = json.dumps({
    "error": "import rejected",
    "cookie": SENTINEL_COOKIE,
    "detail": f"hatch_sess={SENTINEL_HATCH} SID={SENTINEL_SID}",
}).encode("utf-8")


def _http_error(*_a, **_k):
    raise urllib.error.HTTPError(
        "http://127.0.0.1:9/api",
        502,
        "bad",
        hdrs=None,
        fp=io.BytesIO(HTTP_ERROR_BODY),
    )


class DiagnosticsAndLogSanitizeTests(unittest.TestCase):
    def test_diagnostic_export_redacts_cookie_sso_sid_jwt_and_oauth(self) -> None:
        samples = [
            f'"cookie": "{SENTINEL_COOKIE}"',
            f"hatch_sess={SENTINEL_HATCH}",
            f"sso={SENTINEL_SSO}",
            f"SID={SENTINEL_SID}",
            f"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.{SENTINEL_JWT_PAYLOAD}.sig",
            f"ya29.{SENTINEL_YA29}",
        ]
        bundle = diagnostics.build_diagnostic_bundle(
            services=[{"id": "flow2api", "port": 1}],
            runtime_cache={"flow2api": {"running": True}},
            queue_state={"paused": False, "queued": 0},
            lifecycle_snapshot={
                "models": {},
                "circuits": [{
                    "service": "flow2api",
                    "model": "m",
                    "remaining_sec": 1,
                    "streak": 1,
                    "reason": " | ".join(samples[:3]),
                }],
            },
            recent_calls=[{
                "ok": False,
                "time": "t",
                "endpoint": "/v1",
                "service": "flow2api",
                "model": "m",
                "status": 502,
                "error": " | ".join(samples[3:]),
            }],
        )
        blob = json.dumps(bundle, ensure_ascii=False)
        for secret in (
            SENTINEL_COOKIE,
            SENTINEL_HATCH,
            SENTINEL_SSO,
            SENTINEL_SID,
            SENTINEL_JWT_PAYLOAD,
            SENTINEL_YA29,
        ):
            self.assertNotIn(secret, blob)

    def test_user_visible_logs_redact_synthetic_secrets(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_sentinel_logs_")
        self.addCleanup(tmp.cleanup)
        log_path = Path(tmp.name) / "gateways" / "Flow2API" / "service.stdout.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text(
            f'cookie="{SENTINEL_COOKIE}" hatch_sess={SENTINEL_HATCH} SID={SENTINEL_SID}\n',
            encoding="utf-8",
        )
        viewed = log_manager.read_service_logs(
            "flow2api",
            [{"id": "flow2api", "log_files": ["gateways/Flow2API/service.stdout.log"]}],
            tmp.name,
        )
        self.assertNotIn(SENTINEL_COOKIE, viewed["text"])
        self.assertNotIn(SENTINEL_HATCH, viewed["text"])
        self.assertNotIn(SENTINEL_SID, viewed["text"])

        log_manager._MANAGER_EVENTS.clear()
        log_manager.append_event(f"heal sso={SENTINEL_SSO} ya29.{SENTINEL_YA29}", "WARN")
        events = log_manager.read_manager_logs()["text"]
        self.assertNotIn(SENTINEL_SSO, events)
        self.assertNotIn(SENTINEL_YA29, events)


class GoogleRenewalErrorSanitizeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_sentinel_google_")
        self.addCleanup(self.tmp.cleanup)
        mgr_dir = os.path.join(self.tmp.name, "manager")
        os.makedirs(mgr_dir, exist_ok=True)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=mgr_dir,
            workspace_dir=self.tmp.name,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )
        self.mgr.upsert_account({"email": "a@example.test", "sync_flow2api": True})
        self.cookies = [{"name": "SID", "value": "synth-sid", "domain": ".google.com", "path": "/"}]

    def test_gateway_http_error_body_is_not_echoed_into_last_message(self) -> None:
        with patch.object(self.mgr, "_get_flow2api_plugin_token", return_value="plugin-token"), patch(
            "urllib.request.build_opener"
        ) as opener_factory:
            opener = MagicMock()
            opener.open.side_effect = _http_error
            opener_factory.return_value = opener
            ok, msg = self.mgr._push_to_flow2api("a@example.test", self.cookies)
        self.assertFalse(ok)
        self.assertNotIn(SENTINEL_COOKIE, msg)
        self.assertNotIn(SENTINEL_HATCH, msg)
        self.assertNotIn(SENTINEL_SID, msg)
        self.mgr._record_result("a@example.test", "warn", msg, targets=["flow2api"])
        acc = self.mgr._find("a@example.test")
        persisted = str((acc or {}).get("last_message") or "")
        self.assertNotIn(SENTINEL_COOKIE, persisted)
        self.assertNotIn(SENTINEL_SID, persisted)
        peer = self.mgr._find("b@example.test")
        self.assertIsNone(peer)

    def test_historical_last_message_is_redacted_on_list_state(self) -> None:
        hist = (
            f'Flow2API 失败(502): {{"cookie": "{SENTINEL_COOKIE}", '
            f'"detail": "SID={SENTINEL_SID} hatch_sess={SENTINEL_HATCH}"}}'
        )
        with self.mgr._lock:
            acc = self.mgr._find("a@example.test")
            acc["last_message"] = hist
            gw = acc.get("gateway_sync") if isinstance(acc.get("gateway_sync"), dict) else {}
            rec = dict(gw.get("flow2api") or {})
            rec["message"] = hist
            gw["flow2api"] = rec
            acc["gateway_sync"] = gw
            self.mgr._save()
        listed = self.mgr.list_state()
        blob = json.dumps(listed, ensure_ascii=False)
        self.assertNotIn(SENTINEL_COOKIE, blob)
        self.assertNotIn(SENTINEL_SID, blob)
        self.assertNotIn(SENTINEL_HATCH, blob)
        item = next(x for x in listed["accounts"] if x.get("email") == "a@example.test")
        self.assertIn("Flow2API 失败(502)", item.get("last_message") or "")

    def test_protocol_refresh_error_body_is_redacted_before_return(self) -> None:
        def fake_open(service_id, path, headers, opener, method="GET", data=None, timeout=10.0):
            if path == "/api/tokens":
                return json.dumps({"tokens": [{"id": 7, "email": "a@example.test"}]}).encode("utf-8")
            if str(path).endswith("/refresh-at"):
                return json.dumps({
                    "success": False,
                    "error": f'import rejected cookie="{SENTINEL_COOKIE}" SID={SENTINEL_SID} hatch_sess={SENTINEL_HATCH}',
                }).encode("utf-8")
            return b"{}"

        with patch.object(self.mgr, "_open_with_admin_proxy_retry", side_effect=fake_open), patch.object(
            self.mgr, "_is_flow2api_account_healthy", return_value=False
        ):
            ok, msg = self.mgr._try_flow2api_protocol_refresh("a@example.test")
        self.assertFalse(ok)
        self.assertNotIn(SENTINEL_COOKIE, msg)
        self.assertNotIn(SENTINEL_SID, msg)
        self.assertNotIn(SENTINEL_HATCH, msg)
        self.mgr._record_result("a@example.test", "warn", msg, targets=["flow2api"])
        persisted = str((self.mgr._find("a@example.test") or {}).get("last_message") or "")
        self.assertNotIn(SENTINEL_COOKIE, persisted)
        disk = Path(self.tmp.name, "manager", "account-profiles.json").read_text(encoding="utf-8")
        self.assertNotIn(SENTINEL_COOKIE, disk)
        self.assertNotIn(SENTINEL_SID, disk)


class GrokHealSanitizeAndIsolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_sentinel_grok_")
        self.addCleanup(self.tmp.cleanup)
        self.old = os.environ.get("PRISMGATE_GROK_PROFILES")
        os.environ["PRISMGATE_GROK_PROFILES"] = self.tmp.name

    def tearDown(self) -> None:
        if self.old is None:
            os.environ.pop("PRISMGATE_GROK_PROFILES", None)
        else:
            os.environ["PRISMGATE_GROK_PROFILES"] = self.old

    def test_restart_keeps_cooldown_isolates_peer_and_redacts_heal_message(self) -> None:
        now = time.time()
        _write_state({
            "last_attempt": {"10": now, "11": now - 4000},
            "accounts": {
                "10": {
                    "consecutive_failures": 1,
                    "cooldown_until": int(now + 1800),
                    "last_heal_status": "err",
                    "last_heal_message": f"fail sso={SENTINEL_SSO} cookie: {SENTINEL_COOKIE}",
                },
                "11": {"consecutive_failures": 0, "cooldown_until": 0, "last_heal_status": "ok"},
            },
        })
        restored = _read_state()
        self.assertGreater(float(restored["accounts"]["10"]["cooldown_until"]), now)
        self.assertEqual(restored["accounts"]["11"]["last_heal_status"], "ok")
        self.assertNotIn(SENTINEL_SSO, read_heal_records()["10"]["last_heal_message"])
        self.assertNotIn(SENTINEL_COOKIE, read_heal_records()["10"]["last_heal_message"])

        fake_client = MagicMock()
        fake_client.dispatch.side_effect = lambda action, payload: (
            {"ok": True}
            if action in ("login", "logout")
            else {
                "ok": True,
                "raw_accounts": [
                    {"id": "10", "provider": "web", "enabled": True, "needs_reauth": True, "status": "expired"},
                    {"id": "11", "provider": "web", "enabled": True, "needs_reauth": True, "status": "expired"},
                ],
            }
        )
        fake_mgr = MagicMock()
        fake_mgr.login_in_progress.return_value = False
        fake_mgr.has_profile.return_value = True
        fake_mgr.browser_open.return_value = False
        healed: list[str] = []

        def fake_heal(_client, web_id):
            healed.append(web_id)
            return False, False, f"timeout sso={SENTINEL_SSO}"

        with (
            patch("core.grok_auto_heal.GrokAccounts", return_value=fake_client),
            patch("core.grok_auto_heal.manager", return_value=fake_mgr),
            patch("core.grok_auto_heal._heal_one_detailed", side_effect=fake_heal),
        ):
            _heal({"username": "admin", "password": "p"})

        self.assertEqual(healed, ["11"])
        after = read_heal_records()
        self.assertEqual(after["10"]["last_heal_status"], "err")
        self.assertEqual(after["11"]["last_heal_status"], "err")
        self.assertNotIn(SENTINEL_SSO, after["11"]["last_heal_message"])
        self.assertNotIn(SENTINEL_SSO, after["10"]["last_heal_message"])


class MuseTransientVsReauthSentinelTests(unittest.TestCase):
    def test_sanitize_text_redacts_json_cookie_and_sso(self) -> None:
        cleaned = sanitize_text(
            f'"cookie": "{SENTINEL_COOKIE}" sso={SENTINEL_SSO} SID={SENTINEL_SID}',
            max_len=400,
        )
        self.assertNotIn(SENTINEL_COOKIE, cleaned)
        self.assertNotIn(SENTINEL_SSO, cleaned)
        self.assertNotIn(SENTINEL_SID, cleaned)

    def test_backoff_keeps_transient_cookie_wording_as_warn(self) -> None:
        os.environ.setdefault("MUSE2API_KEY", "test-only")
        import importlib
        import sys

        muse_root = str(Path(__file__).resolve().parents[2] / "gateways" / "muse2api")
        saved_app = sys.modules.get("app")
        sys.path.insert(0, muse_root)
        sys.modules.pop("app", None)
        muse_app = importlib.import_module("app")

        tmp = tempfile.TemporaryDirectory(prefix="pg_sentinel_muse_")
        self.addCleanup(tmp.cleanup)
        original = muse_app.CFG
        muse_app.CFG = type("Cfg", (), {"data_dir": tmp.name})()
        muse_app._KEEPALIVE_BACKOFF.clear()
        muse_app._KEEPALIVE_BACKOFF_LOADED_FROM = None
        now = 1_900_000_000
        try:
            muse_app.record_keepalive_backoff(
                "acc_ws",
                {
                    "ok": False,
                    "error": "/api/session HTTP 200 未返回 assigned 会话（status=pending）；工作区暂未分配，已保留 muse.ai 轮换下发的新 cookie",
                },
                now,
            )
            muse_app.record_keepalive_backoff(
                "acc_403",
                {
                    "ok": False,
                    "error": "/api/session HTTP 403：访问被拒绝，请检查服务器出口/地区/访问限制；不能据此判定 Cookie 失效",
                },
                now,
            )
            muse_app.record_keepalive_backoff(
                "acc_401",
                {"ok": False, "error": "会话认证失败 (/api/session HTTP 401)，请在官网确认登录后重新导入 cookie"},
                now,
            )
            muse_app.record_keepalive_backoff("acc_peer", {"ok": False, "error": "network timeout"}, now)
            muse_app.record_keepalive_backoff(
                "acc_401_net",
                {"ok": False, "error": "会话认证失败 (/api/session HTTP 401) network timeout，请重新导入 cookie"},
                now,
            )
            muse_app.record_keepalive_backoff("acc_missing", {"ok": False, "error": "账号无有效 cookie"}, now)
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_ws"]["last_status"], "warn")
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_403"]["last_status"], "warn")
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_401"]["last_status"], "err")
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_peer"]["last_status"], "warn")
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_401_net"]["last_status"], "err")
            self.assertEqual(muse_app._KEEPALIVE_BACKOFF["acc_missing"]["last_status"], "err")
            persist = json.loads(Path(tmp.name, "keepalive_backoff.json").read_text(encoding="utf-8"))
            self.assertEqual(
                set(persist["accounts"]),
                {"acc_ws", "acc_403", "acc_401", "acc_peer", "acc_401_net", "acc_missing"},
            )
        finally:
            muse_app.CFG = original
            muse_app._KEEPALIVE_BACKOFF.clear()
            muse_app._KEEPALIVE_BACKOFF_LOADED_FROM = None
            if muse_root in sys.path:
                sys.path.remove(muse_root)
            sys.modules.pop("app", None)
            if saved_app is not None:
                sys.modules["app"] = saved_app


if __name__ == "__main__":
    unittest.main()
