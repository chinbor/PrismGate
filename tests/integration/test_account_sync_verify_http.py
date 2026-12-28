# -*- coding: utf-8 -*-
"""真实处理器：Google 核实只查询，旧 only_failed 不得隐式导入。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import urlparse

from tests.compat import http_host as app
from core import account_sync

FAKE_A = "verify-a@example.test"
FAKE_B = "verify-b@example.test"


class _CountingGateway(BaseHTTPRequestHandler):
    counts = {"GET": 0, "POST": 0}
    paths: list[tuple[str, str]] = []
    accounts: list[dict] = []
    tasks: list[dict] = []

    def log_message(self, format, *args):
        return

    def _json(self, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        type(self).counts["GET"] += 1
        type(self).paths.append(("GET", self.path))
        parsed = urlparse(self.path)
        if parsed.path == "/api/accounts":
            self._json({"accounts": list(type(self).accounts)})
            return
        if parsed.path == "/api/accounts/tasks":
            self._json({"tasks": list(type(self).tasks)})
            return
        self._json({"ok": True})

    def do_POST(self):
        type(self).counts["POST"] += 1
        type(self).paths.append(("POST", self.path))
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self._json({"ok": True})


class AccountSyncVerifyHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.gw = ThreadingHTTPServer(("127.0.0.1", 0), _CountingGateway)
        cls.gw_port = int(cls.gw.server_address[1])
        cls.gw_thread = threading.Thread(target=cls.gw.serve_forever, daemon=True)
        cls.gw_thread.start()
        cls.http = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        cls.base = f"http://127.0.0.1:{cls.http.server_address[1]}"
        cls.http_thread = threading.Thread(target=cls.http.serve_forever, daemon=True)
        cls.http_thread.start()
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def tearDownClass(cls) -> None:
        cls.http.shutdown()
        cls.http.server_close()
        cls.gw.shutdown()
        cls.gw.server_close()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_verify_http_")
        self.addCleanup(self.tmp.cleanup)
        mgr_dir = os.path.join(self.tmp.name, "manager")
        os.makedirs(mgr_dir, exist_ok=True)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=mgr_dir,
            workspace_dir=self.tmp.name,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
            account_cache_getter=lambda: {},
        )
        for email in (FAKE_A, FAKE_B):
            ok, _ = self.mgr.upsert_account({
                "email": email,
                "sync_aistudio2api": True,
                "sync_gemini2api": True,
                "sync_flow2api": True,
                "sync_flowmusic2api": True,
                "sync_vids2api": True,
            })
            self.assertTrue(ok)
        self.sync_calls: list[tuple] = []
        self.collect_calls: list[str] = []
        self.push_calls: list[str] = []
        _CountingGateway.counts = {"GET": 0, "POST": 0}
        _CountingGateway.paths = []
        _CountingGateway.accounts = [
            {"email": FAKE_A, "enabled": True, "state": "ready"},
            {"email": FAKE_B, "enabled": True, "state": "ready"},
        ]
        _CountingGateway.tasks = []
        real_sync = self.mgr.sync_account

        def counted_sync(email, is_auto_heal=False, only_targets=None, allow_during_batch=False, **kw):
            self.sync_calls.append((email, tuple(sorted(only_targets or []))))
            return real_sync(
                email,
                is_auto_heal=is_auto_heal,
                only_targets=only_targets,
                allow_during_batch=allow_during_batch,
                **kw,
            )

        patches = [
            patch.object(app, "_ACCOUNT_SYNC", self.mgr),
            patch.object(app, "get_fast_status", return_value={}),
            patch.object(
                account_sync,
                "_GO_IMPORT_FOLLOWUP_PORTS",
                {"aistudio2api": ("AIStudio2API", self.gw_port), "gemini2api": ("Gemini2API", self.gw_port)},
            ),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "sync_account", side_effect=counted_sync),
            patch.object(account_sync, "_cdp_collect_cookies", side_effect=lambda *a, **k: self.collect_calls.append("collect") or []),
            patch.object(self.mgr, "_push_to_aistudio2api", side_effect=lambda *a, **k: self.push_calls.append("aistudio") or (True, "pushed")),
            patch.object(self.mgr, "_push_to_gemini2api", side_effect=lambda *a, **k: self.push_calls.append("gemini") or (True, "pushed")),
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9222)),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def _mark_unconfirmed(self, email: str, task_id: str | None) -> None:
        if task_id:
            self.mgr._remember_pending_go_import("aistudio2api", email, task_id)
        self.mgr._record_result(
            email,
            "warn",
            "导入任务超时，结果未确认",
            target_outcomes={"aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}},
        )
        if not task_id:
            rec = self.mgr._find(email)["gateway_sync"]["aistudio2api"]
            rec.pop("task_id", None)
            self.mgr._pending_go_imports.pop(("aistudio2api", email), None)

    def _mark_failed(self, email: str) -> None:
        self.mgr._record_result(
            email,
            "warn",
            "已明确失败",
            target_outcomes={"aistudio2api": {"ok": False, "outcome": "failed", "message": "导入失败"}},
        )

    def _rec(self, email: str) -> dict:
        return ((self.mgr._find(email) or {}).get("gateway_sync") or {}).get("aistudio2api") or {}

    def _post(self, payload: dict) -> tuple[int, dict]:
        req = urllib.request.Request(
            self.base + "/api/account-sync/sync",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        try:
            with self.opener.open(req, timeout=8) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def _assert_no_import(self) -> None:
        self.assertEqual(self.sync_calls, [])
        self.assertEqual(self.collect_calls, [])
        self.assertEqual(self.push_calls, [])
        self.assertEqual(_CountingGateway.counts["POST"], 0)

    def test_missing_task_id_verify_only_is_get_only(self) -> None:
        self._mark_unconfirmed(FAKE_A, None)
        self._mark_unconfirmed(FAKE_B, None)
        status, body = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(status, 200)
        self.assertTrue(body.get("ok"), body)
        self.assertIn("未重新提交", str(body.get("message") or ""))
        self._assert_no_import()
        self.assertEqual(_CountingGateway.paths, [("GET", "/api/accounts")])
        self.assertEqual(self._rec(FAKE_A).get("status"), "ok")
        self.assertEqual(self._rec(FAKE_B).get("status"), "unconfirmed")

    def test_legacy_only_failed_without_intent_only_verifies(self) -> None:
        self._mark_unconfirmed(FAKE_A, None)
        status, body = self._post({"email": FAKE_A, "only_failed": True, "targets": ["aistudio2api"]})
        self.assertEqual(status, 200)
        self.assertTrue(body.get("ok"), body)
        self._assert_no_import()
        self.assertEqual(self._rec(FAKE_A).get("outcome"), "verified_health")

    def test_stale_verify_after_explicit_failure_returns_409_without_import(self) -> None:
        self._mark_unconfirmed(FAKE_A, None)
        self._mark_failed(FAKE_A)
        self._mark_unconfirmed(FAKE_B, None)
        status, body = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(status, 409)
        self.assertFalse(body.get("ok"))
        self.assertEqual(body.get("error"), account_sync.GO_IMPORT_VERIFY_STATE_CHANGED)
        self._assert_no_import()
        self.assertEqual(self._rec(FAKE_A).get("status"), "err")
        self.assertEqual(self._rec(FAKE_B).get("status"), "unconfirmed")

    def test_legacy_only_failed_after_explicit_failure_does_not_import(self) -> None:
        self._mark_failed(FAKE_A)
        status, body = self._post({"email": FAKE_A, "only_failed": True, "targets": ["aistudio2api"]})
        self.assertEqual(status, 409)
        self.assertIn("不会重新提交", str(body.get("error") or ""))
        self._assert_no_import()
        self.assertEqual(self._rec(FAKE_A).get("status"), "err")

    def test_second_verify_click_after_failed_verify_returns_409(self) -> None:
        self._mark_unconfirmed(FAKE_A, None)
        _CountingGateway.accounts = [{"email": FAKE_B, "enabled": True, "state": "ready"}]
        first_status, first = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(first_status, 200)
        self.assertFalse(first.get("ok"))
        self.assertEqual(self._rec(FAKE_A).get("status"), "err")
        self._assert_no_import()
        second_status, second = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(second_status, 409)
        self.assertEqual(second.get("error"), account_sync.GO_IMPORT_VERIFY_STATE_CHANGED)
        self._assert_no_import()

    def test_confirmed_retry_still_syncs_failed_target_only(self) -> None:
        self._mark_failed(FAKE_A)
        self._mark_unconfirmed(FAKE_B, None)
        status, body = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "retry_confirmed": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(status, 200)
        self.assertTrue(body.get("ok"), body)
        self.assertEqual(self.sync_calls, [(FAKE_A, ("aistudio2api",))])
        self.assertEqual(self.push_calls, ["aistudio"])
        self.assertEqual(self._rec(FAKE_B).get("status"), "unconfirmed")

    def test_flag_conflicts_and_non_bool_are_rejected(self) -> None:
        status, body = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": True,
            "retry_confirmed": True,
            "targets": ["aistudio2api"],
        })
        self.assertEqual(status, 400)
        self.assertIn("不能同时", str(body.get("error") or ""))
        status2, body2 = self._post({
            "email": FAKE_A,
            "only_failed": True,
            "verify_only": "true",
            "targets": ["aistudio2api"],
        })
        self.assertEqual(status2, 400)
        self.assertIn("布尔值", str(body2.get("error") or ""))
        self._assert_no_import()

    def test_race_verify_does_not_import_when_state_changes(self) -> None:
        self._mark_unconfirmed(FAKE_A, None)
        started = threading.Event()
        release = threading.Event()

        def slow_probe(service_id, email, headers=None):
            started.set()
            release.wait(timeout=2.0)
            return "healthy", "网关实时账号可用"

        result: dict[str, object] = {}

        def run_verify() -> None:
            with patch.object(self.mgr, "_probe_go_gateway_account_live", side_effect=slow_probe):
                result["pair"] = self._post({
                    "email": FAKE_A,
                    "only_failed": True,
                    "verify_only": True,
                    "targets": ["aistudio2api"],
                })

        worker = threading.Thread(target=run_verify)
        worker.start()
        self.assertTrue(started.wait(timeout=5.0))
        self._mark_failed(FAKE_A)
        release.set()
        worker.join(timeout=10.0)
        self.assertIn("pair", result)
        status, body = result["pair"]
        self.assertEqual(status, 200)
        self.assertIn("过期", str(body.get("message") or ""))
        self._assert_no_import()
        self.assertEqual(self._rec(FAKE_A).get("status"), "err")


if __name__ == "__main__":
    unittest.main()
