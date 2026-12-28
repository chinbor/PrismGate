# -*- coding: utf-8 -*-
"""独立离线单元测试：统一模型可用数/自动路由/预览，以及 Google、Grok Web/Build、Muse 三系健康一致性。

全程使用临时目录与内存 mock，不读取/修改真实账号配置、不触发真实上游、不重启任何客户端。
"""
from __future__ import annotations

import io
import json
import os
import sqlite3
import tempfile
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch

from core import account_probe, account_sync, grok_accounts, grok_adapter, grok_admin_http, grok_auto_heal, model_catalog, model_health, v1_gateway


def _iso_offset(seconds: float) -> str:
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


class RoutingAvailabilityConsistencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_route_test_")
        self.ws = Path(self.tmp.name)
        account_probe.invalidate_tier_capabilities_cache()
        v1_gateway.reset_stats()
        v1_gateway.invalidate_model_index()
        self.health_patch = patch.object(model_health, "PATH", str(self.ws / "health.json"))
        self.lc_patch = patch.object(model_health, "LIFECYCLE_PATH", str(self.ws / "lifecycle.json"))
        self.ws_patch = patch.object(v1_gateway.gm_config, "WORKSPACE_DIR", str(self.ws))
        self.health_patch.start()
        self.lc_patch.start()
        self.ws_patch.start()

    def tearDown(self) -> None:
        self.ws_patch.stop()
        self.lc_patch.stop()
        self.health_patch.stop()
        account_probe.invalidate_tier_capabilities_cache()
        v1_gateway.reset_stats()
        v1_gateway.invalidate_model_index()
        self.tmp.cleanup()

    def _write_vids_db(self, rows: list[tuple]) -> Path:
        db = self.ws / "gateways" / "Vids2API" / "data" / "vids2api.db"
        db.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(db)
        try:
            conn.execute("DROP TABLE IF EXISTS accounts")
            conn.execute(
                "CREATE TABLE accounts (email TEXT, is_active INTEGER, status TEXT, "
                "quota_image_available INTEGER, quota_video_available INTEGER, "
                "quota_speech_available INTEGER, last_error TEXT)"
            )
            conn.executemany("INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
            conn.commit()
        finally:
            conn.close()
        return db

    def test_vids2api_zero_available_excluded_from_auto_video_best_and_preview_and_reenters_on_recovery(self) -> None:
        # 复现实测问题：vids2api 4 个账号全部失效/初始化中（0/4 需登录），即使历史测过 passed 也不得在 auto/video-best 排第一
        self._write_vids_db([
            ("u1@gmail.com", 1, "session_error", 10, 100, 100, "HTTP 401"),
            ("u2@gmail.com", 1, "session_error", 10, 100, 100, "HTTP 401"),
            ("u3@gmail.com", 1, "starting", 10, 100, 100, ""),
            ("u4@gmail.com", 0, "disabled", 10, 100, 100, ""),
        ])
        probe = account_probe._probe_vids2api(str(self.ws))
        self.assertEqual(probe["state"], "err")
        self.assertEqual(probe["active"], 0)
        self.assertEqual(probe["total"], 4)
        self.assertIn("0/4", probe["summary"])

        # 伪造历史健康记录：让 vids2api/vids-video 的 health rank 优于 muse-video-2.0
        (self.ws / "health.json").write_text(
            json.dumps({
                "vids2api/vids-video": {
                    "auto:prompt": {
                        "status": "passed",
                        "checked_at": datetime.now(UTC).isoformat(),
                        "scope": "auto:prompt",
                        "message": "ok",
                    }
                }
            }),
            encoding="utf-8",
        )

        services = [
            {"id": "vids2api", "name": "Vids2API", "port": 8687},
            {"id": "muse2api", "name": "Muse2API", "port": 18610},
        ]

        def fake_listing(service_id, _services, _get_key, force_refresh=False):
            if service_id == "vids2api":
                models = [
                    model_catalog.classify_model_meta("vids2api", "vids-video", "Vids video"),
                    model_catalog.classify_model_meta("vids2api", "vids-image", "Vids image"),
                ]
            else:
                models = [model_catalog.classify_model_meta("muse2api", "muse-video-2.0", "Muse video 2.0")]
            return {"ok": True, "models": models, "counts": {"all": len(models)}}

        def fake_http_get(port, path, headers=None, timeout=1.5):
            if port == 18610 and path == "/admin/status":
                return {
                    "accounts": [
                        {
                            "id": "m1",
                            "label": "muse-1",
                            "enabled": True,
                            "ok": True,
                            "essential_ok": True,
                            "cookie_count": 5,
                            "expires_at": int(time.time()) + 10 * 86400,
                        }
                    ]
                }
            raise RuntimeError("offline")

        with (
            patch.object(account_probe, "_http_get_json", side_effect=fake_http_get),
            patch.object(model_catalog, "list_service_models", side_effect=fake_listing),
            patch.object(grok_adapter, "is_configured", return_value=False),
            patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}),
        ):
            caps = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "k")
            self.assertEqual(caps["vids2api"]["account_count"], 0)
            self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-video", caps["vids2api"], category="video"), 0)

            # 1) /v1/models 正确显示 0 可用，且 auto/video-best.targets 排除 vids2api/vids-video
            agg = v1_gateway.aggregate_models(services, lambda _: "k")
            by_id = {m["id"]: m for m in agg["data"]}
            self.assertEqual(by_id["vids-video"]["available_accounts"], 0)
            self.assertIn("auto/video-best", by_id)
            self.assertNotIn("vids2api/vids-video", by_id["auto/video-best"]["targets"])
            self.assertIn("muse-video-2.0", by_id["auto/video-best"]["targets"])

            # 2) 实际自动路由与预览均排除 0 可用的 vids2api/vids-video
            rt = {"vids2api": {"running": True}, "muse2api": {"running": True}}
            cands = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "k", runtime_cache=rt)
            self.assertEqual([(s, m) for s, m, _ in cands], [("muse2api", "muse-video-2.0")])

            preview = v1_gateway.explain_model_route("auto/video-best", services, lambda _: "k", runtime_cache=rt)
            self.assertEqual((preview["selected"]["service"], preview["selected"]["model"]), ("muse2api", "muse-video-2.0"))
            self.assertTrue(any(e["service"] == "vids2api" and e["exclude_reason"] == "zero_accounts" for e in preview["excluded_candidates"]))
            self.assertIn("排除 1 个无可用账号节点", preview["reason"])

            # 3) 显式路由不受影响
            explicit = v1_gateway.resolve_model_candidates("vids2api/vids-video", services, lambda _: "k", runtime_cache=rt)
            self.assertEqual((explicit[0][0], explicit[0][1]), ("vids2api", "vids-video"))
            explicit_preview = v1_gateway.explain_model_route("vids2api/vids-video", services, lambda _: "k", runtime_cache=rt)
            self.assertEqual(explicit_preview["selected"]["service"], "vids2api")
            self.assertEqual(explicit_preview["selected"]["available_accounts"], 0)

            # 4) 账号恢复后自动重入 /v1/models、路由与预览
            self._write_vids_db([
                ("u1@gmail.com", 1, "ready", 10, 100, 100, ""),
                ("u2@gmail.com", 1, "session_error", 10, 100, 100, "HTTP 401"),
            ])
            account_probe.invalidate_tier_capabilities_cache()
            agg_after = v1_gateway.aggregate_models(services, lambda _: "k")
            by_id_after = {m["id"]: m for m in agg_after["data"]}
            self.assertEqual(by_id_after["vids-video"]["available_accounts"], 1)
            self.assertIn("vids2api/vids-video", by_id_after["auto/video-best"]["targets"])

            cands_after = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "k", runtime_cache=rt)
            self.assertIn(("vids2api", "vids-video"), [(s, m) for s, m, _ in cands_after])
            self.assertEqual((cands_after[0][0], cands_after[0][1]), ("vids2api", "vids-video"))

    def test_auto_route_preserves_unknown_or_accountless_gateways_and_503_when_all_zero(self) -> None:
        services = [
            {"id": "vids2api", "name": "Vids2API", "port": 8687},
            {"id": "custom_gw", "name": "Custom Accountless GW", "port": 19999},
        ]

        def fake_listing(service_id, _services, _get_key, force_refresh=False):
            if service_id == "vids2api":
                models = [model_catalog.classify_model_meta("vids2api", "vids-video", "Vids video")]
            else:
                models = [model_catalog.classify_model_meta("custom_gw", "muse-video-2.0", "Accountless video")]
            return {"ok": True, "models": models, "counts": {"all": len(models)}}

        with patch.object(model_catalog, "list_service_models", side_effect=fake_listing):
            # vids2api 明确 0 可用，custom_gw 无账号池数据（None）-> 保留 custom_gw
            caps_mixed = {"vids2api": {"account_count": 0, "quota_account_counts": {"video": 0}}}
            cands = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "", tier_caps=caps_mixed)
            self.assertEqual([(s, m) for s, m, _ in cands], [("custom_gw", "muse-video-2.0")])
            preview = v1_gateway.explain_model_route("auto/video-best", services, lambda _: "", tier_caps=caps_mixed)
            self.assertEqual(preview["selected"]["service"], "custom_gw")
            self.assertIsNone(preview["selected"]["available_accounts"])

            # 全部明确 0 可用 -> 抛出 503
            caps_all_zero = {
                "vids2api": {"account_count": 0, "quota_account_counts": {"video": 0}},
                "custom_gw": {"account_count": 0},
            }
            with self.assertRaises(v1_gateway.V1Error) as ctx1:
                v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "", tier_caps=caps_all_zero)
            self.assertEqual(ctx1.exception.status, 503)

            with self.assertRaises(v1_gateway.V1Error) as ctx2:
                v1_gateway.explain_model_route("auto/video-best", services, lambda _: "", tier_caps=caps_all_zero)
            self.assertEqual(ctx2.exception.status, 503)

    def test_multi_gateway_bare_model_excludes_zero_account_gateway_and_explicit_still_works(self) -> None:
        services = [
            {"id": "aistudio2api", "name": "AIStudio2API", "port": 2048},
            {"id": "muse2api", "name": "Muse2API", "port": 18610},
        ]

        def fake_listing(service_id, _services, _get_key, force_refresh=False):
            models = [model_catalog.classify_model_meta(service_id, "gemini-3.5-flash-lite", "shared")]
            return {"ok": True, "models": models, "counts": {"all": 1}}

        with patch.object(model_catalog, "list_service_models", side_effect=fake_listing):
            caps = {"aistudio2api": {"account_count": 0}, "muse2api": {"account_count": 2}}
            cands = v1_gateway.resolve_model_candidates("gemini-3.5-flash-lite", services, lambda _: "", tier_caps=caps)
            self.assertEqual([(s, m) for s, m, _ in cands], [("muse2api", "gemini-3.5-flash-lite")])

            caps_zero = {"aistudio2api": {"account_count": 0}, "muse2api": {"account_count": 0}}
            with self.assertRaises(v1_gateway.V1Error) as ctx:
                v1_gateway.resolve_model_candidates("gemini-3.5-flash-lite", services, lambda _: "", tier_caps=caps_zero)
            self.assertEqual(ctx.exception.status, 503)

            # 显式路由仍直达
            exp = v1_gateway.resolve_model_candidates("aistudio2api/gemini-3.5-flash-lite", services, lambda _: "", tier_caps=caps_zero)
            self.assertEqual((exp[0][0], exp[0][1]), ("aistudio2api", "gemini-3.5-flash-lite"))

    def test_all_zero_gateways_report_explicit_zero_not_missing(self) -> None:
        # Flow2API 全过期
        fdb = self.ws / "gateways" / "Flow2API" / "data" / "flow.db"
        fdb.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(fdb)
        conn.execute(
            "CREATE TABLE tokens (email TEXT, user_paygate_tier TEXT, credits INTEGER, is_active INTEGER, "
            "at TEXT, at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
        )
        conn.execute("INSERT INTO tokens VALUES ('a@g.com', 'PAYGATE_TIER_ONE', 100, 1, 'tok', ?, 'ok', '')", (_iso_offset(-300),))
        conn.commit()
        conn.close()

        # FlowMusic2API 全过期
        fmdb = self.ws / "gateways" / "FlowMusic2API" / "data" / "flowmusic2api.db"
        fmdb.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(fmdb)
        conn.execute(
            "CREATE TABLE accounts (email TEXT, subscription_tier TEXT, credits INTEGER, is_active INTEGER, "
            "at_expires TEXT, last_refresh_result TEXT, consecutive_error_count INTEGER)"
        )
        conn.execute(
            "INSERT INTO accounts VALUES ('a@g.com', 'pro', 50, 1, ?, 'supabase_jwt_refresh_success', 0)",
            (_iso_offset(-120),),
        )
        conn.commit()
        conn.close()

        # Vids2API 全失效
        self._write_vids_db([("a@g.com", 1, "session_error", 5, 5, 5, "401")])

        def fake_http(port, path, headers=None, timeout=1.5):
            if port == 2048:
                return {"accounts": [{"label": "a@g.com", "enabled": True, "state": "reauth"}]}
            if port == 8007:
                return {"accounts": [{"email": "a@g.com", "enabled": False, "state": "ready"}]}
            if port == 18610:
                return {"accounts": [{"id": "m1", "label": "m1", "enabled": True, "ok": False}]}
            raise RuntimeError("unexpected")

        with (
            patch.object(account_probe, "_http_get_json", side_effect=fake_http),
            patch.object(grok_adapter, "is_configured", return_value=False),
            patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}),
        ):
            caps = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "k")

        for sid in ("aistudio2api", "gemini2api", "flow2api", "flowmusic2api", "vids2api", "muse2api"):
            self.assertIn(sid, caps, f"{sid} must report explicit 0 instead of being omitted")
            self.assertEqual(caps[sid]["account_count"], 0, f"{sid} account_count must be 0")

    def test_vids2api_strict_ready_contract_rejects_active_and_ok_until_ready(self) -> None:
        # Vids2API 原生选号仅认 is_active=1 且 status='ready'；'active'/'ok'/'starting' 均不可用
        self._write_vids_db([
            ("a1@gmail.com", 1, "active", 20, 100, 100, ""),
            ("a2@gmail.com", 1, "ok", 20, 100, 100, ""),
            ("a3@gmail.com", 1, "starting", 20, 100, 100, ""),
            ("a4@gmail.com", 0, "ready", 20, 100, 100, ""),
        ])
        probe = account_probe._probe_vids2api(str(self.ws))
        self.assertEqual(probe["state"], "err")
        self.assertEqual(probe["active"], 0)
        self.assertEqual(probe["total"], 4)
        self.assertEqual(probe["per_account"]["a1@gmail.com"]["state"], "err")
        self.assertEqual(probe["per_account"]["a2@gmail.com"]["state"], "err")
        self.assertEqual(probe["per_account"]["a3@gmail.com"]["state"], "warn")
        self.assertEqual(probe["per_account"]["a4@gmail.com"]["state"], "err")

        mgr = account_sync.AccountSyncManager(
            manager_dir=str(self.ws / "mgr_vids"),
            workspace_dir=str(self.ws),
            default_proxy_url="",
            admin_token_getter=lambda _: "tok",
        )
        self.assertFalse(mgr._is_vids2api_account_healthy("a1@gmail.com"))
        self.assertFalse(mgr._is_vids2api_account_healthy("a2@gmail.com"))
        self.assertFalse(mgr._is_vids2api_account_healthy("a4@gmail.com"))

        services = [
            {"id": "vids2api", "name": "Vids2API", "port": 8687},
            {"id": "custom_gw", "name": "Fallback", "port": 19999},
        ]

        def fake_listing(service_id, _services, _get_key, force_refresh=False):
            if service_id == "vids2api":
                models = [model_catalog.classify_model_meta("vids2api", "vids-video", "Vids video")]
            else:
                models = [model_catalog.classify_model_meta("custom_gw", "muse-video-2.0", "Fallback video")]
            return {"ok": True, "models": models, "counts": {"all": 1}}

        with (
            patch.object(account_probe, "_http_get_json", side_effect=RuntimeError("offline")),
            patch.object(model_catalog, "list_service_models", side_effect=fake_listing),
            patch.object(grok_adapter, "is_configured", return_value=False),
            patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}),
        ):
            caps = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "")
            self.assertEqual(caps["vids2api"]["account_count"], 0)
            self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-video", caps["vids2api"], category="video"), 0)
            cands = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "")
            self.assertEqual([(s, m) for s, m, _ in cands], [("custom_gw", "muse-video-2.0")])

            # 恢复为 status='ready' 且 is_active=1 后，探针、托管健康、能力统计与自动路由同步恢复
            self._write_vids_db([
                ("a1@gmail.com", 1, "ready", 20, 100, 100, ""),
                ("a2@gmail.com", 1, "ok", 20, 100, 100, ""),
            ])
            account_probe.invalidate_tier_capabilities_cache()
            probe_after = account_probe._probe_vids2api(str(self.ws))
            self.assertEqual(probe_after["state"], "warn")
            self.assertEqual(probe_after["active"], 1)
            self.assertEqual(probe_after["per_account"]["a1@gmail.com"]["state"], "ok")
            self.assertEqual(probe_after["per_account"]["a2@gmail.com"]["state"], "err")
            self.assertTrue(mgr._is_vids2api_account_healthy("a1@gmail.com"))
            self.assertFalse(mgr._is_vids2api_account_healthy("a2@gmail.com"))

            caps_after = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "")
            self.assertEqual(caps_after["vids2api"]["account_count"], 1)
            self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-video", caps_after["vids2api"], category="video"), 1)
            cands_after = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: "")
            self.assertIn(("vids2api", "vids-video"), [(s, m) for s, m, _ in cands_after])


class GoogleAccountHealthAndSyncConsistencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_google_health_")
        self.ws = Path(self.tmp.name)
        self.mgr_dir = self.ws / "manager"
        self.mgr_dir.mkdir(parents=True, exist_ok=True)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=str(self.mgr_dir),
            workspace_dir=str(self.ws),
            default_proxy_url="",
            admin_token_getter=lambda _: "tok",
        )
        self.mgr.upsert_account({"email": "a@gmail.com"})
        self.mgr.upsert_account({"email": "b@gmail.com"})

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_build_live_gateways_never_copies_aggregate_state_when_per_account_empty(self) -> None:
        acc_a = self.mgr._find("a@gmail.com")
        assert acc_a is not None
        acc_cache = {
            "aistudio2api": {"state": "ok", "summary": "2/2 正常", "per_account": {}},
            "gemini2api": {"state": "warn", "summary": "1/2 含异常", "per_account": {}},
            "flow2api": {"state": "ok", "summary": "1/1 正常", "per_account": {"a@gmail.com": {"state": "ok", "label": "AT剩40m"}}},
            "flowmusic2api": {"state": "offline", "summary": "未运行"},
            "vids2api": {"state": "warn", "summary": "0 个账号", "total": 0, "per_account": {}, "authoritative": True},
        }
        gws, live_status = self.mgr._build_live_gateways("a@gmail.com", acc_a, acc_cache)
        # per_account 为空时绝不继承整体 ok/warn
        self.assertEqual(gws["aistudio2api"]["state"], "unknown")
        self.assertEqual(gws["aistudio2api"]["health_source"], "aggregate_only")
        self.assertIsNone(gws["aistudio2api"]["healthy"])
        self.assertEqual(gws["gemini2api"]["state"], "unknown")
        self.assertEqual(gws["gemini2api"]["health_source"], "aggregate_only")
        # 权威空池记为 missing
        self.assertEqual(gws["vids2api"]["state"], "missing")
        # 有单账号记录的保持准确
        self.assertEqual(gws["flow2api"]["state"], "ok")
        self.assertTrue(gws["flow2api"]["healthy"])
        self.assertEqual(gws["flowmusic2api"]["state"], "offline")
        # 存在 missing -> live_status 为 warn，而不是 ok
        self.assertEqual(live_status, "warn")

        # 只有 ok 和 unknown 时，live_status 必须降为 unknown，绝不能为 ok
        acc_cache["vids2api"] = {"state": "ok", "per_account": {"a@gmail.com": {"state": "ok", "label": "正常"}}}
        _, live_with_unknown = self.mgr._build_live_gateways("a@gmail.com", acc_a, acc_cache)
        self.assertEqual(live_with_unknown, "unknown")

    def test_distinguishes_historical_skipped_healthy_from_current_unhealthy(self) -> None:
        # 写入历史动作：上次同步健康跳过
        self.mgr._record_result(
            "a@gmail.com",
            "ok",
            "全部健康跳过",
            target_outcomes={
                "flow2api": {"ok": True, "outcome": "skipped_healthy", "message": "Flow2API: 后台协议保活正常"},
                "flowmusic2api": {"ok": True, "outcome": "skipped_healthy", "message": "FlowMusic2API: 后台协议保活正常"},
            },
        )
        # 现在实时健康变为 flow2api warn、flowmusic2api err
        acc_a = self.mgr._find("a@gmail.com")
        assert acc_a is not None
        acc_cache = {
            "aistudio2api": {"state": "ok", "per_account": {"a@gmail.com": {"state": "ok", "label": "剩30天"}}},
            "gemini2api": {"state": "ok", "per_account": {"a@gmail.com": {"state": "ok", "label": "剩30天"}}},
            "flow2api": {"state": "warn", "per_account": {"a@gmail.com": {"state": "warn", "label": "续期异常"}}},
            "flowmusic2api": {"state": "err", "per_account": {"a@gmail.com": {"state": "err", "label": "AT已过期"}}},
            "vids2api": {"state": "ok", "per_account": {"a@gmail.com": {"state": "ok", "label": "正常"}}},
        }
        gws, live_status = self.mgr._build_live_gateways("a@gmail.com", acc_a, acc_cache)
        self.assertEqual(live_status, "err")
        self.assertEqual(gws["flow2api"]["health_state"], "warn")
        self.assertFalse(gws["flow2api"]["healthy"])
        self.assertTrue(gws["flow2api"]["needs_action"])
        self.assertEqual(gws["flow2api"]["last_action_outcome"], "skipped_healthy")
        self.assertTrue(gws["flow2api"]["last_action_stale"])

        self.assertEqual(gws["flowmusic2api"]["health_state"], "err")
        self.assertFalse(gws["flowmusic2api"]["healthy"])
        self.assertTrue(gws["flowmusic2api"]["needs_action"])
        self.assertTrue(gws["flowmusic2api"]["last_action_stale"])

        # 健康端不标记 stale
        self.assertFalse(gws["aistudio2api"]["last_action_stale"])
        self.assertTrue(gws["aistudio2api"]["healthy"])

    def test_skip_conditions_reject_stale_cache_unattributed_warn_and_substring_traps(self) -> None:
        now = time.time()
        # 1) 缓存陈旧（超过 30 秒）不能健康跳过
        self.mgr.account_cache_getter = lambda: {
            "aistudio2api": {
                "state": "ok",
                "checked_at": now - 120.0,
                "authoritative": True,
                "per_account": {"a@gmail.com": {"state": "ok", "label": "剩300天"}},
            }
        }
        self.assertFalse(self.mgr._is_cached_gateway_account_healthy("aistudio2api", "a@gmail.com"))

        # 2) authoritative=False 不能健康跳过
        self.mgr.account_cache_getter = lambda: {
            "aistudio2api": {
                "state": "warn",
                "checked_at": now,
                "authoritative": False,
                "per_account": {"a@gmail.com": {"state": "ok", "label": "剩300天"}},
            }
        }
        self.assertFalse(self.mgr._is_cached_gateway_account_healthy("aistudio2api", "a@gmail.com"))

        # 3) 网关整体 warn 但无具体异常归属时，不能把单个账号健康跳过
        self.mgr.account_cache_getter = lambda: {
            "gemini2api": {
                "state": "warn",
                "checked_at": now,
                "authoritative": True,
                "per_account": {"a@gmail.com": {"state": "ok", "label": "剩300天"}},
            }
        }
        self.assertFalse(self.mgr._is_cached_gateway_account_healthy("gemini2api", "a@gmail.com"))

        # 4) 网关整体 warn 但明确归属到 b@gmail.com 时，健康的 a@gmail.com 可正常跳过，b@gmail.com 不可跳过
        self.mgr.account_cache_getter = lambda: {
            "gemini2api": {
                "state": "warn",
                "checked_at": now,
                "authoritative": True,
                "per_account": {
                    "a@gmail.com": {"state": "ok", "label": "剩300天"},
                    "b@gmail.com": {"state": "err", "label": "需重新登录"},
                },
            }
        }
        self.assertTrue(self.mgr._is_cached_gateway_account_healthy("gemini2api", "a@gmail.com"))
        self.assertFalse(self.mgr._is_cached_gateway_account_healthy("gemini2api", "b@gmail.com"))

        # 5) Flow2API / FlowMusic2API 拒绝 "unsuccessful" / "success: false" 子串欺骗与未知过期时间
        fdb = self.ws / "gateways" / "Flow2API" / "data" / "flow.db"
        fdb.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(fdb)
        conn.execute(
            "CREATE TABLE tokens (email TEXT, is_active INTEGER, credits INTEGER, at TEXT, "
            "at_expires TEXT, last_st_refresh_result TEXT, ban_reason TEXT)"
        )
        conn.execute("INSERT INTO tokens VALUES ('unsucc@g.com', 1, 100, 'tok', ?, 'unsuccessful', '')", (_iso_offset(3600),))
        conn.execute("INSERT INTO tokens VALUES ('sfalse@g.com', 1, 100, 'tok', ?, 'success: false', '')", (_iso_offset(3600),))
        conn.execute("INSERT INTO tokens VALUES ('noexp@g.com', 1, 100, 'tok', '', 'success', '')")
        conn.execute("INSERT INTO tokens VALUES ('ok@g.com', 1, 100, 'tok', ?, 'success', '')", (_iso_offset(3600),))
        conn.commit()
        conn.close()

        self.assertFalse(self.mgr._is_flow2api_account_healthy("unsucc@g.com"))
        self.assertFalse(self.mgr._is_flow2api_account_healthy("sfalse@g.com"))
        self.assertFalse(self.mgr._is_flow2api_account_healthy("noexp@g.com"))
        self.assertTrue(self.mgr._is_flow2api_account_healthy("ok@g.com"))

        f2_probe = account_probe._probe_flow2api(str(self.ws), time.time())
        self.assertEqual(f2_probe["state"], "warn")
        self.assertEqual(f2_probe["per_account"]["unsucc@g.com"]["state"], "warn")
        self.assertEqual(f2_probe["per_account"]["sfalse@g.com"]["state"], "warn")
        self.assertEqual(f2_probe["per_account"]["noexp@g.com"]["state"], "warn")
        self.assertEqual(f2_probe["per_account"]["ok@g.com"]["state"], "ok")

        fmdb = self.ws / "gateways" / "FlowMusic2API" / "data" / "flowmusic2api.db"
        fmdb.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(fmdb)
        conn.execute(
            "CREATE TABLE accounts (email TEXT, subscription_tier TEXT, credits INTEGER, is_active INTEGER, "
            "at_expires TEXT, last_refresh_result TEXT, consecutive_error_count INTEGER)"
        )
        conn.execute(
            "INSERT INTO accounts VALUES ('fmok@g.com', 'pro', 50, 1, ?, 'supabase_jwt_refresh_success', 0)",
            (_iso_offset(3600),),
        )
        conn.execute(
            "INSERT INTO accounts VALUES ('fmfake@g.com', 'pro', 50, 1, ?, 'totally_fake_success', 0)",
            (_iso_offset(3600),),
        )
        conn.execute(
            "INSERT INTO accounts VALUES ('fmexp@g.com', 'pro', 50, 1, ?, 'supabase_jwt_refresh_success', 4)",
            (_iso_offset(-30),),
        )
        conn.commit()
        conn.close()

        self.assertTrue(self.mgr._is_flowmusic_account_healthy("fmok@g.com"))
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fmfake@g.com"))
        self.assertFalse(self.mgr._is_flowmusic_account_healthy("fmexp@g.com"))
        fm_probe = account_probe._probe_flowmusic2api(str(self.ws), time.time())
        self.assertEqual(fm_probe["per_account"]["fmok@g.com"]["state"], "ok")
        self.assertEqual(fm_probe["per_account"]["fmfake@g.com"]["reason"], "refresh_failed")
        self.assertEqual(fm_probe["per_account"]["fmexp@g.com"]["reason"], "expired")

    def test_gemini_and_aistudio_probes_do_not_fake_ok_on_api_failure_or_cross_account_days(self) -> None:
        # Gemini2API: 两个账号，只有 b 的目录有 1 天 cookie，a 的目录没有 -> 绝不能拿 b 的 min_days 污染 a
        b_dir = self.ws / "gateways" / "Gemini2API" / "auth" / "b@gmail.com"
        b_dir.mkdir(parents=True, exist_ok=True)
        (b_dir / "storage-state.json").write_text(
            json.dumps({"cookies": [{"name": "SID", "expires": time.time() + 1.5 * 86400}]}),
            encoding="utf-8",
        )

        def fake_gem_ok(port, path, timeout=2.0):
            if path == "/readyz":
                return {"available": 2, "accounts": 2}
            if path == "/api/accounts":
                return {"accounts": [
                    {"email": "a@gmail.com", "enabled": True, "state": "ready"},
                    {"email": "b@gmail.com", "enabled": True, "state": "ready"},
                ]}
            raise RuntimeError("err")

        with patch.object(account_probe, "_http_get_json", side_effect=fake_gem_ok):
            res = account_probe._probe_gemini2api(str(self.ws))
        self.assertEqual(res["per_account"]["a@gmail.com"]["state"], "ok")
        self.assertEqual(res["per_account"]["b@gmail.com"]["state"], "warn")

        # Gemini2API: /readyz 和 /api/accounts 全部失败，但日志里有邮箱 -> 绝不能伪造 ok
        log_file = self.ws / "gateways" / "Gemini2API" / "service.stderr.log"
        log_file.write_text("启动成功 邮箱=a@gmail.com\n", encoding="utf-8")
        with patch.object(account_probe, "_http_get_json", side_effect=RuntimeError("down")):
            res_down = account_probe._probe_gemini2api(str(self.ws))
        self.assertEqual(res_down["state"], "warn")
        self.assertFalse(res_down["authoritative"])
        self.assertEqual(res_down["per_account"]["a@gmail.com"]["state"], "unknown")

        # AIStudio2API: /api/accounts 不可达，即使本地有 300 天 Cookie 也绝不标 ok
        ai_dir = self.ws / "gateways" / "AIStudio2API" / "auth" / "a@gmail.com"
        ai_dir.mkdir(parents=True, exist_ok=True)
        (ai_dir / "storage-state.json").write_text(
            json.dumps({"cookies": [{"name": "SID", "expires": time.time() + 300 * 86400}]}),
            encoding="utf-8",
        )
        with patch.object(account_probe, "_http_get_json", side_effect=RuntimeError("down")):
            ai_res = account_probe._probe_aistudio2api(str(self.ws), time.time())
        self.assertEqual(ai_res["state"], "warn")
        self.assertFalse(ai_res["authoritative"])
        self.assertEqual(ai_res["per_account"]["a@gmail.com"]["state"], "unknown")


class GrokChannelAndHealConsistencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_grok_health_")
        self.ws = Path(self.tmp.name)
        self.old_profiles = os.environ.get("PRISMGATE_GROK_PROFILES")
        os.environ["PRISMGATE_GROK_PROFILES"] = str(self.ws / "web-profiles")

    def tearDown(self) -> None:
        if self.old_profiles is None:
            os.environ.pop("PRISMGATE_GROK_PROFILES", None)
        else:
            os.environ["PRISMGATE_GROK_PROFILES"] = self.old_profiles
        self.tmp.cleanup()

    def test_group_accounts_preserves_independent_web_and_build_states(self) -> None:
        raw = [
            # 1) Web 正常 + Build 过期
            grok_accounts._public_account({
                "id": "10", "provider": "grok_web", "email": "pair1@example.com",
                "enabled": True, "authStatus": "active",
                "linkedAccounts": [{"id": "11", "provider": "grok_build"}],
            }),
            grok_accounts._public_account({
                "id": "11", "provider": "grok_build", "email": "pair1@example.com",
                "enabled": True, "authStatus": "reauthRequired",
                "linkedAccounts": [{"id": "10", "provider": "grok_web"}],
            }),
            # 2) Web 过期 + Build 正常
            grok_accounts._public_account({
                "id": "20", "provider": "grok_web", "email": "pair2@example.com",
                "enabled": True, "authStatus": "expired",
                "linkedAccounts": [{"id": "21", "provider": "grok_build"}],
            }),
            grok_accounts._public_account({
                "id": "21", "provider": "grok_build", "email": "pair2@example.com",
                "enabled": True, "authStatus": "active",
                "linkedAccounts": [{"id": "20", "provider": "grok_web"}],
            }),
            # 3) Web 启用 + Build 停用
            grok_accounts._public_account({
                "id": "30", "provider": "grok_web", "email": "pair3@example.com",
                "enabled": True, "authStatus": "active",
                "linkedAccounts": [{"id": "31", "provider": "grok_build"}],
            }),
            grok_accounts._public_account({
                "id": "31", "provider": "grok_build", "email": "pair3@example.com",
                "enabled": False, "authStatus": "active",
                "linkedAccounts": [{"id": "30", "provider": "grok_web"}],
            }),
            # 4) 未知状态（authStatus 为空）绝不判 ready
            grok_accounts._public_account({
                "id": "40", "provider": "grok_web", "email": "unknown@example.com",
                "enabled": True, "authStatus": "",
            }),
        ]
        grouped = grok_accounts._group_accounts([r for r in raw if r is not None])
        by_id = {g["id"]: g for g in grouped}

        p1 = by_id["10"]
        self.assertTrue(p1["web_ready"])
        self.assertEqual(p1["web_status"], "ok")
        self.assertFalse(p1["web_needs_reauth"])
        self.assertFalse(p1["build_ready"])
        self.assertEqual(p1["build_status"], "expired")
        self.assertTrue(p1["build_needs_reauth"])
        self.assertFalse(p1["needs_reauth"])
        self.assertEqual(p1["status"], "warn")

        p2 = by_id["20"]
        self.assertFalse(p2["web_ready"])
        self.assertEqual(p2["web_status"], "expired")
        self.assertTrue(p2["web_needs_reauth"])
        self.assertTrue(p2["build_ready"])
        self.assertEqual(p2["build_status"], "ok")
        self.assertFalse(p2["build_needs_reauth"])

        p3 = by_id["30"]
        self.assertTrue(p3["enabled"])
        self.assertTrue(p3["web_enabled"])
        self.assertTrue(p3["web_ready"])
        self.assertFalse(p3["build_enabled"])
        self.assertFalse(p3["build_ready"])

        p4 = by_id["40"]
        self.assertEqual(p4["status"], "unknown")
        self.assertEqual(p4["web_status"], "unknown")
        self.assertFalse(p4["web_ready"])

    def test_grok_enrich_applies_per_channel_cooldown_and_heal_history(self) -> None:
        db = self.ws / "backend.db"
        conn = sqlite3.connect(db)
        conn.executescript(
            """
            CREATE TABLE provider_accounts (id INTEGER PRIMARY KEY, cooldown_until TEXT);
            CREATE TABLE account_quota_recovery (account_id INTEGER PRIMARY KEY, status TEXT);
            CREATE TABLE account_quota_windows (account_id INTEGER, mode TEXT, remaining INTEGER, total INTEGER);
            CREATE TABLE account_billing_snapshots (account_id INTEGER, plan_name TEXT, plan_code TEXT, credit_usage_percent REAL);
            """
        )
        conn.execute("INSERT INTO provider_accounts VALUES (10, NULL)")
        conn.execute("INSERT INTO provider_accounts VALUES (11, ?)", (_iso_offset(1800),))
        conn.execute("INSERT INTO account_quota_recovery VALUES (11, 'exhausted')")
        conn.commit()
        conn.close()

        # 写入上次自动续登记录（历史成功），验证不会把当前冷却的 Build 覆盖成 ready
        grok_auto_heal._write_state({
            "accounts": {
                "10": {
                    "last_heal_at": 1700000000,
                    "last_heal_status": "ok",
                    "last_heal_message": "2小时前自动续登成功",
                }
            }
        })

        grouped = [{
            "id": "10",
            "web_id": "10",
            "build_id": "11",
            "status": "ok",
            "web_status": "ok",
            "build_status": "ok",
            "web_ready": True,
            "build_ready": True,
            "web_cooldown_until": "",
            "build_cooldown_until": "",
            "web_error": "",
            "build_error": "",
        }]
        with patch.object(grok_adapter, "grok_db_path", return_value=str(db)):
            enriched = grok_accounts._enrich_grouped_accounts(grouped)

        item = enriched[0]
        self.assertTrue(item["web_ready"])
        self.assertEqual(item["web_status"], "ok")
        self.assertFalse(item["build_ready"])
        self.assertEqual(item["build_status"], "cooling")
        self.assertTrue(item["build_cooldown_until"])
        self.assertEqual(item["status"], "warn")
        self.assertEqual(item["last_heal_status"], "ok")
        self.assertEqual(item["last_heal_message"], "2小时前自动续登成功")

    def test_grok_auto_heal_skips_disabled_tracks_backoff_and_records_build_warn(self) -> None:
        fake_client = MagicMock()
        fake_client.dispatch.side_effect = lambda action, payload: (
            {"ok": True}
            if action in ("login", "logout")
            else {
                "ok": True,
                "raw_accounts": [
                    {"id": "10", "provider": "web", "enabled": True, "needs_reauth": True, "status": "expired"},
                    {"id": "11", "provider": "web", "enabled": False, "needs_reauth": True, "status": "expired"},
                    {"id": "12", "provider": "web", "enabled": True, "needs_reauth": False, "status": "ok"},
                ],
            }
        )
        # 预置 12 号有历史失败计数，本次确认已恢复后应清零
        grok_auto_heal._write_state({
            "accounts": {
                "12": {"consecutive_failures": 2, "cooldown_until": int(time.time()) + 999, "last_heal_status": "err"}
            }
        })
        fake_mgr = MagicMock()
        fake_mgr.login_in_progress.return_value = False
        fake_mgr.has_profile.return_value = True
        fake_mgr.browser_open.return_value = False

        with (
            patch.object(grok_auto_heal, "GrokAccounts", return_value=fake_client),
            patch.object(grok_auto_heal, "manager", return_value=fake_mgr),
            patch.object(grok_auto_heal, "_heal_one_detailed", return_value=(True, False, "Web 已续登，但 Build 需人工重新授权")) as mock_heal,
        ):
            res = grok_auto_heal._heal({"username": "admin", "password": "p"})

        self.assertEqual(res, {"ok": True, "healed": 1})
        mock_heal.assert_called_once_with(fake_client, "10")
        records = grok_auto_heal.read_heal_records()
        self.assertEqual(records["10"]["last_heal_status"], "warn")
        self.assertEqual(records["10"]["last_heal_outcome"], "web_healed_build_pending")
        self.assertNotIn("11", records)  # 已停用账号不被自动续登
        self.assertEqual(records["12"]["consecutive_failures"], 0)  # 恢复后清零

    def test_grok_admin_http_list_forwards_per_channel_fields(self) -> None:
        fake_client = MagicMock()
        fake_client.dispatch.return_value = {
            "ok": True,
            "accounts": [{
                "id": "10",
                "label": "pair@example.com",
                "provider": "web",
                "providers": ["web", "build"],
                "web_id": "10",
                "build_id": "11",
                "status": "warn",
                "enabled": True,
                "web_ready": True,
                "build_ready": False,
                "web_status": "ok",
                "build_status": "expired",
                "web_enabled": True,
                "build_enabled": True,
                "web_needs_reauth": False,
                "build_needs_reauth": True,
                "build_error": "Build 凭据已过期",
                "last_heal_at": 1700000000,
                "last_heal_status": "ok",
                "last_heal_message": "上次成功",
                "secret_token": "should-not-pass",
            }],
        }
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

            def send_header(self, k, v):
                pass

            def end_headers(self):
                pass

        handler = _FakeHandler()
        sessions.handle(handler, "list")
        self.assertEqual(captured["status"], 200)
        body = json.loads(handler.wfile.getvalue().decode("utf-8"))
        row = body["accounts"][0]
        self.assertEqual(row["web_status"], "ok")
        self.assertEqual(row["build_status"], "expired")
        self.assertTrue(row["web_enabled"])
        self.assertTrue(row["build_enabled"])
        self.assertFalse(row["web_needs_reauth"])
        self.assertTrue(row["build_needs_reauth"])
        self.assertEqual(row["last_heal_message"], "上次成功")
        self.assertNotIn("secret_token", row)


class MuseAccountHealthConsistencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_muse_health_")
        self.ws = Path(self.tmp.name)
        account_probe.invalidate_tier_capabilities_cache()

    def tearDown(self) -> None:
        account_probe.invalidate_tier_capabilities_cache()
        self.tmp.cleanup()

    def test_muse_partial_expiry_never_fakes_green_and_respects_new_fields_and_video_cooldown(self) -> None:
        now = time.time()
        # 账号 1 正常，账号 2 的 expires_at 已过期，账号 3 的 ok=False，账号 4 enabled=False
        accs = [
            {"id": "m1", "label": "ok-1", "enabled": True, "ok": True, "essential_ok": True, "cookie_count": 4, "expires_at": int(now + 10 * 86400)},
            {"id": "m2", "label": "expired-2", "enabled": True, "ok": True, "essential_ok": True, "cookie_count": 4, "expires_at": int(now - 3600)},
            {"id": "m3", "label": "failed-3", "enabled": True, "ok": False, "essential_ok": True, "cookie_count": 4, "expires_at": int(now + 5 * 86400)},
            {"id": "m4", "label": "disabled-4", "enabled": False, "ok": True, "essential_ok": True, "cookie_count": 4, "expires_at": int(now + 5 * 86400)},
        ]
        with patch.object(account_probe, "_http_get_json", return_value={"accounts": accs}):
            probe = account_probe._probe_muse2api(str(self.ws), lambda _: "mkey", now=now)
            self.assertEqual(probe["state"], "warn")
            self.assertEqual(probe["active"], 1)
            self.assertEqual(probe["total"], 4)
            self.assertIn("1/4", probe["summary"])
            self.assertEqual(probe["per_account"]["m1"]["state"], "ok")
            self.assertEqual(probe["per_account"]["m2"]["state"], "err")
            self.assertEqual(probe["per_account"]["m3"]["state"], "err")
            self.assertEqual(probe["per_account"]["m4"]["state"], "err")

            with patch.object(grok_adapter, "is_configured", return_value=False), \
                 patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}):
                caps = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "mkey")
            self.assertEqual(caps["muse2api"]["account_count"], 1)
            self.assertEqual(caps["muse2api"]["video_account_count"], 1)

        # 视频冷却独立扣减 video 可用数，不影响图像/文本可用数
        accs_cool = [
            {
                "id": "m1", "label": "cool-1", "enabled": True, "ok": True,
                "essential_ok": True, "cookie_count": 4,
                "expires_at": int(now + 10 * 86400),
                "video_cooldown_until": int(now + 3600),
            },
            {
                "id": "m2", "label": "ok-2", "enabled": True, "ok": True,
                "essential_ok": True, "cookie_count": 4,
                "expires_at": int(now + 10 * 86400),
            },
        ]
        with patch.object(account_probe, "_http_get_json", return_value={"accounts": accs_cool}), \
             patch.object(grok_adapter, "is_configured", return_value=False), \
             patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}):
            caps_cool = account_probe.get_gateway_tier_capabilities(str(self.ws), force_refresh=True, get_api_key=lambda _: "mkey")
            self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-image-2.0", caps_cool["muse2api"], category="image"), 2)
            self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-video-2.0", caps_cool["muse2api"], category="video"), 1)

        # 未知状态（无 ok=True / essential_ok / expires_at / status=active）不误判为健康
        ev_unknown = account_probe.evaluate_muse_account({"id": "m9", "label": "unknown-9", "enabled": True}, now=now)
        self.assertEqual(ev_unknown["state"], "unknown")
        self.assertFalse(ev_unknown["healthy"])
        self.assertFalse(ev_unknown["usable"])


if __name__ == "__main__":
    unittest.main()
