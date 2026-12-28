# -*- coding: utf-8 -*-
"""Google 多账号续期调度离线单测：证据定向、禁用保护、排队复核、互斥与导入超时。"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from core import account_probe, account_sync


def _iso_offset(seconds: float) -> str:
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


class AccountHealScheduleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_heal_sched_")
        self.ws = self.tmp.name
        self.mgr_dir = os.path.join(self.ws, "manager")
        os.makedirs(self.mgr_dir, exist_ok=True)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=self.mgr_dir,
            workspace_dir=self.ws,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )
        for em in ("a@example.test", "b@example.test"):
            self.mgr.upsert_account({
                "email": em,
                "sync_aistudio2api": True,
                "sync_gemini2api": True,
                "sync_flow2api": True,
                "sync_flowmusic2api": True,
                "sync_vids2api": True,
                "auto_heal": True,
            })
            acc = self.mgr._find(em)
            assert acc is not None
            pdir = os.path.join(self.mgr.profiles_root, acc["profile_dir"])
            os.makedirs(pdir, exist_ok=True)
            with open(os.path.join(pdir, "Local State"), "w", encoding="utf-8") as f:
                f.write("{}")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_flow_db(self, rows: list[tuple]) -> None:
        db = os.path.join(self.ws, "gateways", "Flow2API", "data", "flow.db")
        os.makedirs(os.path.dirname(db), exist_ok=True)
        conn = sqlite3.connect(db)
        try:
            conn.execute(
                "CREATE TABLE tokens (email TEXT, is_active INTEGER, credits INTEGER, at TEXT, "
                "at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
            )
            conn.executemany("INSERT INTO tokens VALUES (?, ?, 10, 'tok', ?, ?, '')", rows)
            conn.commit()
        finally:
            conn.close()

    def _write_vids_db(self, rows: list[tuple]) -> None:
        db = os.path.join(self.ws, "gateways", "Vids2API", "data", "vids2api.db")
        os.makedirs(os.path.dirname(db), exist_ok=True)
        conn = sqlite3.connect(db)
        try:
            conn.execute(
                "CREATE TABLE accounts (email TEXT, is_active INTEGER, status TEXT, "
                "quota_image_available INTEGER, quota_video_available INTEGER, "
                "quota_speech_available INTEGER, last_error TEXT)"
            )
            conn.executemany("INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
            conn.commit()
        finally:
            conn.close()

    def test_warn_without_bad_emails_does_not_heal_all_accounts(self) -> None:
        called: list[str] = []
        with patch.object(self.mgr, "sync_account", side_effect=lambda em, **kw: called.append(em) or (True, "ok")):
            self.mgr.trigger_auto_heal_if_needed(flow2api_bad=True, flowmusic_bad=True)
            time.sleep(0.15)
        self.assertEqual(called, [])

    def test_heal_only_evidenced_account_and_product(self) -> None:
        self._write_flow_db([
            ("a@example.test", 1, _iso_offset(-30), "success"),
            ("b@example.test", 1, _iso_offset(3600), "success"),
        ])
        done = threading.Event()
        calls: list[tuple[str, set[str] | None]] = []

        def fake_sync(em: str, is_auto_heal: bool = False, only_targets=None, **_kw):
            calls.append((em, set(only_targets) if only_targets else None))
            done.set()
            return True, "ok"

        with patch.object(self.mgr, "sync_account", side_effect=fake_sync):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"flow2api": ["a@example.test", "b@example.test"]},
            )
            self.assertTrue(done.wait(timeout=3.0))
        self.assertEqual(calls, [("a@example.test", {"flow2api"})])

    def test_manual_disable_blocks_auto_heal(self) -> None:
        self._write_flow_db([
            ("a@example.test", 0, _iso_offset(-30), "success"),
        ])
        called: list[str] = []
        with patch.object(self.mgr, "sync_account", side_effect=lambda em, **kw: called.append(em) or (True, "ok")):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"flow2api": ["a@example.test"]},
            )
            time.sleep(0.15)
        self.assertEqual(called, [])
        self.assertTrue(self.mgr._gateway_account_disabled("flow2api", "a@example.test"))

    def test_queue_recheck_skips_vids_after_native_recovery(self) -> None:
        self._write_vids_db([
            ("a@example.test", 1, "session_error", 10, 10, 10, "HTTP 401"),
        ])
        started = threading.Event()
        release = threading.Event()
        calls: list[str] = []
        orig_recheck = self.mgr._target_still_needs_auto_heal
        first = {"done": False}

        def gated_recheck(email: str, service_id: str) -> bool:
            if not first["done"]:
                first["done"] = True
                started.set()
                release.wait(timeout=2.0)
            return orig_recheck(email, service_id)

        def fake_sync(em: str, is_auto_heal: bool = False, only_targets=None, **_kw):
            calls.append(em)
            return True, "ok"

        with (
            patch.object(self.mgr, "_target_still_needs_auto_heal", side_effect=gated_recheck),
            patch.object(self.mgr, "sync_account", side_effect=fake_sync),
        ):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"vids2api": ["a@example.test"]},
            )
            self.assertTrue(started.wait(timeout=2.0))
            db = os.path.join(self.ws, "gateways", "Vids2API", "data", "vids2api.db")
            conn = sqlite3.connect(db)
            try:
                conn.execute("UPDATE accounts SET status = 'ready', last_error = ''")
                conn.commit()
            finally:
                conn.close()
            release.set()
            time.sleep(0.4)
        self.assertEqual(calls, [])

    def test_manual_and_scheduled_are_mutex(self) -> None:
        self.mgr._healing = True
        with patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"):
            ok, msg = self.mgr.sync_account("a@example.test", is_auto_heal=False)
        self.assertFalse(ok)
        self.assertIn("自动续登", msg)

        self.mgr._healing = False
        self.mgr._manual_ops = 1
        called: list[str] = []
        with patch.object(self.mgr, "sync_account", side_effect=lambda em, **kw: called.append(em) or (True, "ok")):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"flow2api": ["a@example.test"]},
            )
            time.sleep(0.15)
        self.assertEqual(called, [])
        self.mgr._manual_ops = 0

    def test_go_import_poll_timeout_is_not_success(self) -> None:
        with patch.object(account_sync.time, "sleep"), patch.object(account_sync.time, "monotonic", side_effect=[0.0, 0.1, 30.0]):
            ok, msg = self.mgr._poll_go_import_task(2048, "task-1", {}, timeout=1.0)
        self.assertFalse(ok)
        self.assertIn("超时", msg)
        self.assertIn("未确认", msg)

    def test_cookie_import_requires_matched_identity(self) -> None:
        cookies = [{"name": "SID", "value": "x", "domain": ".google.com", "path": "/"}]
        headers = {"Content-Type": "application/json"}

        def fake_http(url, hdrs, method="GET", payload=None, timeout=15.0):
            if url.endswith("/discover"):
                return {"accounts": [{"email": "other@example.test", "auth_user": 0}]}
            raise AssertionError(url)

        with patch.object(self.mgr, "_http_json", side_effect=fake_http):
            auth_user, err = self.mgr._discover_matching_auth_user(
                "http://127.0.0.1:2048/api/accounts/import/cookies/discover",
                headers,
                "a@example.test",
                json.dumps(cookies),
                "",
            )
        self.assertIsNone(auth_user)
        self.assertIn("未找到", err)

        def fake_http_match(url, hdrs, method="GET", payload=None, timeout=15.0):
            return {"accounts": [
                {"email": "other@example.test", "auth_user": 0},
                {"email": "a@example.test", "auth_user": 2},
            ]}

        with patch.object(self.mgr, "_http_json", side_effect=fake_http_match):
            auth_user, err = self.mgr._discover_matching_auth_user(
                "http://127.0.0.1:2048/api/accounts/import/cookies/discover",
                headers,
                "a@example.test",
                json.dumps(cookies),
                "",
            )
        self.assertEqual(auth_user, 2)
        self.assertEqual(err, "")

    def test_vids_replace_does_not_reenable_disabled_account(self) -> None:
        self.mgr.admin_token_getter = lambda _sid: "tok"
        seen: list[str] = []

        def fake_retry(sid, path, hdrs, opener, method="GET", data=None, timeout=15.0):
            seen.append(path)
            if path == "/api/accounts":
                return json.dumps({"data": [{"id": 7, "email": "a@example.test", "is_active": False}]}).encode("utf-8")
            return b'{"ok": true}'

        with patch.object(self.mgr, "_open_with_admin_proxy_retry", side_effect=fake_retry):
            ok, msg = self.mgr._push_to_vids2api(
                "a@example.test",
                [{"name": "SID", "value": "abc", "domain": ".google.com", "path": "/", "secure": True}],
                reactivate=False,
            )
        self.assertFalse(ok)
        self.assertIn("停用", msg)
        self.assertNotIn("/enable", "".join(seen))

    def test_go_import_poll_timeout_is_unconfirmed_not_hard_failure(self) -> None:
        with patch.object(account_sync.time, "sleep"), patch.object(account_sync.time, "monotonic", side_effect=[0.0, 0.1, 30.0]):
            ok, msg = self.mgr._poll_go_import_task(2048, "task-1", {}, timeout=1.0)
        self.assertFalse(ok)
        self.assertIn("未确认", msg)
        self.assertNotIn("导入失败", msg)
        self.assertTrue(account_sync.is_go_import_unconfirmed(ok, msg))

    def test_aistudio_chrome_timeout_does_not_submit_cookie_fallback(self) -> None:
        posts: list[str] = []
        cookies = [{"name": "SID", "value": "x", "domain": ".google.com", "path": "/"}]

        class _FakeResp:
            def __init__(self, body: bytes) -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                url = req.full_url
                method = req.get_method()
                if url.endswith("/api/accounts/import/chrome") and method == "GET":
                    return _FakeResp(json.dumps({"profiles": [{"id": "p1", "email": "a@example.test"}]}).encode("utf-8"))
                if url.endswith("/api/accounts/import/chrome") and method == "POST":
                    posts.append("chrome")
                    return _FakeResp(b'{"task": {"id": "task-chrome"}}')
                if "/import/cookies" in url:
                    posts.append(url)
                    return _FakeResp(b'{"task": {"id": "task-cookie"}}')
                raise AssertionError(url)

        with (
            patch.object(account_sync.urllib.request, "build_opener", return_value=_FakeOpener()),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "_poll_go_import_task", return_value=(False, "导入任务超时，结果未确认")),
        ):
            ok, msg = self.mgr._push_to_aistudio2api("a@example.test", cookies, "")
        self.assertFalse(ok)
        self.assertIn("未确认", msg)
        self.assertEqual(posts, ["chrome"])

    def test_pending_go_import_is_repolled_instead_of_resubmitted(self) -> None:
        posts: list[str] = []
        cookies = [{"name": "SID", "value": "x", "domain": ".google.com", "path": "/"}]
        self.mgr._pending_go_imports[("aistudio2api", "a@example.test")] = "task-chrome"

        class _FakeResp:
            def __init__(self, body: bytes) -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                url = req.full_url
                method = req.get_method()
                if method == "POST":
                    posts.append(url)
                    return _FakeResp(b'{"task": {"id": "task-new"}}')
                if url.endswith("/api/accounts/import/chrome") and method == "GET":
                    return _FakeResp(json.dumps({"profiles": [{"id": "p1", "email": "a@example.test"}]}).encode("utf-8"))
                raise AssertionError(url)

        with (
            patch.object(account_sync.urllib.request, "build_opener", return_value=_FakeOpener()),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "_poll_go_import_task", return_value=(False, "导入任务超时，结果未确认")),
        ):
            ok, msg = self.mgr._push_to_aistudio2api("a@example.test", cookies, "")
        self.assertFalse(ok)
        self.assertIn("未确认", msg)
        self.assertEqual(posts, [])

    def test_unconfirmed_import_is_not_recorded_as_heal_failure(self) -> None:
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "AIStudio2API: 导入任务超时，结果未确认",
            set_cooldown=True,
            targets=["aistudio2api"],
            is_auto_heal=True,
            target_outcomes={
                "aistudio2api": {
                    "ok": False,
                    "outcome": "unconfirmed",
                    "message": "导入任务超时，结果未确认",
                }
            },
        )
        acc = self.mgr._find("a@example.test")
        assert acc is not None
        self.assertNotIn("aistudio2api", acc.get("heal_failures") or {})
        self.assertNotIn("aistudio2api", acc.get("heal_paused_targets") or [])
        rec = (acc.get("gateway_sync") or {}).get("aistudio2api") or {}
        self.assertEqual(rec.get("status"), "unconfirmed")
        self.assertEqual(rec.get("outcome"), "unconfirmed")
        self.assertNotIn("aistudio2api", self.mgr.get_failed_targets("a@example.test"))

    def test_manual_vids_sync_does_not_reenable_disabled_account(self) -> None:
        self.mgr.admin_token_getter = lambda _sid: "tok"
        seen: list[str] = []

        def fake_retry(sid, path, hdrs, opener, method="GET", data=None, timeout=15.0):
            seen.append(path)
            if path == "/api/accounts":
                return json.dumps({"data": [{"id": 7, "email": "a@example.test", "is_active": False}]}).encode("utf-8")
            return b'{"ok": true}'

        fake_cookies = [{"name": "SID", "value": "abc", "domain": ".google.com", "path": "/", "secure": True}]
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9222)),
            patch.object(account_sync, "_cdp_collect_cookies", return_value=fake_cookies),
            patch.object(account_sync, "_cdp_find_vids_editor_url", return_value=""),
            patch.object(self.mgr, "_open_with_admin_proxy_retry", side_effect=fake_retry),
            patch.object(self.mgr, "_is_vids2api_account_healthy", return_value=False),
        ):
            ok, msg = self.mgr.sync_account("a@example.test", is_auto_heal=False, only_targets={"vids2api"})
        self.assertFalse(ok)
        self.assertIn("停用", msg)
        self.assertNotIn("/enable", "".join(seen))

    def test_explicit_vids_reactivate_path_still_enables(self) -> None:
        self.mgr.admin_token_getter = lambda _sid: "tok"
        seen: list[str] = []

        def fake_retry(sid, path, hdrs, opener, method="GET", data=None, timeout=15.0):
            seen.append(path)
            if path == "/api/accounts":
                return json.dumps({"data": [{"id": 7, "email": "a@example.test", "is_active": False}]}).encode("utf-8")
            return b'{"ok": true}'

        with patch.object(self.mgr, "_open_with_admin_proxy_retry", side_effect=fake_retry):
            ok, msg = self.mgr._push_to_vids2api(
                "a@example.test",
                [{"name": "SID", "value": "abc", "domain": ".google.com", "path": "/", "secure": True}],
                reactivate=True,
            )
        self.assertTrue(ok)
        self.assertIn("/enable", "".join(seen))
        self.assertIn("续签", msg)


class AccountProbeHealClassificationTests(unittest.TestCase):
    def test_flowmusic_whitelist_kept_and_expiring_not_healed(self) -> None:
        self.assertIn("supabase_jwt_refresh_success", account_probe.FLOWMUSIC_REFRESH_SUCCESS_RESULTS)
        future = (datetime.now(UTC) + timedelta(seconds=30)).isoformat()
        healthy_later = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
        expiring = account_probe.evaluate_flowmusic_account({
            "is_active": 1,
            "at_expires": future,
            "last_refresh_result": "supabase_jwt_refresh_success",
            "consecutive_error_count": 0,
        })
        self.assertEqual(expiring["reason"], "expiring")
        self.assertTrue(expiring["usable"])
        self.assertFalse(account_probe.is_auto_heal_candidate(expiring))

        expired = account_probe.evaluate_flowmusic_account({
            "is_active": 1,
            "at_expires": (datetime.now(UTC) - timedelta(seconds=5)).isoformat(),
            "last_refresh_result": "supabase_jwt_refresh_success",
            "consecutive_error_count": 0,
        })
        self.assertEqual(expired["reason"], "expired")
        self.assertTrue(account_probe.is_auto_heal_candidate(expired))

        unknown = account_probe.evaluate_flowmusic_account({
            "is_active": 1,
            "at_expires": "",
            "last_refresh_result": "supabase_jwt_refresh_success",
            "consecutive_error_count": 0,
        })
        self.assertEqual(unknown["reason"], "unknown_expiry")
        self.assertFalse(account_probe.is_auto_heal_candidate(unknown))

        disabled = account_probe.evaluate_flowmusic_account({
            "is_active": 0,
            "at_expires": healthy_later,
            "last_refresh_result": "supabase_jwt_refresh_success",
            "consecutive_error_count": 0,
        })
        self.assertFalse(account_probe.is_auto_heal_candidate(disabled))

    def test_vids_quota_unknown_disabled_are_not_heal_candidates(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_probe_heal_")
        try:
            ws = tmp.name
            db = os.path.join(ws, "gateways", "Vids2API", "data", "vids2api.db")
            os.makedirs(os.path.dirname(db), exist_ok=True)
            conn = sqlite3.connect(db)
            try:
                conn.execute(
                    "CREATE TABLE accounts (email TEXT, is_active INTEGER, status TEXT, "
                    "quota_image_available INTEGER, quota_video_available INTEGER, "
                    "quota_speech_available INTEGER, last_error TEXT)"
                )
                conn.execute("INSERT INTO accounts VALUES ('quota@example.test', 1, 'ready', 0, 0, 0, '')")
                conn.execute("INSERT INTO accounts VALUES ('off@example.test', 0, 'disabled', 9, 9, 9, '')")
                conn.execute("INSERT INTO accounts VALUES ('unk@example.test', 1, '', 9, 9, 9, '')")
                conn.execute("INSERT INTO accounts VALUES ('bad@example.test', 1, 'session_error', 9, 9, 9, 'HTTP 401')")
                conn.commit()
            finally:
                conn.close()
            res = account_probe._probe_vids2api(ws)
            self.assertEqual(res["per_account"]["quota@example.test"]["reason"], "quota_exhausted")
            self.assertEqual(res["per_account"]["off@example.test"]["reason"], "disabled")
            self.assertEqual(res["per_account"]["unk@example.test"]["reason"], "unknown")
            self.assertEqual(res["heal_emails"], ["bad@example.test"])
            self.assertEqual(res["bad_emails"], ["bad@example.test"])
            self.assertEqual(res["per_account"]["off@example.test"]["label"], "已停用")
            self.assertEqual(res["per_account"]["unk@example.test"]["state"], "unknown")
            self.assertIn(res["state"], ("warn", "err"))
            self.assertTrue(res["summary"])
        finally:
            tmp.cleanup()

    def test_narrow_heal_emails_keep_homepage_and_hosting_alert_fields(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_probe_alert_")
        try:
            ws = tmp.name
            f2 = os.path.join(ws, "gateways", "Flow2API", "data", "flow.db")
            os.makedirs(os.path.dirname(f2), exist_ok=True)
            conn = sqlite3.connect(f2)
            try:
                conn.execute(
                    "CREATE TABLE tokens (email TEXT, is_active INTEGER, credits INTEGER, at TEXT, "
                    "at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
                )
                conn.execute(
                    "INSERT INTO tokens VALUES ('off@example.test', 0, 10, 'tok', ?, 'success', '')",
                    (_iso_offset(3600),),
                )
                conn.execute(
                    "INSERT INTO tokens VALUES ('unk@example.test', 1, 10, 'tok', '', 'success', '')",
                )
                conn.execute(
                    "INSERT INTO tokens VALUES ('bad@example.test', 1, 10, 'tok', ?, 'success', '')",
                    (_iso_offset(-30),),
                )
                conn.commit()
            finally:
                conn.close()
            res = account_probe._probe_flow2api(ws, time.time())
            self.assertEqual(res["heal_emails"], ["bad@example.test"])
            self.assertEqual(res["bad_emails"], ["bad@example.test"])
            self.assertEqual(res["per_account"]["off@example.test"]["reason"], "inactive")
            self.assertEqual(res["per_account"]["unk@example.test"]["reason"], "unknown_expiry")
            self.assertEqual(res["per_account"]["bad@example.test"]["reason"], "expired")
            self.assertIn(res["state"], ("warn", "err"))
            self.assertIn("停用", res["detail"] + res["summary"] + res["per_account"]["off@example.test"]["label"])
            self.assertIn("未知", res["detail"] + res["per_account"]["unk@example.test"]["label"])
        finally:
            tmp.cleanup()

    def test_vids_all_disabled_is_not_reported_as_credential_invalid(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_probe_vids_off_")
        try:
            ws = tmp.name
            db = os.path.join(ws, "gateways", "Vids2API", "data", "vids2api.db")
            os.makedirs(os.path.dirname(db), exist_ok=True)
            conn = sqlite3.connect(db)
            try:
                conn.execute(
                    "CREATE TABLE accounts (email TEXT, is_active INTEGER, status TEXT, "
                    "quota_image_available INTEGER, quota_video_available INTEGER, "
                    "quota_speech_available INTEGER, last_error TEXT)"
                )
                conn.execute("INSERT INTO accounts VALUES ('off@example.test', 0, 'disabled', 9, 9, 9, '')")
                conn.commit()
            finally:
                conn.close()
            res = account_probe._probe_vids2api(ws)
            self.assertEqual(res["heal_emails"], [])
            self.assertEqual(res["per_account"]["off@example.test"]["reason"], "disabled")
            self.assertNotIn("重新登录", res["summary"])
            self.assertNotIn("失效", res["summary"])
            self.assertIn("停用", res["summary"] + res["detail"])
        finally:
            tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
