# -*- coding: utf-8 -*-
"""Google 账号托管 list_state 字段与超时导入原任务跟进的离线单测。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from core import account_sync


class AccountSyncListStateFollowupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_sync_followup_")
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

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _list_state(self) -> dict:
        with (
            patch.object(account_sync, "find_system_chrome", return_value=""),
            patch.object(self.mgr, "_fetch_real_tiers", return_value={}),
        ):
            return self.mgr.list_state()

    def _account(self, state: dict, email: str) -> dict:
        return next(item for item in state["accounts"] if item["email"] == email)

    def test_list_state_copies_homepage_fields_without_inventing(self) -> None:
        self.cache = {
            "aistudio2api": {
                "state": "ok",
                "per_account": {
                    "a@example.test": {
                        "state": "ok",
                        "label": "就绪",
                        "reason": "ok",
                        "usable": True,
                        "cookie": "secret-cookie",
                    },
                    "b@example.test": {
                        "state": "unknown",
                        "label": "实时接口不可达",
                        "reason": "unreachable",
                        "usable": False,
                    },
                },
            },
            "gemini2api": {
                "state": "warn",
                "per_account": {
                    "a@example.test": {"state": "ok", "label": "就绪"},
                },
            },
            "flow2api": {"state": "offline", "per_account": {}},
            "flowmusic2api": {"state": "ok", "per_account": {}},
            "vids2api": {
                "state": "warn",
                "authoritative": True,
                "per_account": {
                    "a@example.test": {
                        "state": "warn",
                        "label": "配额耗尽",
                        "reason": "quota_exhausted",
                        "usable": True,
                        "quota_image": 0,
                        "quota_video": 4,
                        "quota_speech": None,
                        "last_error": "token=abc",
                    },
                    "b@example.test": {
                        "state": "ok",
                        "label": "正常",
                        "reason": "ok",
                        "usable": True,
                        "quota_image": 9,
                        "quota_video": 8,
                        "quota_speech": 7,
                    },
                },
            },
        }
        state = self._list_state()
        acc_a = self._account(state, "a@example.test")
        acc_b = self._account(state, "b@example.test")
        gw_a = acc_a["gateways"]["vids2api"]
        gw_b = acc_b["gateways"]["vids2api"]

        self.assertEqual(gw_a["reason"], "quota_exhausted")
        self.assertTrue(gw_a["usable"])
        self.assertEqual(gw_a["quota_image"], 0)
        self.assertEqual(gw_a["quota_video"], 4)
        self.assertIsNone(gw_a["quota_speech"])
        self.assertNotIn("last_error", gw_a)
        self.assertNotIn("cookie", acc_a["gateways"]["aistudio2api"])
        self.assertEqual(gw_b["quota_image"], 9)
        self.assertNotEqual(gw_a["quota_image"], gw_b["quota_image"])

        self.assertIsNone(acc_a["gateways"]["gemini2api"]["reason"])
        self.assertIsNone(acc_a["gateways"]["gemini2api"]["usable"])
        self.assertIsNone(acc_a["gateways"]["gemini2api"]["quota_image"])
        self.assertEqual(acc_b["gateways"]["aistudio2api"]["reason"], "unreachable")
        self.assertIsNone(acc_a["gateways"]["flow2api"]["reason"])
        self.assertIsNone(acc_a["gateways"]["flowmusic2api"]["usable"])

        dumped = json.dumps(state, ensure_ascii=False)
        self.assertNotIn("secret-cookie", dumped)
        self.assertNotIn("token=abc", dumped)
        self.assertNotIn("task_id", dumped)

    def test_unknown_quota_is_not_reported_as_zero(self) -> None:
        self.cache = {
            "vids2api": {
                "state": "ok",
                "per_account": {
                    "a@example.test": {
                        "state": "ok",
                        "label": "正常",
                        "reason": "ok",
                        "usable": True,
                        "quota_image": "0",
                        "quota_video": False,
                    },
                },
            },
        }
        gw = self._account(self._list_state(), "a@example.test")["gateways"]["vids2api"]
        self.assertIsNone(gw["quota_image"])
        self.assertIsNone(gw["quota_video"])
        self.assertIsNone(gw["quota_speech"])
        self.assertNotEqual(gw["quota_image"], 0)

    def test_disabled_reason_takes_priority_and_is_excluded_from_retry(self) -> None:
        self.cache = {
            "vids2api": {
                "state": "warn",
                "per_account": {
                    "a@example.test": {
                        "state": "ok",
                        "label": "正常",
                        "reason": "disabled",
                        "usable": True,
                        "quota_image": 3,
                    },
                },
            },
            "flowmusic2api": {
                "state": "err",
                "per_account": {
                    "a@example.test": {
                        "state": "err",
                        "label": "AT已过期",
                        "reason": "expired",
                        "usable": False,
                    },
                },
            },
        }
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "mixed",
            target_outcomes={
                "vids2api": {"ok": False, "outcome": "failed", "message": "vids err"},
                "flowmusic2api": {"ok": False, "outcome": "failed", "message": "fm err"},
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"},
            },
        )
        acc = self._account(self._list_state(), "a@example.test")
        vids = acc["gateways"]["vids2api"]
        self.assertEqual(vids["reason"], "disabled")
        self.assertFalse(vids["usable"])
        self.assertEqual(vids["label"], "已停用")
        self.assertFalse(vids["needs_action"])
        self.assertEqual(acc["failed_targets"], ["flowmusic2api"])
        self.assertEqual(self.mgr.get_failed_targets("a@example.test"), ["flowmusic2api"])
        self.assertNotIn("aistudio2api", acc["failed_targets"])
        self.assertNotIn("vids2api", self.mgr.get_failed_targets("a@example.test"))

    def test_list_state_does_not_query_or_resubmit_pending_import(self) -> None:
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-orig")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "AIStudio2API: 导入任务超时，结果未确认",
            target_outcomes={
                "aistudio2api": {
                    "ok": False,
                    "outcome": "unconfirmed",
                    "message": "导入任务超时，结果未确认",
                }
            },
        )
        queried: list[str] = []
        posted: list[str] = []

        def fake_query(port, task_id, headers):
            queried.append(task_id)
            return "ok", "导入成功"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query),
            patch.object(self.mgr, "_push_to_aistudio2api", side_effect=lambda *a, **k: posted.append("push") or (True, "ok")),
        ):
            state = self._list_state()
        gw = self._account(state, "a@example.test")["gateways"]["aistudio2api"]
        self.assertEqual(gw["sync_status"], "unconfirmed")
        self.assertEqual(queried, [])
        self.assertEqual(posted, [])
        self.assertNotIn("task_id", gw)

    def test_background_followup_queries_original_task_without_resubmit(self) -> None:
        posts: list[str] = []
        queries: list[tuple[int, str]] = []
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-orig")
        self.mgr._remember_pending_go_import("gemini2api", "b@example.test", "task-other")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "AIStudio2API: 导入任务超时，结果未确认",
            target_outcomes={
                "aistudio2api": {
                    "ok": False,
                    "outcome": "unconfirmed",
                    "message": "导入任务超时，结果未确认",
                }
            },
        )
        self.mgr._record_result(
            "b@example.test",
            "warn",
            "Gemini2API: 导入任务超时，结果未确认",
            target_outcomes={
                "gemini2api": {
                    "ok": False,
                    "outcome": "unconfirmed",
                    "message": "导入任务超时，结果未确认",
                }
            },
        )

        def fake_query(port, task_id, headers):
            queries.append((port, task_id))
            if task_id == "task-orig":
                return "ok", "导入成功"
            return "pending", "导入任务仍在执行"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "_push_to_aistudio2api", side_effect=lambda *a, **k: posts.append("aistudio") or (True, "ok")),
            patch.object(self.mgr, "_push_to_gemini2api", side_effect=lambda *a, **k: posts.append("gemini") or (True, "ok")),
            patch.object(self.mgr, "sync_account", side_effect=AssertionError("follow-up must not resubmit")),
        ):
            self.mgr.trigger_auto_heal_if_needed()
            deadline = time.time() + 5.0
            while time.time() < deadline:
                rec = ((self.mgr._find("a@example.test") or {}).get("gateway_sync") or {}).get("aistudio2api") or {}
                if rec.get("status") == "ok" and (8007, "task-other") in queries:
                    break
                time.sleep(0.05)

        rec_a = ((self.mgr._find("a@example.test") or {}).get("gateway_sync") or {}).get("aistudio2api") or {}
        rec_b = ((self.mgr._find("b@example.test") or {}).get("gateway_sync") or {}).get("gemini2api") or {}
        self.assertEqual(rec_a.get("status"), "ok")
        self.assertEqual(rec_a.get("outcome"), "synced")
        self.assertNotIn("task_id", rec_a)
        self.assertEqual(rec_b.get("status"), "unconfirmed")
        self.assertEqual(rec_b.get("task_id"), "task-other")
        self.assertEqual(posts, [])
        self.assertIn((2048, "task-orig"), queries)
        self.assertIn((8007, "task-other"), queries)
        self.assertNotIn(("aistudio2api", "a@example.test"), self.mgr._pending_go_imports)
        self.assertEqual(self.mgr._pending_go_imports.get(("gemini2api", "b@example.test")), "task-other")

        state = self._list_state()
        self.assertEqual(self._account(state, "a@example.test")["gateways"]["aistudio2api"]["sync_status"], "ok")
        self.assertEqual(self._account(state, "b@example.test")["gateways"]["gemini2api"]["sync_status"], "unconfirmed")

    def test_followup_is_deduplicated_while_inflight(self) -> None:
        started = threading.Event()
        release = threading.Event()
        calls = {"n": 0}
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-orig")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "未确认",
            target_outcomes={
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}
            },
        )

        def fake_query(port, task_id, headers):
            calls["n"] += 1
            started.set()
            release.wait(timeout=2.0)
            return "pending", "导入任务仍在执行"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            self.mgr._schedule_pending_go_import_followup()
            self.assertTrue(started.wait(timeout=1.0))
            self.mgr._schedule_pending_go_import_followup()
            time.sleep(0.1)
            self.assertEqual(calls["n"], 1)
            release.set()
            deadline = time.time() + 2.0
            while self.mgr._pending_followup_running and time.time() < deadline:
                time.sleep(0.05)
        self.assertFalse(self.mgr._pending_followup_running)

    def test_restart_restores_original_task_id_from_disk(self) -> None:
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-disk")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "未确认",
            target_outcomes={
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}
            },
        )
        restored = account_sync.AccountSyncManager(
            manager_dir=self.mgr_dir,
            workspace_dir=self.ws,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )
        self.assertEqual(restored._pending_go_imports.get(("aistudio2api", "a@example.test")), "task-disk")

    def test_followup_query_is_bounded_and_get_only(self) -> None:
        seen: list[tuple[str, str]] = []

        class _FakeResp:
            def read(self) -> bytes:
                return json.dumps({
                    "tasks": [{"id": "task-orig", "state": "running", "items": [{"state": "running"}]}]
                }).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def open(self, req, timeout=15):
                seen.append((req.get_method(), req.full_url))
                self.timeout = timeout
                if req.get_method() != "GET":
                    raise AssertionError("follow-up must be GET only")
                return _FakeResp()

        opener = _FakeOpener()
        with patch.object(account_sync.urllib.request, "build_opener", return_value=opener):
            verdict, _detail = self.mgr._query_go_import_task_once(2048, "task-orig", {})
        self.assertEqual(verdict, "pending")
        self.assertEqual(seen, [("GET", "http://127.0.0.1:2048/api/accounts/tasks")])
        self.assertEqual(opener.timeout, account_sync.GO_IMPORT_FOLLOWUP_TIMEOUT_SEC)

    def test_mixed_failures_retry_only_confirmed_failed_products(self) -> None:
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "mixed",
            target_outcomes={
                "flow2api": {"ok": True, "outcome": "synced", "message": "ok"},
                "flowmusic2api": {"ok": False, "outcome": "failed", "message": "fm fail"},
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"},
                "vids2api": {"ok": False, "outcome": "failed", "message": "vids fail"},
            },
        )
        self.assertEqual(self.mgr.get_failed_targets("a@example.test"), ["flowmusic2api", "vids2api"])
        chosen: list[str] = []

        def fake_sync(email, is_auto_heal=False, only_targets=None, allow_during_batch=False, **_kw):
            chosen.extend(sorted(only_targets or []))
            return True, "retried"

        with patch.object(self.mgr, "sync_account", side_effect=fake_sync):
            ok, _msg = self.mgr.retry_failed_targets("a@example.test")
        self.assertTrue(ok)
        self.assertEqual(chosen, ["flowmusic2api", "vids2api"])


if __name__ == "__main__":
    unittest.main()
