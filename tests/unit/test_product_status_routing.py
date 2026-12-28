# -*- coding: utf-8 -*-
"""B2 路由投影：统一判定接入 count_model_accounts / tier caps。

只用合成 caps 与假 HTTP/临时库，不探测真实服务、不读真实账号。
"""
from __future__ import annotations

import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from core import account_probe, product_status, v1_gateway


NOW = 1_800_000_000.0


def _iso(seconds: float) -> str:
    return (datetime.fromtimestamp(NOW, UTC) + timedelta(seconds=seconds)).isoformat()


def _route_cap(product_id: str, raw_accounts: list[dict], extra: dict | None = None) -> dict:
    cap = dict(extra or {})
    cap["product_routing"] = product_status.project_routing_from_raw(
        product_id,
        raw_accounts,
        service={"running": True},
        now=NOW,
    )
    if "account_count" not in cap:
        avail = cap["product_routing"].get("available_accounts")
        cap["account_count"] = 0 if avail is None else int(avail)
    return cap


class ProductStatusRoutingTests(unittest.TestCase):
    def test_import_cycle_is_absent(self) -> None:
        import core.account_probe as probe
        import core.product_status as status

        self.assertTrue(hasattr(probe, "count_model_accounts"))
        self.assertTrue(hasattr(status, "project_routing_from_raw"))
        self.assertIsNone(probe.count_model_accounts("aistudio2api", "gemini-flash", None))

    def test_summary_cannot_impersonate_raw_records(self) -> None:
        summary = {
            "state": "ok",
            "label": "就绪",
            "healthy": True,
            "usable": True,
            "reason": "ok",
        }
        self.assertFalse(product_status.is_raw_account_record("aistudio2api", summary))
        route = product_status.project_routing_from_raw(
            "aistudio2api",
            [summary],
            service={"running": True},
            now=NOW,
        )
        self.assertTrue(route["unknown"])
        self.assertIsNone(route["available_accounts"])
        cap = {"account_count": 1, "product_routing": route}
        self.assertIsNone(account_probe.count_model_accounts("aistudio2api", "gemini-flash", cap))

        flow_summary = {"state": "err", "label": "离线/停用", "healthy": False, "usable": False, "reason": "inactive"}
        self.assertFalse(product_status.is_raw_account_record("flow2api", flow_summary))
        self.assertIsNone(
            account_probe.count_model_accounts(
                "flow2api",
                "veo_2_fast",
                {"account_count": 1, "product_routing": product_status.project_routing_from_raw("flow2api", [flow_summary], now=NOW)},
            )
        )

    def test_unknown_stays_none_confirmed_zero_is_zero(self) -> None:
        unknown_cap = {
            "account_count": 1,
            "product_routing": product_status.unknown_routing("gemini2api"),
        }
        self.assertIsNone(account_probe.count_model_accounts("gemini2api", "gemini-flash", unknown_cap))

        empty_cap = _route_cap("gemini2api", [])
        self.assertEqual(account_probe.count_model_accounts("gemini2api", "gemini-flash", empty_cap), 0)

        disabled = _route_cap(
            "flow2api",
            [{
                "id": "fl",
                "is_active": 0,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "success",
                "ban_reason": "",
            }],
            extra={"paid_account_count": 0, "ultra_account_count": 0, "tier1p5_account_count": 0},
        )
        self.assertEqual(account_probe.count_model_accounts("flow2api", "veo_2_fast", disabled), 0)

        legacy = {"account_count": 4, "paid_account_count": 1, "ultra_account_count": 0, "tier1p5_account_count": 0}
        self.assertEqual(account_probe.count_model_accounts("flow2api", "veo_3_1080p", legacy), 1)
        self.assertEqual(account_probe.count_model_accounts("flow2api", "veo_2_fast", legacy), 4)

    def test_vids_audio_speech_mapping_and_single_modality(self) -> None:
        raw = [{
            "id": "vd",
            "is_active": 1,
            "status": "ready",
            "quota_image_available": 3,
            "quota_video_available": 0,
            "quota_speech_available": 2,
        }]
        cap = _route_cap("vids2api", raw, extra={"account_count": 1, "quota_account_counts": {"image": 1, "video": 0, "audio": 1}})
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-img", cap, category="image"), 1)
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-vid", cap, category="video"), 0)
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-tts", cap, category="audio"), 1)
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-tts", cap, category="speech"), 1)

        avail = v1_gateway._resolve_model_availability(
            "vids2api",
            "vids-vid",
            "video",
            {"vids2api": cap},
            {},
            NOW,
        )
        self.assertEqual(avail["available_accounts"], 0)
        speech = v1_gateway._resolve_model_availability(
            "vids2api",
            "vids-tts",
            "speech",
            {"vids2api": cap},
            {},
            NOW,
        )
        self.assertEqual(speech["available_accounts"], 1)

        legacy = {"account_count": 2, "quota_account_counts": {"image": 1, "video": 2, "audio": 2}}
        self.assertEqual(account_probe.count_model_accounts("vids2api", "vids-tts", legacy, category="speech"), 2)

    def test_muse_video_cooldown_keeps_image_route(self) -> None:
        raw = [
            {
                "id": "m1",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
                "video_cooldown_until": int(NOW + 600),
            },
            {
                "id": "m2",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
            },
        ]
        cap = _route_cap("muse2api", raw, extra={"account_count": 2, "video_account_count": 1})
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-image", cap, category="image"), 2)
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-spark", cap, category="chat"), 2)
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-video-2.0", cap, category="video"), 1)
        image = v1_gateway._resolve_model_availability("muse2api", "muse-image", "image", {"muse2api": cap}, {}, NOW)
        video = v1_gateway._resolve_model_availability("muse2api", "muse-video-2.0", "video", {"muse2api": cap}, {}, NOW)
        self.assertEqual(image["available_accounts"], 2)
        self.assertEqual(video["available_accounts"], 1)

    def test_aistudio_per_model_cooldown_is_preserved(self) -> None:
        raw = [{
            "id": "ai",
            "enabled": True,
            "state": "ready",
            "callable_models": ["gemini-flash", "imagen"],
            "cookie_days": 20,
            "cooldowns": {"imagen": {"until": _iso(180)}},
        }]
        cap = _route_cap(
            "aistudio2api",
            raw,
            extra={"account_count": 1, "model_account_counts": {"gemini-flash": 1, "imagen": 1}},
        )
        self.assertEqual(cap["product_routing"]["model_account_counts"]["gemini-flash"], 1)
        self.assertNotIn("imagen", cap["product_routing"]["model_account_counts"])
        self.assertEqual(account_probe.count_model_accounts("aistudio2api", "gemini-flash", cap), 1)
        self.assertEqual(account_probe.count_model_accounts("aistudio2api", "imagen", cap), 0)
        flash = v1_gateway._resolve_model_availability(
            "aistudio2api", "gemini-flash", "text", {"aistudio2api": cap}, {}, NOW
        )
        imagen = v1_gateway._resolve_model_availability(
            "aistudio2api", "imagen", "image", {"aistudio2api": cap}, {}, NOW
        )
        self.assertEqual(flash["available_accounts"], 1)
        self.assertEqual(imagen["available_accounts"], 0)

        legacy = {
            "account_count": 4,
            "model_account_counts": {"gemini-nano-banana-3": 1, "gemini-2.5-flash": 4},
        }
        self.assertEqual(account_probe.count_model_accounts("aistudio2api", "gemini-nano-banana-3", legacy), 1)

    def test_grok_web_build_are_independent_and_console_excluded(self) -> None:
        raw = [
            {
                "id": "10",
                "provider": "grok_web",
                "enabled": True,
                "auth_status": "active",
                "cooldown_until": _iso(600),
            },
            {
                "id": "11",
                "provider": "grok_build",
                "enabled": True,
                "auth_status": "active",
            },
            {
                "id": "99",
                "provider": "grok_console",
                "enabled": True,
                "auth_status": "active",
            },
        ]
        web_rows = product_status._grok_rows_for_channel(raw, "web")
        build_rows = product_status._grok_rows_for_channel(raw, "build")
        self.assertEqual(len(web_rows), 1)
        self.assertEqual(len(build_rows), 1)
        cap = {
            "account_count": 1,
            "model_account_counts": {"build/grok-4.7": 1, "web/grok-chat-fast": 1},
            "product_routing": {
                "product_id": "grok2api",
                "raw_records": True,
                "unknown": False,
                "available_accounts": 1,
                "channels": {
                    "web": product_status.project_routing_from_raw("grok_web", web_rows, service={"running": True}, now=NOW),
                    "build": product_status.project_routing_from_raw("grok_build", build_rows, service={"running": True}, now=NOW),
                },
            },
        }
        self.assertEqual(account_probe.count_model_accounts("grok2api", "Web/grok-chat-fast", cap), 0)
        self.assertEqual(account_probe.count_model_accounts("grok2api", "Build/grok-4.7", cap), 1)
        self.assertEqual(account_probe.count_model_accounts("grok2api", "Console/grok-4.7", cap), 0)
        web = v1_gateway._resolve_model_availability(
            "grok2api", "Web/grok-chat-fast", "text", {"grok2api": cap}, {}, NOW
        )
        build = v1_gateway._resolve_model_availability(
            "grok2api", "Build/grok-4.7", "text", {"grok2api": cap}, {}, NOW
        )
        self.assertEqual(web["available_accounts"], 0)
        self.assertEqual(build["available_accounts"], 1)

        unknown_grok = {
            "account_count": 2,
            "model_account_counts": {"build/grok-4.7": 2},
            "product_routing": {"unknown": True, "available_accounts": None, "channels": {}},
        }
        self.assertIsNone(account_probe.count_model_accounts("grok2api", "Build/grok-4.7", unknown_grok))

    def test_get_gateway_tier_capabilities_overlays_raw_without_extra_probe(self) -> None:
        ais_accounts = [{
            "label": "synth-ai",
            "enabled": True,
            "state": "ready",
            "callable_models": ["gemini-flash", "imagen"],
            "cooldowns": {"imagen": {"until": _iso(120)}},
        }]
        muse_accounts = [{
            "id": "m1",
            "enabled": True,
            "ok": True,
            "essential_ok": True,
            "cookie_count": 4,
            "expires_at": int(NOW + 86400),
            "video_cooldown_until": int(NOW + 600),
        }]

        def fake_http(port, path, headers=None, timeout=3.0):
            if port == 2048:
                return {"accounts": ais_accounts}
            if port == 8007:
                raise OSError("gemini offline in simulation")
            if port == 18610:
                return {"accounts": muse_accounts}
            raise OSError(f"unexpected port {port}")

        with patch.object(account_probe, "_http_get_json", side_effect=fake_http), \
             patch.object(account_probe, "_get_google_tier_map", return_value={}), \
             patch.object(account_probe.time, "time", return_value=NOW), \
             patch("core.grok_adapter.account_summary", return_value={"ok": False}), \
             patch("core.grok_adapter.is_configured", return_value=True), \
             patch("core.grok_adapter.enabled_channels", return_value=("web", "build")):
            caps = account_probe.get_gateway_tier_capabilities("", force_refresh=True, get_api_key=lambda _sid: "k")

        self.assertIn("product_routing", caps["aistudio2api"])
        self.assertTrue(caps["aistudio2api"]["product_routing"]["raw_records"])
        self.assertEqual(account_probe.count_model_accounts("aistudio2api", "gemini-flash", caps["aistudio2api"]), 1)
        self.assertEqual(account_probe.count_model_accounts("aistudio2api", "imagen", caps["aistudio2api"]), 0)
        self.assertNotIn("gemini2api", caps)
        self.assertIsNone(account_probe.count_model_accounts("gemini2api", "gemini-flash", caps.get("gemini2api")))
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-image", caps["muse2api"], category="image"), 1)
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-video-2.0", caps["muse2api"], category="video"), 0)
        self.assertNotIn("grok2api", caps)


if __name__ == "__main__":
    unittest.main()
