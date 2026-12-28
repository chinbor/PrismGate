# -*- coding: utf-8 -*-
"""隔离端到端：Google 多账号健康分类与续期调度。

全程使用临时目录和假账号，不连接本机生产管理器，不读取真实账号或浏览器资料，
不触发登录、同步或上游请求。
"""
from __future__ import annotations

import os
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from core import account_probe, account_sync


def _iso_offset(seconds: float) -> str:
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


class IsolatedGoogleAccountHealScheduleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_e2e_heal_")
        self.ws = Path(self.tmp.name)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=str(self.ws / "manager"),
            workspace_dir=str(self.ws),
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )
        for em in ("keep@example.test", "heal@example.test", "off@example.test"):
            self.mgr.upsert_account({"email": em, "auto_heal": True})
            acc = self.mgr._find(em)
            assert acc is not None
            pdir = os.path.join(self.mgr.profiles_root, acc["profile_dir"])
            os.makedirs(pdir, exist_ok=True)
            with open(os.path.join(pdir, "Local State"), "w", encoding="utf-8") as f:
                f.write("{}")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_probe_heal_schedule_skips_expiring_disabled_and_recovered_vids(self) -> None:
        f2_db = self.ws / "gateways" / "Flow2API" / "data" / "flow.db"
        fm_db = self.ws / "gateways" / "FlowMusic2API" / "data" / "flowmusic2api.db"
        vids_db = self.ws / "gateways" / "Vids2API" / "data" / "vids2api.db"
        f2_db.parent.mkdir(parents=True, exist_ok=True)
        fm_db.parent.mkdir(parents=True, exist_ok=True)
        vids_db.parent.mkdir(parents=True, exist_ok=True)

        conn = sqlite3.connect(f2_db)
        try:
            conn.execute(
                "CREATE TABLE tokens (email TEXT, is_active INTEGER, credits INTEGER, at TEXT, "
                "at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
            )
            conn.execute(
                "INSERT INTO tokens VALUES ('keep@example.test', 1, 10, 'tok', ?, 'success', '')",
                (_iso_offset(30),),
            )
            conn.execute(
                "INSERT INTO tokens VALUES ('heal@example.test', 1, 10, 'tok', ?, 'success', '')",
                (_iso_offset(-20),),
            )
            conn.execute(
                "INSERT INTO tokens VALUES ('off@example.test', 0, 10, 'tok', ?, 'success', '')",
                (_iso_offset(-20),),
            )
            conn.commit()
        finally:
            conn.close()

        conn = sqlite3.connect(fm_db)
        try:
            conn.execute(
                "CREATE TABLE accounts (email TEXT, subscription_tier TEXT, credits INTEGER, is_active INTEGER, "
                "at_expires TEXT, last_refresh_result TEXT, consecutive_error_count INTEGER)"
            )
            conn.execute(
                "INSERT INTO accounts VALUES ('keep@example.test', 'pro', 10, 1, ?, 'supabase_jwt_refresh_success', 0)",
                (_iso_offset(3600),),
            )
            conn.commit()
        finally:
            conn.close()

        conn = sqlite3.connect(vids_db)
        try:
            conn.execute(
                "CREATE TABLE accounts (email TEXT, is_active INTEGER, status TEXT, "
                "quota_image_available INTEGER, quota_video_available INTEGER, "
                "quota_speech_available INTEGER, last_error TEXT)"
            )
            conn.execute("INSERT INTO accounts VALUES ('heal@example.test', 1, 'session_error', 3, 3, 3, 'HTTP 401')")
            conn.execute("INSERT INTO accounts VALUES ('off@example.test', 0, 'disabled', 3, 3, 3, '')")
            conn.commit()
        finally:
            conn.close()

        now = time.time()
        f2 = account_probe._probe_flow2api(str(self.ws), now)
        fm = account_probe._probe_flowmusic2api(str(self.ws), now)
        vids = account_probe._probe_vids2api(str(self.ws))

        self.assertEqual(f2["per_account"]["keep@example.test"]["reason"], "expiring")
        self.assertNotIn("keep@example.test", f2["heal_emails"])
        self.assertEqual(f2["heal_emails"], ["heal@example.test"])
        self.assertTrue(fm["per_account"]["keep@example.test"]["healthy"])
        self.assertEqual(vids["heal_emails"], ["heal@example.test"])
        self.assertNotIn("off@example.test", vids["heal_emails"])

        done = threading.Event()
        calls: list[tuple[str, set[str]]] = []

        def fake_sync(em: str, is_auto_heal: bool = False, only_targets=None, **_kw):
            calls.append((em, set(only_targets or [])))
            done.set()
            return True, "ok"

        with patch.object(self.mgr, "sync_account", side_effect=fake_sync):
            self.mgr.trigger_auto_heal_if_needed(
                flow2api_bad=True,
                flowmusic_bad=True,
                bad_emails_by_service={
                    "flow2api": list(f2["bad_emails"]),
                    "vids2api": list(vids["bad_emails"]) + ["off@example.test"],
                },
            )
            self.assertTrue(done.wait(timeout=3.0))
            time.sleep(0.2)
        self.assertEqual(calls, [("heal@example.test", {"flow2api", "vids2api"})])

        # 排队后 Vids 已被原生保活恢复时，复查必须跳过
        conn = sqlite3.connect(vids_db)
        try:
            conn.execute("UPDATE accounts SET status = 'ready', last_error = '' WHERE email = 'heal@example.test'")
            conn.commit()
        finally:
            conn.close()
        self.assertFalse(self.mgr._target_still_needs_auto_heal("heal@example.test", "vids2api"))
        self.assertFalse(self.mgr._target_still_needs_auto_heal("off@example.test", "flow2api"))
        self.assertFalse(self.mgr._target_still_needs_auto_heal("keep@example.test", "flow2api"))
        self.assertTrue(self.mgr._target_still_needs_auto_heal("heal@example.test", "flow2api"))


if __name__ == "__main__":
    unittest.main()
