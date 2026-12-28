# -*- coding: utf-8 -*-
"""core/product_status.py 专用契约测试。

全程使用合成快照，不读取真实账号、不探测服务、不改配置。
"""
from __future__ import annotations

import copy
import json
import time
import unittest
from datetime import UTC, datetime, timedelta

from core import account_probe, product_status
from core.grok_accounts import _is_channel_ready, _public_account


NOW = 1_800_000_000.0


def _iso(seconds: float) -> str:
    return (datetime.fromtimestamp(NOW, UTC) + timedelta(seconds=seconds)).isoformat()


def _svc(**extra):
    data = {"running": True, "user_stopped": False, "pending": None}
    data.update(extra)
    return data


def _online_services() -> dict:
    return {
        "aistudio2api": _svc(),
        "gemini2api": _svc(),
        "flow2api": _svc(),
        "flowmusic2api": _svc(),
        "vids2api": _svc(),
        "grok2api": _svc(),
        "muse2api": _svc(),
    }


def _healthy_snapshot() -> dict:
    return {
        "services": _online_services(),
        "accounts": {
            "aistudio2api": [{
                "id": "g-ai",
                "enabled": True,
                "state": "ready",
                "callable_models": ["gemini-flash"],
                "cookie_days": 20,
            }],
            "gemini2api": [{
                "id": "g-gm",
                "enabled": True,
                "state": "ready",
                "models": ["gemini-flash"],
                "cookie_days": 20,
            }],
            "flow2api": [{
                "id": "g-fl",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "success",
                "ban_reason": "",
                "credits": 12,
            }],
            "flowmusic2api": [{
                "id": "g-fm",
                "is_active": 1,
                "at_expires": _iso(3600),
                "last_refresh_result": "supabase_jwt_refresh_success",
                "consecutive_error_count": 0,
                "credits": 8,
            }],
            "vids2api": [{
                "id": "g-vd",
                "is_active": 1,
                "status": "ready",
                "quota_image_available": 4,
                "quota_video_available": 3,
                "quota_speech_available": 2,
            }],
            "grok2api": [
                {
                    "id": "10",
                    "provider": "grok_web",
                    "enabled": True,
                    "authStatus": "active",
                },
                {
                    "id": "11",
                    "provider": "grok_build",
                    "enabled": True,
                    "authStatus": "active",
                },
            ],
            "muse2api": [{
                "id": "m1",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
            }],
        },
    }


class ProductStatusContractTests(unittest.TestCase):
    def test_stable_output_and_no_credentials(self) -> None:
        snap = _healthy_snapshot()
        snap["accounts"]["muse2api"][0]["cookies"] = "secret-cookie"
        snap["accounts"]["flow2api"][0]["at"] = "secret-at"
        snap["accounts"]["flow2api"][0]["email"] = "synth.flow@example.test"
        snap["accounts"]["grok2api"][0]["access_token"] = "secret-token"
        first = product_status.judge_snapshot(snap, now=NOW)
        second = product_status.judge_snapshot(copy.deepcopy(snap), now=NOW)
        self.assertEqual(first, second)
        dumped = json.dumps(first, ensure_ascii=False, sort_keys=True)
        for leak in (
            "secret-cookie",
            "secret-at",
            "secret-token",
            "cookies",
            "access_token",
            "synth.flow@example.test",
        ):
            self.assertNotIn(leak, dumped)
        self.assertFalse(product_status._contains_credential_key(first))
        self.assertEqual(set(first["products"]), set(product_status.PRODUCTS))

    def test_unknown_is_never_healthy_or_callable(self) -> None:
        unknown_ai = product_status.judge_account(
            "aistudio2api",
            {"id": "u1", "enabled": True},
            service=_svc(),
            now=NOW,
        )
        self.assertIsNone(unknown_ai["authorized"])
        self.assertFalse(unknown_ai["healthy"])
        self.assertFalse(unknown_ai["callable"])
        self.assertEqual(unknown_ai["state"], "unknown")

        unknown_muse = product_status.judge_account(
            "muse2api",
            {"id": "m9", "enabled": True},
            service=_svc(),
            now=NOW,
        )
        ev = account_probe.evaluate_muse_account({"id": "m9", "enabled": True}, now=NOW)
        self.assertEqual(ev["state"], "unknown")
        self.assertFalse(unknown_muse["healthy"])
        self.assertFalse(unknown_muse["callable"])

        grok_unknown = product_status.judge_account(
            "grok_web",
            {"id": "40", "provider": "web", "enabled": True, "authStatus": ""},
            service=_svc(),
            now=NOW,
        )
        public = _public_account({"id": "40", "provider": "web", "enabled": True, "authStatus": ""})
        self.assertEqual(public["status"], "unknown")
        self.assertFalse(_is_channel_ready(public))
        self.assertFalse(grok_unknown["healthy"])
        self.assertFalse(grok_unknown["callable"])

        offline_unknown = product_status.judge_product(
            "gemini2api",
            {"service": {"running": None}, "accounts": [{"id": "g", "enabled": True, "state": "ready"}]},
            now=NOW,
        )
        self.assertIsNone(offline_unknown["service_online"])
        self.assertFalse(offline_unknown["healthy"])
        self.assertFalse(offline_unknown["callable"])
        self.assertIsNone(product_status.project_routing(offline_unknown)["available_accounts"])

    def test_console_never_callable(self) -> None:
        judged = product_status.judge_account(
            "grok_console",
            {"id": "99", "provider": "console", "enabled": True, "authStatus": "active"},
            service=_svc(),
            now=NOW,
        )
        self.assertEqual(judged["reason"], "console_disabled")
        self.assertFalse(judged["callable"])
        self.assertFalse(judged["healthy"])
        snap = _healthy_snapshot()
        snap["accounts"]["grok2api"].append({
            "id": "99",
            "provider": "grok_console",
            "enabled": True,
            "authStatus": "active",
        })
        out = product_status.judge_snapshot(snap, now=NOW)
        self.assertNotIn("grok_console", out["products"])
        self.assertTrue(out["products"]["grok_web"]["callable"])
        self.assertTrue(out["products"]["grok_build"]["callable"])

    def test_partial_capability_does_not_affect_other_products(self) -> None:
        snap = _healthy_snapshot()
        snap["accounts"]["vids2api"][0]["quota_video_available"] = 0
        snap["accounts"]["muse2api"][0]["video_cooldown_until"] = int(NOW + 600)
        snap["accounts"]["grok2api"][1]["quota"] = {"status": "exhausted"}
        out = product_status.judge_snapshot(snap, now=NOW)

        vids = out["products"]["vids2api"]
        self.assertTrue(vids["callable"])
        self.assertTrue(vids["capabilities"]["image"]["callable"])
        self.assertFalse(vids["capabilities"]["video"]["callable"])
        self.assertTrue(vids["capabilities"]["speech"]["callable"])
        self.assertIn("video_quota_exhausted", vids["alerts"])

        muse = out["products"]["muse2api"]
        self.assertTrue(muse["callable"])
        self.assertTrue(muse["capabilities"]["image"]["callable"])
        self.assertFalse(muse["capabilities"]["video"]["callable"])
        self.assertTrue(muse["accounts"][0]["capabilities"]["video"]["cooldown"])

        self.assertTrue(out["products"]["grok_web"]["callable"])
        self.assertFalse(out["products"]["grok_build"]["callable"])
        self.assertTrue(out["products"]["aistudio2api"]["callable"])
        self.assertTrue(out["products"]["flow2api"]["callable"])
        self.assertTrue(out["products"]["gemini2api"]["healthy"])

    def test_available_and_alerts_can_coexist(self) -> None:
        flow = product_status.judge_account(
            "flow2api",
            {
                "id": "fl",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(30),
                "last_st_refresh_result": "success",
                "ban_reason": "",
            },
            service=_svc(),
            now=NOW,
        )
        ev = account_probe.evaluate_flow2api_account(
            {
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(30),
                "last_st_refresh_result": "success",
                "ban_reason": "",
            },
            NOW,
            has_at_col=True,
        )
        self.assertTrue(ev["usable"])
        self.assertFalse(ev["healthy"])
        self.assertTrue(flow["callable"])
        self.assertFalse(flow["healthy"])
        self.assertTrue(flow["alerts"])

        muse = product_status.judge_account(
            "muse2api",
            {
                "id": "m1",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
                "video_cooldown_until": int(NOW + 600),
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(muse["callable"])
        self.assertIn("video_cooldown", muse["alerts"])
        self.assertTrue(muse["capabilities"]["image"]["callable"])
        self.assertFalse(muse["capabilities"]["video"]["callable"])

        ai = product_status.judge_account(
            "aistudio2api",
            {
                "id": "ai",
                "enabled": True,
                "state": "ready",
                "callable_models": ["gemini-flash", "imagen"],
                "cooldowns": {"imagen": {"until": _iso(120)}},
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(ai["callable"])
        self.assertIn("model_cooldown", ai["alerts"])
        self.assertFalse(ai["healthy"])

    def test_dimensions_are_independent(self) -> None:
        stopped = product_status.judge_account(
            "gemini2api",
            {"id": "g", "enabled": True, "state": "ready"},
            service=_svc(running=False),
            now=NOW,
        )
        self.assertFalse(stopped["service_online"])
        self.assertTrue(stopped["authorized"])
        self.assertFalse(stopped["callable"])

        disabled = product_status.judge_account(
            "flow2api",
            {
                "id": "fl",
                "is_active": 0,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "success",
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(disabled["manually_disabled"])
        self.assertFalse(disabled["callable"])
        ev = account_probe.evaluate_flow2api_account(
            {"is_active": 0, "at": "present", "at_expires": _iso(3600), "last_st_refresh_result": "success"},
            NOW,
            has_at_col=True,
        )
        self.assertEqual(ev["reason"], "inactive")
        self.assertFalse(ev["usable"])

        pending = product_status.judge_account(
            "vids2api",
            {"id": "vd", "is_active": 1, "status": "starting"},
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(pending["pending_confirmation"])
        self.assertFalse(pending["callable"])
        self.assertFalse(pending["healthy"])

        user_stopped = product_status.judge_product(
            "muse2api",
            {
                "service": _svc(user_stopped=True),
                "accounts": [{
                    "id": "m1",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 4,
                    "expires_at": int(NOW + 86400),
                }],
            },
            now=NOW,
        )
        self.assertTrue(user_stopped["service_manually_stopped"])
        self.assertFalse(user_stopped["callable"])

    def test_existing_flow_muse_grok_contracts(self) -> None:
        flow_row = {
            "is_active": 1,
            "at": "present",
            "at_expires": _iso(3600),
            "last_st_refresh_result": "unsuccessful",
            "ban_reason": "",
        }
        ev = account_probe.evaluate_flow2api_account(flow_row, NOW, has_at_col=True)
        judged = product_status.judge_account("flow2api", {"id": "fl", **flow_row}, service=_svc(), now=NOW)
        self.assertEqual(ev["reason"], "refresh_failed")
        self.assertEqual(judged["callable"], ev["usable"])
        self.assertEqual(judged["authorized"], True)

        unknown_exp = {
            "is_active": 1,
            "at": "present",
            "at_expires": "",
            "last_st_refresh_result": "success",
        }
        ev2 = account_probe.evaluate_flow2api_account(unknown_exp, NOW, has_at_col=True)
        judged2 = product_status.judge_account("flow2api", {"id": "fl2", **unknown_exp}, service=_svc(), now=NOW)
        self.assertEqual(ev2["reason"], "unknown_expiry")
        self.assertFalse(judged2["callable"])
        self.assertFalse(judged2["healthy"])
        self.assertIsNone(judged2["authorized"])

        muse_row = {
            "id": "m2",
            "enabled": True,
            "ok": True,
            "essential_ok": True,
            "cookie_count": 4,
            "expires_at": int(NOW - 10),
        }
        evm = account_probe.evaluate_muse_account(muse_row, NOW)
        judgedm = product_status.judge_account("muse2api", muse_row, service=_svc(), now=NOW)
        self.assertFalse(evm["usable"])
        self.assertEqual(judgedm["callable"], evm["usable"])

        public_ok = _public_account({
            "id": "10",
            "provider": "grok_web",
            "enabled": True,
            "authStatus": "active",
        })
        grok_ok = product_status.judge_account(
            "grok_web",
            {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(_is_channel_ready(public_ok))
        self.assertTrue(grok_ok["callable"])

        public_cool = _public_account({
            "id": "11",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "active",
            "cooldownUntil": _iso(600),
        })
        grok_cool = product_status.judge_account(
            "grok_build",
            {
                "id": "11",
                "provider": "grok_build",
                "enabled": True,
                "authStatus": "active",
                "cooldownUntil": _iso(600),
            },
            service=_svc(),
            now=NOW,
        )
        self.assertEqual(public_cool["status"], "cooling")
        self.assertFalse(grok_cool["callable"])
        self.assertTrue(grok_cool["capabilities"]["chat"]["cooldown"])

    def test_homepage_hosting_routing_projections_agree(self) -> None:
        out = product_status.judge_snapshot(_healthy_snapshot(), now=NOW)
        for pid, product in out["products"].items():
            self.assertTrue(product_status.surfaces_consistent(product), pid)
            home = product_status.project_homepage(product)
            host = product_status.project_hosting(product)
            route = product_status.project_routing(product)
            self.assertEqual(home["callable"], host["callable"], pid)
            if home["callable"]:
                self.assertGreater(route["available_accounts"], 0, pid)
            self.assertTrue(home["healthy"], pid)
            self.assertTrue(home["callable"], pid)

        degraded = _healthy_snapshot()
        degraded["accounts"]["vids2api"][0]["quota_image_available"] = 0
        degraded["accounts"]["vids2api"][0]["quota_video_available"] = 0
        degraded["accounts"]["vids2api"][0]["quota_speech_available"] = 0
        vids = product_status.judge_snapshot(degraded, now=NOW)["products"]["vids2api"]
        self.assertTrue(product_status.surfaces_consistent(vids))
        self.assertFalse(vids["callable"])
        self.assertEqual(product_status.project_routing(vids)["available_accounts"], 0)
        self.assertEqual(product_status.project_routing(vids)["capability_accounts"]["video"], 0)

    def test_google_five_products_are_independent(self) -> None:
        snap = _healthy_snapshot()
        snap["accounts"]["flowmusic2api"][0]["at_expires"] = _iso(-30)
        snap["services"]["gemini2api"] = _svc(running=False)
        out = product_status.judge_snapshot(snap, now=NOW)
        self.assertFalse(out["products"]["flowmusic2api"]["callable"])
        self.assertFalse(out["products"]["gemini2api"]["callable"])
        for pid in ("aistudio2api", "flow2api", "vids2api"):
            self.assertTrue(out["products"][pid]["callable"], pid)
            self.assertTrue(out["products"][pid]["healthy"], pid)

    def test_gaps_and_integration_points_are_declared(self) -> None:
        out = product_status.judge_snapshot(_healthy_snapshot(), now=NOW)
        gap_ids = {item["id"] for item in out["gaps"]}
        self.assertIn("routing_keeps_unknown", gap_ids)
        self.assertIn("flow_inactive_as_err", gap_ids)
        point_ids = {item["id"] for item in out["integration_points"]}
        self.assertEqual(
            point_ids,
            {"homepage_account_cache", "hosting_live_gateways", "routing_tier_caps"},
        )


class ProductStatusCallerShapeTests(unittest.TestCase):
    def test_flow_missing_at_is_not_callable(self) -> None:
        row = {
            "email": "synth.flow@example.test",
            "is_active": 1,
            "at": "",
            "at_expires": _iso(3600),
            "last_st_refresh_result": "success",
            "ban_reason": "",
            "credits": 12,
        }
        ev = account_probe.evaluate_flow2api_account(row, NOW, has_at_col=True)
        judged = product_status.judge_account("flow2api", row, service=_svc(), now=NOW)
        self.assertEqual(ev["reason"], "missing_at")
        self.assertEqual(judged["reason"], "missing_at")
        self.assertFalse(judged["authorized"])
        self.assertFalse(judged["callable"])
        self.assertNotIn("synth.flow@example.test", json.dumps(judged, ensure_ascii=False))

    def test_flow_manual_disable_is_not_credential_error(self) -> None:
        row = {
            "email": "synth.flow@example.test",
            "is_active": 0,
            "at": "present",
            "at_expires": _iso(3600),
            "last_st_refresh_result": "success",
            "ban_reason": "",
        }
        judged = product_status.judge_account("flow2api", row, service=_svc(), now=NOW)
        self.assertTrue(judged["manually_disabled"])
        self.assertTrue(judged["authorized"])
        self.assertFalse(judged["callable"])
        self.assertEqual(judged["state"], "disabled")
        self.assertEqual(judged["reason"], "inactive")
        self.assertNotIn(judged["reason"], ("missing_at", "expired", "banned", "session_error"))
        self.assertFalse(
            account_probe.is_auto_heal_candidate(
                {"reason": judged["reason"], "state": judged["state"], "usable": False, "label": "已停用"}
            )
        )

        music = product_status.judge_account(
            "flowmusic2api",
            {
                "email": "synth.fm@example.test",
                "is_active": 0,
                "at_expires": _iso(3600),
                "last_refresh_result": "supabase_jwt_refresh_success",
                "consecutive_error_count": 0,
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(music["manually_disabled"])
        self.assertTrue(music["authorized"])
        self.assertEqual(music["state"], "disabled")

    def test_vids_single_modality_keeps_account(self) -> None:
        row = {
            "email": "synth.vd@example.test",
            "is_active": 1,
            "status": "ready",
            "quota_image_available": 4,
            "quota_video_available": 0,
            "quota_speech_available": 2,
        }
        judged = product_status.judge_account("vids2api", row, service=_svc(), now=NOW)
        self.assertTrue(judged["callable"])
        self.assertTrue(judged["capabilities"]["image"]["callable"])
        self.assertFalse(judged["capabilities"]["video"]["callable"])
        self.assertTrue(judged["capabilities"]["speech"]["callable"])
        product = product_status.judge_product("vids2api", {"service": _svc(), "accounts": [row]}, now=NOW)
        route = product_status.project_routing(product)
        self.assertEqual(route["available_accounts"], 1)
        self.assertEqual(route["capability_accounts"]["video"], 0)
        self.assertEqual(route["capability_accounts"]["image"], 1)

        disabled = product_status.judge_account(
            "vids2api",
            {"id": "vd-off", "is_active": 0, "status": "ready"},
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(disabled["manually_disabled"])
        self.assertTrue(disabled["authorized"])
        self.assertEqual(disabled["state"], "disabled")

    def test_muse_and_aistudio_partial_cooldown_keep_other_capabilities(self) -> None:
        muse = product_status.judge_account(
            "muse2api",
            {
                "id": "m1",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
                "video_cooldown_until": int(NOW + 600),
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(muse["callable"])
        self.assertTrue(muse["capabilities"]["chat"]["callable"])
        self.assertTrue(muse["capabilities"]["image"]["callable"])
        self.assertFalse(muse["capabilities"]["video"]["callable"])
        self.assertTrue(muse["capabilities"]["video"]["cooldown"])

        ai = product_status.judge_account(
            "aistudio2api",
            {
                "label": "synth-ai",
                "enabled": True,
                "state": "ready",
                "callable_models": ["gemini-flash", "imagen"],
                "cookie_days": 20,
                "cooldowns": {"imagen": {"until": _iso(120)}},
            },
            service=_svc(),
            now=NOW,
            cookie_warn_days=7,
        )
        self.assertTrue(ai["callable"])
        self.assertTrue(ai["capabilities"]["chat"]["callable"])
        self.assertIn("model_cooldown", ai["alerts"])

        disabled_muse = product_status.judge_account(
            "muse2api",
            {
                "id": "m-off",
                "enabled": False,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 86400),
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(disabled_muse["manually_disabled"])
        self.assertTrue(disabled_muse["authorized"])
        self.assertEqual(disabled_muse["state"], "disabled")

    def test_grok_grouped_channel_cooldown_and_console_excluded(self) -> None:
        grouped = {
            "id": "10",
            "label": "synth",
            "provider": "web",
            "providers": ["web", "build"],
            "web_id": "10",
            "build_id": "11",
            "status": "warn",
            "enabled": True,
            "web_status": "ok",
            "build_status": "cooling",
            "web_enabled": True,
            "build_enabled": True,
            "web_needs_reauth": False,
            "build_needs_reauth": False,
            "web_cooldown_until": "",
            "build_cooldown_until": _iso(600),
            "web_quota_status": "",
            "build_quota_status": "",
            "web_quota_exhausted": False,
            "build_quota_exhausted": False,
        }
        snap = {
            "services": _online_services(),
            "accounts": {
                **_healthy_snapshot()["accounts"],
                "grok2api": [
                    grouped,
                    {
                        "id": "99",
                        "provider": "grok_console",
                        "enabled": True,
                        "authStatus": "active",
                    },
                ],
            },
        }
        out = product_status.judge_snapshot(snap, now=NOW)
        web = out["products"]["grok_web"]
        build = out["products"]["grok_build"]
        self.assertTrue(web["callable"])
        self.assertEqual(web["accounts"][0]["reason"], "ok")
        self.assertFalse(build["callable"])
        self.assertEqual(build["reason"], "cooldown")
        self.assertNotIn("grok_console", out["products"])
        self.assertTrue(product_status.surfaces_consistent(web))

        mixed_web = product_status.judge_snapshot(
            {
                "services": {"grok2api": _svc()},
                "accounts": {
                    "grok2api": [
                        {"id": "10", "provider": "web", "enabled": True, "authStatus": "active"},
                        {
                            "id": "12",
                            "provider": "web",
                            "enabled": True,
                            "authStatus": "active",
                            "cooldownUntil": _iso(600),
                        },
                    ]
                },
            },
            now=NOW,
        )["products"]["grok_web"]
        self.assertTrue(mixed_web["callable"])
        self.assertEqual(mixed_web["state"], "warn")
        self.assertTrue(mixed_web["alerts"])
        self.assertEqual(product_status.project_routing(mixed_web)["available_accounts"], 1)

        expired_cool = product_status.judge_account(
            "grok_web",
            {
                "id": "10",
                "provider": "web",
                "enabled": True,
                "authStatus": "active",
                "cooldownUntil": _iso(-10),
            },
            service=_svc(),
            now=NOW,
        )
        self.assertTrue(expired_cool["callable"])
        self.assertFalse(expired_cool["capabilities"]["chat"]["cooldown"])

    def test_unprobed_is_not_routed_as_zero(self) -> None:
        missing = product_status.judge_snapshot({"services": _online_services()}, now=NOW)
        for pid, product in missing["products"].items():
            route = product_status.project_routing(product)
            self.assertEqual(product["state"], "unknown", pid)
            self.assertIsNone(route["available_accounts"], pid)
            self.assertTrue(route["unknown"], pid)

        empty = product_status.judge_product("vids2api", {"service": _svc(), "accounts": []}, now=NOW)
        self.assertEqual(empty["reason"], "empty")
        self.assertEqual(product_status.project_routing(empty)["available_accounts"], 0)

        mixed = product_status.judge_product(
            "gemini2api",
            {
                "service": _svc(),
                "accounts": [
                    {"id": "unknown-acc", "enabled": True},
                    {"id": "disabled-acc", "enabled": False, "state": "ready"},
                ],
            },
            now=NOW,
        )
        self.assertEqual(mixed["unknown_count"], 1)
        self.assertIsNone(product_status.project_routing(mixed)["available_accounts"])

        unknown_exp = product_status.judge_product(
            "flow2api",
            {
                "service": _svc(),
                "accounts": [{
                    "id": "fl2",
                    "is_active": 1,
                    "at": "present",
                    "at_expires": "",
                    "last_st_refresh_result": "success",
                }],
            },
            now=NOW,
        )
        self.assertEqual(unknown_exp["state"], "unknown")
        self.assertIsNone(product_status.project_routing(unknown_exp)["available_accounts"])

        missing_enabled = product_status.judge_account(
            "grok_web",
            {"id": "40", "provider": "web", "authStatus": "active"},
            service=_svc(),
            now=NOW,
        )
        self.assertFalse(missing_enabled["manually_disabled"])
        self.assertEqual(missing_enabled["state"], "unknown")
        self.assertIsNone(
            product_status.project_routing(
                product_status.judge_product(
                    "grok_web",
                    {"service": _svc(), "accounts": [{"id": "40", "provider": "web", "authStatus": "active"}]},
                    now=NOW,
                )
            )["available_accounts"]
        )


if __name__ == "__main__":
    unittest.main()
