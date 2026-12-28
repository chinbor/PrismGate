# -*- coding: utf-8 -*-
"""隔离端到端：Flow2API / FlowMusic2API 健康探针与托管复查同口径。

全程使用临时目录和假账号，不连接本机生产管理器，不读取真实账号或浏览器资料，
不触发登录、同步或上游请求。
"""
from __future__ import annotations

import sqlite3
import tempfile
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from core import account_probe, account_sync


def _iso_offset(seconds: float) -> str:
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


class IsolatedAccountHealthStatusTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_e2e_health_")
        self.ws = Path(self.tmp.name)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=str(self.ws / "manager"),
            workspace_dir=str(self.ws),
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_probe_and_sync_agree_on_production_refresh_enums(self) -> None:
        f2_db = self.ws / "gateways" / "Flow2API" / "data" / "flow.db"
        fm_db = self.ws / "gateways" / "FlowMusic2API" / "data" / "flowmusic2api.db"
        f2_db.parent.mkdir(parents=True, exist_ok=True)
        fm_db.parent.mkdir(parents=True, exist_ok=True)

        conn = sqlite3.connect(f2_db)
        try:
            conn.execute(
                "CREATE TABLE tokens (email TEXT, is_active INTEGER, credits INTEGER, at TEXT, "
                "at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
            )
            conn.execute(
                "INSERT INTO tokens VALUES ('flow-ok@example.test', 1, 10, 'tok', ?, 'success', '')",
                (_iso_offset(3600),),
            )
            conn.execute(
                "INSERT INTO tokens VALUES ('flow-fake@example.test', 1, 10, 'tok', ?, 'cookie_protocol_flow_bearer_success', '')",
                (_iso_offset(3600),),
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
            for email, result in (
                ("fm-jwt@example.test", "supabase_jwt_refresh_success"),
                ("fm-cookie@example.test", "cookie_protocol_flow_bearer_success"),
                ("fm-pkce@example.test", "pkce_token_exchange_success"),
                ("fm-direct@example.test", "supabase_refresh_use_provider_token_directly"),
            ):
                conn.execute(
                    "INSERT INTO accounts VALUES (?, 'pro', 10, 1, ?, ?, 0)",
                    (email, _iso_offset(3600), result),
                )
            conn.execute(
                "INSERT INTO accounts VALUES ('fm-fake@example.test', 'pro', 10, 1, ?, 'totally_fake_success', 0)",
                (_iso_offset(3600),),
            )
            conn.execute(
                "INSERT INTO accounts VALUES ('fm-disabled@example.test', 'pro', 10, 0, ?, 'supabase_jwt_refresh_success', 0)",
                (_iso_offset(3600),),
            )
            conn.execute(
                "INSERT INTO accounts VALUES ('fm-expired@example.test', 'pro', 10, 1, ?, 'supabase_jwt_refresh_success', 0)",
                (_iso_offset(-30),),
            )
            conn.execute(
                "INSERT INTO accounts VALUES ('fm-streak@example.test', 'pro', 10, 1, ?, 'supabase_jwt_refresh_success', 3)",
                (_iso_offset(3600),),
            )
            conn.commit()
        finally:
            conn.close()

        now = time.time()
        f2_probe = account_probe._probe_flow2api(str(self.ws), now)
        fm_probe = account_probe._probe_flowmusic2api(str(self.ws), now)

        self.assertTrue(f2_probe["per_account"]["flow-ok@example.test"]["healthy"])
        self.assertTrue(self.mgr._is_flow2api_account_healthy("flow-ok@example.test"))
        self.assertFalse(f2_probe["per_account"]["flow-fake@example.test"]["healthy"])
        self.assertFalse(self.mgr._is_flow2api_account_healthy("flow-fake@example.test"))

        for email in (
            "fm-jwt@example.test",
            "fm-cookie@example.test",
            "fm-pkce@example.test",
            "fm-direct@example.test",
        ):
            self.assertTrue(fm_probe["per_account"][email]["healthy"], email)
            self.assertTrue(self.mgr._is_flowmusic_account_healthy(email), email)

        self.assertEqual(fm_probe["per_account"]["fm-fake@example.test"]["reason"], "refresh_failed")
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fm-fake@example.test"))
        self.assertEqual(fm_probe["per_account"]["fm-disabled@example.test"]["reason"], "inactive")
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fm-disabled@example.test"))
        self.assertEqual(fm_probe["per_account"]["fm-expired@example.test"]["reason"], "expired")
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fm-expired@example.test"))
        self.assertEqual(fm_probe["per_account"]["fm-streak@example.test"]["reason"], "consecutive_errors")
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fm-streak@example.test"))


if __name__ == "__main__":
    unittest.main()
