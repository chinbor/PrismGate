# -*- coding: utf-8 -*-
"""B2 第二步：首页缓存与托管 API 的统一判定跨层契约。

只用合成原始记录，不探测真实服务、不读真实账号。
"""
from __future__ import annotations

import copy
import json
import threading
import unittest
import urllib.request
from datetime import UTC, datetime, timedelta
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from core import account_probe, account_sync, product_status
from core.grok_accounts import _attach_grouped_product_status, _group_accounts
from core.muse_accounts import MuseAccounts, MuseKeepaliveTracker


NOW = 1_800_000_000.0


def _iso(seconds: float) -> str:
    return (datetime.fromtimestamp(NOW, UTC) + timedelta(seconds=seconds)).isoformat()


class ProductStatusSurfaceTests(unittest.TestCase):
    def test_missing_fields_and_summaries_stay_unknown(self) -> None:
        summary = {"state": "ok", "healthy": True, "usable": True, "reason": "ok"}
        unknown = product_status.judge_from_raw_records("flow2api", [summary], service={"running": True}, now=NOW)
        self.assertFalse(unknown["raw_records"])
        self.assertEqual(unknown["state"], "unknown")
        self.assertIsNone(unknown["routing"]["available_accounts"])

        missing = product_status.judge_from_raw_records(
            "gemini2api",
            [{"id": "g1", "enabled": True}],
            service={"running": True},
            now=NOW,
        )
        self.assertEqual(missing["state"], "unknown")
        self.assertFalse(missing["callable"])
        self.assertIsNone(missing["routing"]["available_accounts"])
        self.assertTrue(product_status.surfaces_consistent(missing))

    def test_manual_disable_offline_and_pending_are_consistent(self) -> None:
        disabled = product_status.judge_from_raw_records(
            "flow2api",
            [{
                "email": "synth.flow@example.test",
                "is_active": 0,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "success",
                "ban_reason": "",
            }],
            service={"running": True},
            now=NOW,
        )
        self.assertEqual(disabled["state"], "disabled")
        self.assertTrue(disabled["accounts"][0]["manually_disabled"])
        self.assertTrue(disabled["accounts"][0]["authorized"])
        self.assertEqual(disabled["routing"]["available_accounts"], 0)
        self.assertNotIn("synth.flow@example.test", json.dumps(disabled, ensure_ascii=False))
        self.assertNotIn("present", json.dumps(disabled, ensure_ascii=False))

        offline = product_status.overlay_runtime_status(disabled, running=False, user_stopped=False)
        self.assertEqual(offline["state"], "offline")
        self.assertEqual(offline["routing"]["available_accounts"], 0)
        self.assertFalse(offline["homepage"]["callable"])
        self.assertFalse(offline["hosting"]["callable"])

        pending = product_status.overlay_runtime_status(
            product_status.judge_from_raw_records(
                "vids2api",
                [{"id": "vd", "is_active": 1, "status": "ready", "quota_image_available": 2, "quota_video_available": 2, "quota_speech_available": 2}],
                service={"running": True},
                now=NOW,
            ),
            running=True,
            pending="starting",
        )
        self.assertEqual(pending["state"], "pending")
        self.assertFalse(pending["callable"])
        self.assertEqual(pending["routing"]["available_accounts"], 0)

    def test_partial_quota_and_cooldown_keep_other_capabilities(self) -> None:
        vids = product_status.judge_from_raw_records(
            "vids2api",
            [{
                "id": "vd",
                "is_active": 1,
                "status": "ready",
                "quota_image_available": 3,
                "quota_video_available": 0,
                "quota_speech_available": 1,
            }],
            service={"running": True},
            now=NOW,
        )
        self.assertTrue(vids["callable"])
        self.assertEqual(vids["routing"]["capability_accounts"]["video"], 0)
        self.assertEqual(vids["routing"]["capability_accounts"]["image"], 1)
        self.assertEqual(vids["routing"]["quota_account_counts"]["audio"], 1)
        self.assertTrue(product_status.surfaces_consistent(vids))

        muse = product_status.judge_from_raw_records(
            "muse2api",
            [{
                "id": "m1",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 86400),
                "video_cooldown_until": int(NOW + 600),
            }],
            service={"running": True},
            now=NOW,
        )
        self.assertTrue(muse["callable"])
        self.assertEqual(muse["routing"]["capability_accounts"]["image"], 1)
        self.assertEqual(muse["routing"]["capability_accounts"]["video"], 0)
        self.assertIn("video_cooldown", muse["alerts"])

        ai = product_status.judge_from_raw_records(
            "aistudio2api",
            [{
                "id": "ai",
                "enabled": True,
                "state": "ready",
                "callable_models": ["gemini-flash", "imagen"],
                "cooldowns": {"imagen": {"until": _iso(120)}},
            }],
            service={"running": True},
            now=NOW,
        )
        self.assertTrue(ai["callable"])
        self.assertIn("model_cooldown", ai["accounts"][0]["alerts"])
        self.assertEqual(ai["routing"]["available_accounts"], 1)

    def test_grok_web_build_split_and_console_excluded(self) -> None:
        raw = [
            {"id": "10", "provider": "web", "enabled": True, "authStatus": "active", "status": "ok"},
            {"id": "11", "provider": "build", "enabled": True, "authStatus": "active", "status": "cooling", "cooldown_until": _iso(600)},
            {"id": "99", "provider": "console", "enabled": True, "authStatus": "active", "status": "ok"},
        ]
        bundled = product_status.judge_grok_channels_from_raw(raw, service={"running": True}, now=NOW)
        self.assertTrue(bundled["products"]["grok_web"]["callable"])
        self.assertFalse(bundled["products"]["grok_build"]["callable"])
        self.assertEqual(bundled["routing"]["channels"]["web"]["available_accounts"], 1)
        self.assertEqual(bundled["routing"]["channels"]["build"]["available_accounts"], 0)
        dumped = json.dumps(bundled, ensure_ascii=False)
        self.assertNotIn("console", dumped)

        grouped = _group_accounts([
            {"id": "10", "provider": "web", "enabled": True, "status": "ok", "needs_reauth": False, "linked_ids": ["11"]},
            {"id": "11", "provider": "build", "enabled": True, "status": "cooling", "needs_reauth": False, "cooldown_until": _iso(600), "linked_ids": ["10"]},
            {"id": "99", "provider": "console", "enabled": True, "status": "ok"},
        ])
        hosted = _attach_grouped_product_status(grouped, [
            {"id": "10", "provider": "web", "enabled": True, "status": "ok", "authStatus": "active"},
            {"id": "11", "provider": "build", "enabled": True, "status": "cooling", "authStatus": "active", "cooldown_until": _iso(600)},
        ])
        self.assertEqual(len(hosted), 1)
        self.assertTrue(hosted[0]["product_status"]["web"]["callable"])
        self.assertFalse(hosted[0]["product_status"]["build"]["callable"])

    def test_homepage_cache_hosting_and_routing_agree(self) -> None:
        raw = [{
            "email": "synth.vd@example.test",
            "is_active": 1,
            "status": "ready",
            "quota_image_available": 2,
            "quota_video_available": 0,
            "quota_speech_available": 2,
        }]
        cache_entry = account_probe._attach_product_status(
            {
                "state": "warn",
                "summary": "1/1 在线 · 含配额告警",
                "per_account": {
                    "synth.vd@example.test": {
                        "state": "ok",
                        "label": "正常",
                        "healthy": True,
                        "usable": True,
                        "reason": "ok",
                        "quota_image": 2,
                        "quota_video": 0,
                        "quota_speech": 2,
                    }
                },
            },
            "vids2api",
            raw,
            now=NOW,
        )
        home = cache_entry["product_status"]
        self.assertEqual(home["routing"]["available_accounts"], 1)
        self.assertEqual(home["routing"]["capability_accounts"]["video"], 0)
        cap = {
            "account_count": 1,
            "quota_account_counts": {"image": 1, "video": 0, "audio": 1},
            "product_routing": product_status.project_routing_from_raw("vids2api", raw, service={"running": True}, now=NOW),
        }
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-img", cap, category="image"), 1)
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-vid", cap, category="video"), 0)

        mgr = account_sync.AccountSyncManager.__new__(account_sync.AccountSyncManager)
        mgr._lock = __import__("threading").Lock()
        acc = {"email": "synth.vd@example.test", "gateway_sync": {}, "heal_failures": {}, "heal_paused_targets": []}
        for sid in account_sync.GATEWAY_TARGETS:
            acc[account_sync._GATEWAY_SYNC_FLAGS[sid]] = sid == "vids2api"
        cache = {
            "vids2api": cache_entry,
            "aistudio2api": {"state": "offline", "product_status": product_status.judge_from_raw_records("aistudio2api", [], service={"running": False}, now=NOW)},
            "gemini2api": {"state": "offline"},
            "flow2api": {"state": "offline"},
            "flowmusic2api": {"state": "offline"},
        }
        with patch.object(mgr, "_get_target_cooldown_until", return_value=0), \
             patch.object(mgr, "_followup_public_fields", return_value={}):
            gws, _live = mgr._build_live_gateways("synth.vd@example.test", acc, cache, now=NOW)
        hosted = gws["vids2api"]["product_status"]
        self.assertEqual(hosted["callable"], home["accounts"][0]["callable"])
        self.assertEqual(hosted["account_key"], home["accounts"][0]["account_key"])
        self.assertFalse(gws["vids2api"]["needs_action"] and hosted["manually_disabled"])
        self.assertNotIn("synth.vd@example.test", json.dumps(hosted, ensure_ascii=False))

    def test_muse_hosting_whitelist_includes_product_status(self) -> None:
        client = MuseAccounts.__new__(MuseAccounts)
        client._warn_days = lambda: 1.0
        client._storage_days_for = lambda _aid: None
        client._tracker = MuseKeepaliveTracker()
        client._resolve_keepalive = lambda _acc, _aid: (None, None)
        row = client._normalize_account(
            {
                "id": "acc_demo_01",
                "label": "demo",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 3,
                "expires_at": int(NOW + 86400),
                "video_cooldown_until": int(NOW + 300),
                "cookies": "secret-cookie",
            },
            NOW,
            (),
        )
        self.assertIsNotNone(row)
        self.assertIn("usable", row)
        self.assertNotIn("product_status", row)
        judged = client._product_status_for(
            {
                "id": "acc_demo_01",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 3,
                "expires_at": int(NOW + 86400),
                "video_cooldown_until": int(NOW + 300),
                "cookies": "secret-cookie",
            },
            NOW,
        )
        self.assertTrue(judged["callable"])
        self.assertFalse(judged["capabilities"]["video"]["callable"])
        self.assertTrue(judged["capabilities"]["image"]["callable"])
        dumped = json.dumps({"row": row, "product_status": judged}, ensure_ascii=False)
        self.assertNotIn("secret-cookie", dumped)
        self.assertNotIn("cookies", dumped)

    def test_fast_status_overlay_does_not_probe(self) -> None:
        import app as gateway_app

        cached = {
            "state": "ok",
            "summary": "1/1",
            "product_status": product_status.judge_from_raw_records(
                "muse2api",
                [{
                    "id": "m1",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 3,
                    "expires_at": int(NOW + 86400),
                }],
                service={"running": True},
                now=NOW,
            ),
        }
        with patch.object(gateway_app, "_ACCOUNT_CACHE", {"muse2api": cached}), \
             patch.object(account_probe, "refresh_accounts_once", side_effect=AssertionError("hot path probed")):
            view = gateway_app._account_cache_view("muse2api", False, False, None)
        self.assertEqual(view["state"], "ok")
        self.assertEqual(view["product_status"]["state"], "offline")
        self.assertEqual(view["product_status"]["routing"]["available_accounts"], 0)
        self.assertFalse(view["product_status"]["accounts"][0]["callable"])
        self.assertEqual(view["product_status"]["accounts"][0]["state"], "offline")

    def test_whitelist_preserves_unknown_callable_and_does_not_allow_generation(self) -> None:
        preserved = product_status.whitelist_account_status({
            "account_key": "g1",
            "callable": None,
            "healthy": None,
            "state": "unknown",
            "authorized": None,
            "alerts": [],
            "capabilities": {},
        })
        self.assertIsNone(preserved["callable"])
        self.assertIsNone(preserved["healthy"])
        self.assertEqual(preserved["state"], "unknown")
        self.assertIsNone(preserved["authorized"])

        unknown = product_status.judge_from_raw_records(
            "gemini2api",
            [{"id": "g1", "enabled": True}],
            service={"running": True},
            now=NOW,
        )
        hosted = product_status.whitelist_account_status(unknown["accounts"][0])
        self.assertEqual(hosted["state"], "unknown")
        self.assertFalse(hosted["callable"])
        self.assertIsNone(hosted["authorized"])
        self.assertNotEqual(hosted["reason"], "expired")
        self.assertIsNone(unknown["routing"]["available_accounts"])
        self.assertIsNone(
            account_probe.count_model_accounts(
                "gemini2api",
                "gemini-flash",
                {"account_count": 1, "product_routing": unknown["routing"]},
            )
        )

    def test_runtime_overlay_keeps_home_hosting_routing_aligned(self) -> None:
        healthy = product_status.judge_from_raw_records(
            "vids2api",
            [{
                "id": "vd",
                "is_active": 1,
                "status": "ready",
                "quota_image_available": 3,
                "quota_video_available": 2,
                "quota_speech_available": 1,
            }],
            service={"running": True},
            now=NOW,
        )
        self.assertTrue(healthy["callable"])
        email_cache = {
            "product_status": product_status.judge_from_raw_records(
                "flow2api",
                [{
                    "email": "synth.flow@example.test",
                    "is_active": 1,
                    "at": "present",
                    "at_expires": _iso(3600),
                    "last_st_refresh_result": "success",
                    "ban_reason": "",
                    "credits": 12,
                }],
                service={"running": True},
                now=NOW,
            )
        }

        offline = product_status.overlay_runtime_status(healthy, running=False)
        self.assertEqual(offline["state"], "offline")
        self.assertFalse(offline["callable"])
        self.assertFalse(offline["accounts"][0]["callable"])
        self.assertEqual(offline["accounts"][0]["state"], "offline")
        self.assertEqual(offline["routing"]["available_accounts"], 0)
        self.assertFalse(offline["hosting"]["accounts"][0]["callable"])
        self.assertTrue(product_status.surfaces_consistent(offline))
        hosted_offline = account_sync._cached_product_account(
            {"product_status": product_status.overlay_runtime_status(email_cache["product_status"], running=False)},
            "flow2api",
            "synth.flow@example.test",
        )
        self.assertFalse(hosted_offline["callable"])
        self.assertEqual(hosted_offline["state"], "offline")
        self.assertIsNot(hosted_offline["authorized"], False)

        pending = product_status.overlay_runtime_status(healthy, running=True, pending="starting")
        self.assertEqual(pending["state"], "pending")
        self.assertFalse(pending["callable"])
        self.assertTrue(pending["accounts"][0]["pending_confirmation"])
        self.assertEqual(pending["accounts"][0]["state"], "pending")
        self.assertEqual(pending["routing"]["available_accounts"], 0)
        self.assertNotEqual(pending["accounts"][0]["reason"], "expired")

        stopped = product_status.overlay_runtime_status(healthy, running=False, user_stopped=True)
        self.assertEqual(stopped["state"], "disabled")
        self.assertFalse(stopped["accounts"][0]["callable"])
        self.assertEqual(stopped["routing"]["available_accounts"], 0)

        unprobed = product_status.judge_from_raw_records("gemini2api", None, service={"running": True}, now=NOW)
        self.assertEqual(unprobed["state"], "unknown")
        self.assertIsNone(unprobed["routing"]["available_accounts"])
        self.assertIsNone(
            account_probe.count_model_accounts(
                "gemini2api",
                "gemini-flash",
                {"account_count": 1, "product_routing": unprobed["routing"]},
            )
        )
        unprobed_offline = product_status.overlay_runtime_status(unprobed, running=False)
        self.assertEqual(unprobed_offline["state"], "offline")
        self.assertEqual(unprobed_offline["routing"]["available_accounts"], 0)
        self.assertFalse(unprobed_offline["routing"]["unknown"])
        self.assertEqual(
            account_probe.count_model_accounts(
                "gemini2api",
                "gemini-flash",
                {"account_count": 0, "product_routing": unprobed_offline["routing"]},
            ),
            0,
        )
        self.assertTrue(product_status.surfaces_consistent(unprobed_offline))
        dumped = json.dumps(
            {"offline": offline, "pending": pending, "hosted": hosted_offline, "unprobed": unprobed},
            ensure_ascii=False,
        )
        self.assertNotIn("synth.flow@example.test", dumped)
        self.assertNotRegex(dumped, r"(?i)(cookie|password|sso|access_token)")

    def test_recover_online_keeps_original_cache_and_existing_warnings(self) -> None:
        google = product_status.judge_from_raw_records(
            "flow2api",
            [{
                "email": "synth.flow@example.test",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "unsuccessful",
                "ban_reason": "",
                "credits": 12,
            }],
            service={"running": True},
            now=NOW,
        )
        grok = product_status.judge_grok_channels_from_raw(
            [
                {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
                {"id": "11", "provider": "grok_build", "enabled": True, "authStatus": "expired"},
            ],
            service={"running": True},
            now=NOW,
        )
        muse = product_status.judge_from_raw_records(
            "muse2api",
            [{
                "id": "acc_a",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 2 * 86400),
            }],
            service={"running": True},
            now=NOW,
            cookie_warn_days=3,
        )
        google_before = copy.deepcopy(google)
        grok_before = copy.deepcopy(grok)
        muse_before = copy.deepcopy(muse)

        google_off = product_status.overlay_runtime_status(google, running=False)
        grok_off = product_status.overlay_runtime_status(grok, running=False)
        muse_off = product_status.overlay_runtime_status(muse, running=False)
        grok_pending = product_status.overlay_runtime_status(grok, running=True, pending="starting")
        muse_pending = product_status.overlay_runtime_status(muse, running=True, pending="starting")
        grok_stopped = product_status.overlay_runtime_status(grok, running=False, user_stopped=True)
        muse_stopped = product_status.overlay_runtime_status(muse, running=False, user_stopped=True)

        self.assertEqual(google_off["accounts"][0]["state"], "offline")
        self.assertFalse(google_off["accounts"][0]["callable"])
        self.assertEqual(google_off["accounts"][0]["reason"], "refresh_failed")
        self.assertEqual(grok_off["products"]["grok_web"]["accounts"][0]["state"], "offline")
        self.assertFalse(grok_off["products"]["grok_web"]["accounts"][0]["callable"])
        self.assertEqual(grok_off["products"]["grok_build"]["accounts"][0]["reason"], "expired")
        self.assertEqual(grok_pending["products"]["grok_web"]["accounts"][0]["state"], "pending")
        self.assertTrue(grok_pending["products"]["grok_web"]["accounts"][0]["pending_confirmation"])
        self.assertEqual(grok_stopped["products"]["grok_web"]["accounts"][0]["state"], "disabled")
        self.assertEqual(muse_off["accounts"][0]["state"], "offline")
        self.assertIn("expiring", muse_off["accounts"][0]["alerts"])
        self.assertEqual(muse_pending["accounts"][0]["state"], "pending")
        self.assertEqual(muse_stopped["accounts"][0]["state"], "disabled")
        self.assertEqual(google_off["routing"]["available_accounts"], 0)
        self.assertEqual(grok_off["routing"]["available_accounts"], 0)
        self.assertEqual(muse_off["routing"]["available_accounts"], 0)

        google_back = product_status.overlay_runtime_status(google, running=True)
        grok_back = product_status.overlay_runtime_status(grok, running=True)
        muse_back = product_status.overlay_runtime_status(muse, running=True)
        self.assertEqual(google, google_before)
        self.assertEqual(grok, grok_before)
        self.assertEqual(muse, muse_before)
        self.assertEqual(google_back["accounts"][0]["reason"], "refresh_failed")
        self.assertIn("refresh_failed", google_back["accounts"][0]["alerts"])
        self.assertTrue(google_back["accounts"][0]["callable"])
        self.assertEqual(google_back["state"], "warn")
        hosted = account_sync._cached_product_account(
            {"product_status": google_back},
            "flow2api",
            "synth.flow@example.test",
        )
        self.assertEqual(hosted["reason"], "refresh_failed")
        self.assertTrue(hosted["callable"])
        self.assertEqual(grok_back["products"]["grok_build"]["accounts"][0]["reason"], "expired")
        self.assertFalse(grok_back["products"]["grok_build"]["callable"])
        self.assertTrue(grok_back["products"]["grok_web"]["callable"])
        self.assertEqual(grok_back["routing"]["channels"]["web"]["available_accounts"], 1)
        self.assertEqual(grok_back["routing"]["channels"]["build"]["available_accounts"], 0)
        self.assertEqual(muse_back["accounts"][0]["reason"], "expiring")
        self.assertIn("expiring", muse_back["accounts"][0]["alerts"])
        self.assertTrue(muse_back["callable"])
        self.assertEqual(muse_back["routing"]["available_accounts"], 1)

        hosted_grok = _attach_grouped_product_status(
            _group_accounts([
                {"id": "10", "provider": "web", "enabled": True, "status": "ok", "needs_reauth": False, "linked_ids": ["11"]},
                {"id": "11", "provider": "build", "enabled": True, "status": "expired", "needs_reauth": True, "linked_ids": ["10"]},
            ]),
            [
                {"id": "10", "provider": "web", "enabled": True, "status": "ok", "authStatus": "active"},
                {"id": "11", "provider": "build", "enabled": True, "status": "expired", "authStatus": "expired"},
            ],
        )
        self.assertTrue(hosted_grok[0]["product_status"]["web"]["callable"])
        self.assertFalse(hosted_grok[0]["product_status"]["build"]["callable"])
        self.assertEqual(hosted_grok[0]["product_status"]["build"]["reason"], "expired")

        client = MuseAccounts.__new__(MuseAccounts)
        client._warn_days = lambda: 3.0
        client._tracker = MuseKeepaliveTracker()
        muse_hosted = client._product_status_for(
            {
                "id": "acc_a",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 12 * 3600),
            },
            NOW,
        )
        self.assertEqual(muse_hosted["reason"], "expiring")
        self.assertTrue(muse_hosted["callable"])

        stale_recover = product_status.overlay_runtime_status(google_off, running=True)
        self.assertEqual(stale_recover["state"], "offline")
        self.assertFalse(stale_recover["accounts"][0]["callable"])

        dumped = json.dumps(
            {"google": google_back, "grok": grok_back, "muse": muse_back, "hosted": hosted},
            ensure_ascii=False,
        )
        self.assertNotIn("synth.flow@example.test", dumped)
        self.assertNotRegex(dumped, r"(?i)(cookie|password|sso|access_token)")

    def test_isolated_api_status_overlays_without_polluting_cache(self) -> None:
        import app as gateway_app

        google = product_status.judge_from_raw_records(
            "flow2api",
            [{
                "email": "synth.flow@example.test",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "unsuccessful",
                "ban_reason": "",
                "credits": 12,
            }],
            service={"running": True},
            now=NOW,
        )
        grok = product_status.judge_grok_channels_from_raw(
            [
                {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
                {"id": "11", "provider": "grok_build", "enabled": True, "authStatus": "active"},
            ],
            service={"running": True},
            now=NOW,
        )
        muse = product_status.judge_from_raw_records(
            "muse2api",
            [{
                "id": "acc_a",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 2 * 86400),
            }],
            service={"running": True},
            now=NOW,
            cookie_warn_days=3,
        )
        cache = {
            "flow2api": {"state": "warn", "summary": "续期告警", "product_status": google},
            "grok2api": {"state": "ok", "summary": "Web / Build", "product_status": grok},
            "muse2api": {"state": "warn", "summary": "临期", "product_status": muse},
        }
        cache_before = copy.deepcopy(cache)
        runtime_offline = {
            "flow2api": {"running": False, "pid": None, "mem_mb": 0.0},
            "grok2api": {"running": False, "pid": None, "mem_mb": 0.0},
            "muse2api": {"running": False, "pid": None, "mem_mb": 0.0},
        }
        runtime_online = {
            "flow2api": {"running": True, "pid": 11, "mem_mb": 1.0},
            "grok2api": {"running": True, "pid": 12, "mem_mb": 1.0},
            "muse2api": {"running": True, "pid": 13, "mem_mb": 1.0},
        }

        server = ThreadingHTTPServer(("127.0.0.1", 0), gateway_app.ManagerRequestHandler)
        self.addCleanup(server.server_close)
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = f"http://127.0.0.1:{server.server_port}"

        def _status():
            with opener.open(base + "/api/status", timeout=4) as response:
                return json.loads(response.read().decode("utf-8"))

        fake_colab = {"installed": False, "authenticated": False, "accounts": [], "active_sessions": 0}
        with patch.object(gateway_app, "_ACCOUNT_CACHE", cache), \
             patch.object(gateway_app, "_RUNTIME_CACHE", runtime_offline), \
             patch.object(gateway_app, "_USER_STOPPED", set()), \
             patch.object(gateway_app, "_PENDING_ACTION", {}), \
             patch.object(gateway_app, "_is_autostart_enabled", return_value=False), \
             patch.object(gateway_app._COLAB_CLIENT, "get_fast_state", return_value=fake_colab), \
             patch.object(account_probe, "refresh_accounts_once", side_effect=AssertionError("hot path probed")):
            offline_payload = _status()
        by_id = {item["id"]: item for item in offline_payload["services"]}
        self.assertEqual(by_id["flow2api"]["account"]["product_status"]["state"], "offline")
        self.assertFalse(by_id["flow2api"]["account"]["product_status"]["accounts"][0]["callable"])
        self.assertEqual(by_id["flow2api"]["account"]["product_status"]["accounts"][0]["reason"], "refresh_failed")
        self.assertEqual(by_id["grok2api"]["account"]["product_status"]["products"]["grok_web"]["accounts"][0]["state"], "offline")
        self.assertEqual(by_id["muse2api"]["account"]["product_status"]["accounts"][0]["state"], "offline")
        self.assertEqual(cache, cache_before)

        with patch.object(gateway_app, "_ACCOUNT_CACHE", cache), \
             patch.object(gateway_app, "_RUNTIME_CACHE", runtime_online), \
             patch.object(gateway_app, "_USER_STOPPED", set()), \
             patch.object(gateway_app, "_PENDING_ACTION", {}), \
             patch.object(gateway_app, "_is_autostart_enabled", return_value=False), \
             patch.object(gateway_app._COLAB_CLIENT, "get_fast_state", return_value=fake_colab), \
             patch.object(account_probe, "refresh_accounts_once", side_effect=AssertionError("hot path probed")):
            online_payload = _status()
        by_id = {item["id"]: item for item in online_payload["services"]}
        self.assertEqual(online_payload["colab"]["accounts"], [])
        self.assertEqual(by_id["flow2api"]["account"]["product_status"]["accounts"][0]["reason"], "refresh_failed")
        self.assertTrue(by_id["flow2api"]["account"]["product_status"]["accounts"][0]["callable"])
        self.assertTrue(by_id["grok2api"]["account"]["product_status"]["products"]["grok_web"]["callable"])
        self.assertEqual(by_id["muse2api"]["account"]["product_status"]["accounts"][0]["reason"], "expiring")
        self.assertEqual(cache, cache_before)
        dumped = json.dumps(
            {
                "flow": by_id["flow2api"]["account"]["product_status"],
                "grok": by_id["grok2api"]["account"]["product_status"],
                "muse": by_id["muse2api"]["account"]["product_status"],
            },
            ensure_ascii=False,
        )
        self.assertNotIn("synth.flow@example.test", dumped)
        self.assertNotRegex(dumped, r"(?i)(cookie|password|sso|access_token)")


if __name__ == "__main__":
    unittest.main()
