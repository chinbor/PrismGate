# -*- coding: utf-8 -*-
"""人工核实无法跟进的 Google 导入：只用原任务终态或网关实时账号，禁止缓存/点击假定成功。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from core import account_sync


class AccountSyncManualVerifyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_sync_verify_")
        self.ws = self.tmp.name
        self.mgr_dir = os.path.join(self.ws, "manager")
        os.makedirs(self.mgr_dir, exist_ok=True)
        self.cache: dict[str, dict] = {}
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=self.mgr_dir,
            workspace_dir=self.ws,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
            account_cache_getter=lambda: self.cache,
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _add(self, email: str, **flags) -> None:
        payload = {
            "email": email,
            "sync_aistudio2api": True,
            "sync_gemini2api": True,
            "sync_flow2api": True,
            "sync_flowmusic2api": True,
            "sync_vids2api": True,
            "auto_heal": True,
        }
        payload.update(flags)
        self.mgr.upsert_account(payload)

    def _mark(self, email: str, sid: str, task_id: str | None) -> None:
        if task_id:
            self.mgr._remember_pending_go_import(sid, email, task_id)
        self.mgr._record_result(
            email,
            "warn",
            "导入任务超时，结果未确认",
            target_outcomes={
                sid: {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}
            },
        )

    def _rec(self, email: str, sid: str) -> dict:
        return ((self.mgr._find(email) or {}).get("gateway_sync") or {}).get(sid) or {}

    def _list_gw(self, email: str, sid: str) -> dict:
        with (
            patch.object(account_sync, "find_system_chrome", return_value=""),
            patch.object(self.mgr, "_fetch_real_tiers", return_value={}),
        ):
            state = self.mgr.list_state()
        acc = next(item for item in state["accounts"] if item["email"] == email)
        return acc["gateways"][sid]

    def test_list_state_and_cache_ok_do_not_clear_unconfirmed(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", None)
        self.cache = {
            "aistudio2api": {
                "state": "ok",
                "authoritative": True,
                "checked_at": time.time(),
                "per_account": {
                    "a@example.test": {"state": "ok", "label": "就绪", "reason": "ok", "usable": True},
                },
            }
        }
        gw = self._list_gw("a@example.test", "aistudio2api")
        self.assertEqual(gw["sync_status"], "unconfirmed")
        self.assertTrue(gw["needs_manual_verify"])
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("status"), "unconfirmed")

    def test_manual_verify_live_healthy_clears_only_that_target(self) -> None:
        self._add("a@example.test")
        self._add("b@example.test")
        self._mark("a@example.test", "aistudio2api", None)
        self._mark("a@example.test", "gemini2api", None)
        self._mark("b@example.test", "aistudio2api", None)
        self.cache = {
            "aistudio2api": {
                "state": "ok",
                "authoritative": True,
                "per_account": {"a@example.test": {"state": "ok", "label": "就绪"}},
            }
        }
        posts: list[str] = []

        def fake_probe(service_id, email, headers=None):
            self.assertEqual(service_id, "aistudio2api")
            self.assertEqual(email, "a@example.test")
            return "healthy", "网关实时账号可用"

        with (
            patch.object(self.mgr, "_probe_go_gateway_account_live", side_effect=fake_probe),
            patch.object(self.mgr, "_push_to_aistudio2api", side_effect=lambda *a, **k: posts.append("push") or (True, "ok")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            ok, msg = self.mgr.verify_unconfirmed_targets("a@example.test", targets=["aistudio2api"])
        self.assertTrue(ok)
        self.assertIn("未重新提交", msg)
        self.assertEqual(posts, [])
        rec_a = self._rec("a@example.test", "aistudio2api")
        self.assertEqual(rec_a.get("status"), "ok")
        self.assertEqual(rec_a.get("outcome"), "verified_health")
        self.assertEqual(self._rec("a@example.test", "gemini2api").get("status"), "unconfirmed")
        self.assertEqual(self._rec("b@example.test", "aistudio2api").get("status"), "unconfirmed")
        gw = self._list_gw("a@example.test", "aistudio2api")
        self.assertFalse(gw["needs_manual_verify"])
        self.assertNotIn("task_id", gw)

    def test_cache_ok_cannot_override_live_missing(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", None)
        self.cache = {
            "aistudio2api": {
                "state": "ok",
                "authoritative": True,
                "checked_at": time.time(),
                "per_account": {
                    "a@example.test": {"state": "ok", "label": "就绪", "reason": "ok", "usable": True},
                },
            }
        }
        with (
            patch.object(self.mgr, "_probe_go_gateway_account_live", return_value=("missing", "网关实时列表中未找到该账号")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "sync_account", side_effect=AssertionError("verify must not resubmit")),
        ):
            ok, msg = self.mgr.verify_unconfirmed_gateway("a@example.test", "aistudio2api")
        self.assertFalse(ok)
        self.assertIn("不可用", msg)
        rec = self._rec("a@example.test", "aistudio2api")
        self.assertEqual(rec.get("status"), "err")
        self.assertEqual(rec.get("outcome"), "failed")
        self.assertEqual(self.mgr.get_failed_targets("a@example.test"), ["aistudio2api"])

    def test_unreachable_live_probe_keeps_unconfirmed(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "gemini2api", None)
        with (
            patch.object(self.mgr, "_probe_go_gateway_account_live", return_value=("unreachable", "down")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            ok, msg = self.mgr.verify_unconfirmed_gateway("a@example.test", "gemini2api")
        self.assertFalse(ok)
        self.assertIn("仍未确认", msg)
        self.assertEqual(self._rec("a@example.test", "gemini2api").get("status"), "unconfirmed")
        gw = self._list_gw("a@example.test", "gemini2api")
        self.assertTrue(gw["needs_manual_verify"])

    def test_stale_task_reappearance_uses_original_result(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", "task-back")
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("missing", "gone")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            for _ in range(account_sync.GO_IMPORT_FOLLOWUP_MISS_LIMIT):
                self.mgr._followup_pending_go_imports()
        self.assertTrue(self._list_gw("a@example.test", "aistudio2api")["needs_manual_verify"])
        probed: list[str] = []
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("ok", "导入成功")),
            patch.object(self.mgr, "_probe_go_gateway_account_live", side_effect=lambda *a, **k: probed.append("live") or ("missing", "no")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            ok, msg = self.mgr.verify_unconfirmed_gateway("a@example.test", "aistudio2api")
        self.assertTrue(ok)
        self.assertIn("已确认成功", msg)
        self.assertEqual(probed, [])
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("status"), "ok")

    def test_pending_original_task_does_not_use_live_health(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", "task-run")
        with self.mgr._lock:
            rec = self.mgr._find("a@example.test")["gateway_sync"]["aistudio2api"]
            rec["followup_stale"] = True
            rec["followup_misses"] = 5
        probed: list[str] = []
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("pending", "仍在执行")),
            patch.object(self.mgr, "_probe_go_gateway_account_live", side_effect=lambda *a, **k: probed.append("live") or ("healthy", "ok")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            ok, msg = self.mgr.verify_unconfirmed_gateway("a@example.test", "aistudio2api")
        self.assertFalse(ok)
        self.assertIn("仍在执行", msg)
        self.assertEqual(probed, [])
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("status"), "unconfirmed")

    def test_queryable_unconfirmed_is_not_verified_or_retried(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", "task-live")
        with (
            patch.object(self.mgr, "verify_unconfirmed_gateway", side_effect=AssertionError("must query original first")),
            patch.object(self.mgr, "sync_account", side_effect=AssertionError("must not resubmit")),
        ):
            ok, msg = self.mgr.retry_failed_targets("a@example.test", targets=["aistudio2api"])
        self.assertFalse(ok)
        self.assertIn("查询状态", msg)
        with (
            patch.object(self.mgr, "verify_unconfirmed_gateway", side_effect=AssertionError("must query original first")),
            patch.object(self.mgr, "sync_account", side_effect=AssertionError("must not resubmit")),
        ):
            ok_verify, msg_verify, changed = self.mgr.verify_only_targets("a@example.test", targets=["aistudio2api"])
        self.assertFalse(ok_verify)
        self.assertFalse(changed)
        self.assertIn("查询状态", msg_verify)
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("status"), "unconfirmed")

    def test_late_verify_does_not_overwrite_new_task_or_other_account(self) -> None:
        self._add("a@example.test")
        self._add("b@example.test")
        self._mark("a@example.test", "aistudio2api", None)
        self._mark("b@example.test", "aistudio2api", None)
        started = threading.Event()
        release = threading.Event()

        def fake_probe(service_id, email, headers=None):
            started.set()
            release.wait(timeout=2.0)
            return "healthy", "网关实时账号可用"

        result: dict[str, object] = {}

        def run_verify() -> None:
            with (
                patch.object(self.mgr, "_probe_go_gateway_account_live", side_effect=fake_probe),
                patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            ):
                result["pair"] = self.mgr.verify_unconfirmed_gateway("a@example.test", "aistudio2api")

        worker = threading.Thread(target=run_verify)
        worker.start()
        self.assertTrue(started.wait(timeout=1.0))
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-new")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "导入任务超时，结果未确认",
            target_outcomes={
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}
            },
        )
        release.set()
        worker.join(timeout=2.0)
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("status"), "unconfirmed")
        self.assertEqual(self._rec("a@example.test", "aistudio2api").get("task_id"), "task-new")
        self.assertEqual(self._rec("b@example.test", "aistudio2api").get("status"), "unconfirmed")

    def test_live_probe_is_get_only_and_ignores_cache_shape(self) -> None:
        seen: list[tuple[str, str]] = []

        class _FakeResp:
            def read(self) -> bytes:
                return json.dumps({
                    "accounts": [
                        {"email": "a@example.test", "enabled": True, "state": "ready"},
                        {"email": "other@example.test", "enabled": True, "state": "ready"},
                    ]
                }).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                seen.append((req.get_method(), req.full_url))
                if req.get_method() != "GET":
                    raise AssertionError("live verify must be GET only")
                return _FakeResp()

        with patch.object(account_sync.urllib.request, "build_opener", return_value=_FakeOpener()):
            verdict, _detail = self.mgr._probe_go_gateway_account_live("aistudio2api", "a@example.test", {})
        self.assertEqual(verdict, "healthy")
        self.assertEqual(seen, [("GET", "http://127.0.0.1:2048/api/accounts")])

        class _MissingResp(_FakeResp):
            def read(self) -> bytes:
                return json.dumps({"accounts": [{"label": "other@example.test", "state": "ready"}]}).encode("utf-8")

        class _MissingOpener(_FakeOpener):
            def open(self, req, timeout=15):
                seen.append((req.get_method(), req.full_url))
                return _MissingResp()

        with patch.object(account_sync.urllib.request, "build_opener", return_value=_MissingOpener()):
            verdict2, _detail2 = self.mgr._probe_go_gateway_account_live("gemini2api", "a@example.test", {})
        self.assertEqual(verdict2, "missing")


if __name__ == "__main__":
    unittest.main()
