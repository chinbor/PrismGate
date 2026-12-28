# -*- coding: utf-8 -*-
"""Google 导入待确认跟进的边界：轮询防饿死、无法查询、迟到结果与续期授权。"""
from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from core import account_sync


class AccountSyncFollowupBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_sync_bound_")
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

    def _wait_followup(self, timeout: float = 2.0) -> None:
        deadline = time.time() + timeout
        while self.mgr._pending_followup_running and time.time() < deadline:
            time.sleep(0.02)

    def _list_gw(self, email: str, sid: str) -> dict:
        with (
            patch.object(account_sync, "find_system_chrome", return_value=""),
            patch.object(self.mgr, "_fetch_real_tiers", return_value={}),
        ):
            state = self.mgr.list_state()
        acc = next(item for item in state["accounts"] if item["email"] == email)
        return acc["gateways"][sid]

    def test_round_robin_does_not_starve_later_accounts(self) -> None:
        emails = [f"u{i}@example.test" for i in range(10)]
        for em in emails:
            self._add(em)
            self._mark(em, "aistudio2api", f"task-{em[1]}")
        queried: list[str] = []

        def fake_query(port, task_id, headers):
            queried.append(task_id)
            return "pending", "导入任务仍在执行"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            for _ in range(2):
                self.mgr._schedule_pending_go_import_followup()
                self._wait_followup()
        self.assertIn("task-8", queried)
        self.assertIn("task-9", queried)
        self.assertEqual(len(queried), 16)

    def test_missing_task_id_exposes_manual_verify_and_blocks_resubmit(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", None)
        gw = self._list_gw("a@example.test", "aistudio2api")
        self.assertEqual(gw["sync_status"], "unconfirmed")
        self.assertFalse(gw["can_query_original"])
        self.assertTrue(gw["needs_manual_verify"])
        self.assertIn("缺少原导入任务编号", gw["followup_hint"])
        self.assertNotIn("task_id", gw)
        self.assertNotIn("a@example.test", gw["followup_hint"])

        posts: list[str] = []

        class _FakeOpener:
            def open(self, req, timeout=8):
                posts.append(req.get_method())
                raise AssertionError("missing task_id must not resubmit")

        with (
            patch.object(account_sync.urllib.request, "build_opener", return_value=_FakeOpener()),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            ok, msg = self.mgr._push_to_aistudio2api("a@example.test", [{"name": "SID", "value": "x"}], "")
        self.assertFalse(ok)
        self.assertIn("拒绝重新提交", msg)
        self.assertEqual(posts, [])

    def test_long_missing_original_task_stops_query_button(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", "task-gone")
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("missing", "原导入任务尚未出现在任务列表")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            for _ in range(account_sync.GO_IMPORT_FOLLOWUP_MISS_LIMIT):
                self.mgr._followup_pending_go_imports()
        gw = self._list_gw("a@example.test", "aistudio2api")
        self.assertEqual(gw["sync_status"], "unconfirmed")
        self.assertFalse(gw["can_query_original"])
        self.assertTrue(gw["needs_manual_verify"])
        self.assertIn("长时间查不到", gw["followup_hint"])
        self.assertNotIn("task-gone", gw["followup_hint"])
        collected = self.mgr._collect_pending_go_import_followups()
        self.assertEqual(collected, [])

    def test_late_result_does_not_overwrite_disable_delete_or_new_op(self) -> None:
        self._add("a@example.test")
        self._mark("a@example.test", "aistudio2api", "task-old")
        started = threading.Event()
        release = threading.Event()

        def fake_query(port, task_id, headers):
            started.set()
            release.wait(timeout=2.0)
            return "ok", "导入成功"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            self.mgr._schedule_pending_go_import_followup()
            self.assertTrue(started.wait(timeout=1.0))
            self.mgr.upsert_account({"email": "a@example.test", "sync_aistudio2api": False})
            self.mgr._record_result(
                "a@example.test",
                "warn",
                "newer failure",
                target_outcomes={
                    "aistudio2api": {"ok": False, "outcome": "failed", "message": "newer failure"}
                },
            )
            release.set()
            self._wait_followup()
        rec = ((self.mgr._find("a@example.test") or {}).get("gateway_sync") or {}).get("aistudio2api") or {}
        self.assertEqual(rec.get("status"), "err")
        self.assertEqual(rec.get("message"), "newer failure")

        self.mgr.upsert_account({"email": "a@example.test", "sync_aistudio2api": True, "sync_gemini2api": True})
        self._mark("a@example.test", "gemini2api", "task-del")
        started2 = threading.Event()
        release2 = threading.Event()

        def fake_query2(port, task_id, headers):
            started2.set()
            release2.wait(timeout=2.0)
            return "failed", "导入失败 token=secret"

        with (
            patch.object(self.mgr, "_query_go_import_task_once", side_effect=fake_query2),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
        ):
            self.mgr._schedule_pending_go_import_followup()
            self.assertTrue(started2.wait(timeout=1.0))
            self.mgr.delete_account("a@example.test")
            self.mgr.upsert_account({"email": "a@example.test", "sync_gemini2api": True})
            release2.set()
            self._wait_followup()
        rec2 = ((self.mgr._find("a@example.test") or {}).get("gateway_sync") or {}).get("gemini2api")
        self.assertFalse(rec2)

        self._mark("a@example.test", "aistudio2api", "task-old2")
        self.mgr._remember_pending_go_import("aistudio2api", "a@example.test", "task-new")
        self.mgr._record_result(
            "a@example.test",
            "warn",
            "导入任务超时，结果未确认",
            target_outcomes={
                "aistudio2api": {"ok": False, "outcome": "unconfirmed", "message": "导入任务超时，结果未确认"}
            },
        )
        self.mgr._apply_go_import_followup_result(
            "aistudio2api",
            "a@example.test",
            "ok",
            "导入成功",
            task_id="task-old2",
            epoch=0,
        )
        rec3 = ((self.mgr._find("a@example.test") or {}).get("gateway_sync") or {}).get("aistudio2api") or {}
        self.assertEqual(rec3.get("status"), "unconfirmed")
        self.assertEqual(rec3.get("task_id"), "task-new")

    def test_unconfirmed_target_is_not_auto_healed(self) -> None:
        self._add("a@example.test")
        self.cache = {
            "aistudio2api": {
                "state": "err",
                "authoritative": True,
                "per_account": {
                    "a@example.test": {
                        "state": "err",
                        "label": "过期",
                        "reason": "expired",
                        "usable": False,
                    }
                },
            }
        }
        self._mark("a@example.test", "aistudio2api", "task-heal")
        self.assertFalse(self.mgr._target_still_needs_auto_heal("a@example.test", "aistudio2api"))
        called: list[str] = []
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("pending", "仍在执行")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "sync_account", side_effect=lambda *a, **k: called.append("sync") or (True, "ok")),
        ):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"aistudio2api": ["a@example.test"]},
            )
            time.sleep(0.2)
            self._wait_followup()
        self.assertEqual(called, [])

        self.mgr.upsert_account({"email": "a@example.test", "auto_heal": False})
        called.clear()
        with (
            patch.object(self.mgr, "_query_go_import_task_once", return_value=("pending", "仍在执行")),
            patch.object(self.mgr, "_go_gateway_auth_cookie", return_value=""),
            patch.object(self.mgr, "sync_account", side_effect=lambda *a, **k: called.append("sync") or (True, "ok")),
        ):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"aistudio2api": ["a@example.test"]},
            )
            time.sleep(0.15)
        self.assertEqual(called, [])

    def test_quota_zero_and_null_stay_distinct(self) -> None:
        self._add("a@example.test")
        self.cache = {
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
                        "quota_video": None,
                    }
                },
            }
        }
        gw = self._list_gw("a@example.test", "vids2api")
        self.assertEqual(gw["reason"], "quota_exhausted")
        self.assertTrue(gw["usable"])
        self.assertEqual(gw["quota_image"], 0)
        self.assertIsNone(gw["quota_video"])
        self.assertIsNone(gw["quota_speech"])
        self.assertFalse(gw["can_query_original"])
        self.assertFalse(gw["needs_manual_verify"])


if __name__ == "__main__":
    unittest.main()
