# -*- coding: utf-8 -*-
"""Grok 仅开放 Web/Build：排除 Console，并校正停用/分渠道健康统计。"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from core import grok_adapter
from core.grok_accounts import GrokAccounts, _enrich_grouped_accounts, _group_accounts, _public_account


def _future_iso(hours: int = 2) -> str:
    return (datetime.now(UTC) + timedelta(hours=hours)).replace(microsecond=0).isoformat()


def _write_db(
    path: Path,
    accounts: list[tuple],
    *,
    caps: list[tuple] | None = None,
    routes: list[tuple] | None = None,
    keys: list[tuple] | None = None,
    links: list[tuple] | None = None,
    recovery: list[tuple] | None = None,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        conn.executescript(
            """
            CREATE TABLE provider_accounts (
                id INTEGER PRIMARY KEY,
                provider TEXT,
                enabled INTEGER,
                auth_status TEXT,
                cooldown_until TEXT,
                build_super_entitled INTEGER DEFAULT 0
            );
            CREATE TABLE account_quota_recovery (
                account_id INTEGER PRIMARY KEY,
                status TEXT
            );
            CREATE TABLE account_billing_snapshots (
                account_id INTEGER PRIMARY KEY,
                plan_code TEXT,
                plan_name TEXT,
                monthly_limit REAL DEFAULT 0,
                on_demand_cap REAL DEFAULT 0,
                on_demand_used REAL DEFAULT 0,
                prepaid_balance REAL DEFAULT 0
            );
            CREATE TABLE account_model_capabilities (
                account_id INTEGER,
                upstream_model TEXT
            );
            CREATE TABLE model_routes (
                id INTEGER PRIMARY KEY,
                public_id TEXT,
                provider TEXT,
                upstream_model TEXT,
                capability TEXT,
                origin TEXT,
                enabled INTEGER
            );
            CREATE TABLE model_route_accounts (
                model_route_id INTEGER,
                account_id INTEGER
            );
            CREATE TABLE client_keys (
                id INTEGER PRIMARY KEY,
                enabled INTEGER,
                provider_scope_mask INTEGER
            );
            CREATE TABLE account_provider_links (
                web_account_id INTEGER,
                build_account_id INTEGER
            );
            """
        )
        conn.executemany(
            "INSERT INTO provider_accounts(id, provider, enabled, auth_status, cooldown_until, build_super_entitled) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            accounts,
        )
        conn.executemany(
            "INSERT INTO account_model_capabilities(account_id, upstream_model) VALUES (?, ?)",
            caps or [],
        )
        conn.executemany(
            "INSERT INTO model_routes(id, public_id, provider, upstream_model, capability, origin, enabled) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            routes
            or [
                (1, "Web/grok-chat-fast", "grok_web", "grok-chat-fast", "chat", "catalog", 1),
                (2, "Build/grok-4.7", "grok_build", "grok-4.7", "responses", "discovered", 1),
                (3, "Console/grok-4.7", "grok_console", "grok-4.7", "responses", "catalog", 1),
                (4, "Console/grok-stt", "grok_console", "grok-stt", "stt", "catalog", 1),
            ],
        )
        for row in keys or [(1, 1, 7)]:
            conn.execute(
                "INSERT INTO client_keys(id, enabled, provider_scope_mask) VALUES (?, ?, ?)",
                row,
            )
        for row in links or []:
            conn.execute(
                "INSERT INTO account_provider_links(web_account_id, build_account_id) VALUES (?, ?)",
                row,
            )
        for row in recovery or []:
            conn.execute(
                "INSERT INTO account_quota_recovery(account_id, status) VALUES (?, ?)",
                row,
            )
        conn.commit()
    finally:
        conn.close()


class _ModelsHandler(BaseHTTPRequestHandler):
    models = [
        {"id": "grok-chat-fast"},
        {"id": "grok-4.7"},
        {"id": "grok-stt"},
        {"id": "Console/grok-4.5"},
        {"id": "Web/grok-chat-fast"},
        {"id": "Build/grok-4.7"},
    ]
    ready = True

    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/healthz":
            self._json(200, {"ok": True})
            return
        if self.path == "/readyz":
            if type(self).ready:
                self._json(200, {"ready": True})
            else:
                self._json(503, {"ready": False})
            return
        if self.path == "/v1/models":
            if self.headers.get("Authorization") != "Bearer test-grok-key":
                self._json(401, {"error": {"message": "unauthorized"}})
                return
            self._json(200, {"object": "list", "data": type(self).models})
            return
        self._json(404, {"error": "missing"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self._json(500, {"error": {"message": "paid path should not be called"}})

    def _json(self, status, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class GrokWebBuildOnlyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _ModelsHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        _ModelsHandler.ready = True
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Path(self.temp.name)
        self.db = self.ws / "gateways" / "Grok2API" / "data" / "backend.db"
        self.env = patch.dict(
            os.environ,
            {"PRISMGATE_GROK_API_KEY": "test-grok-key", "PRISMGATE_GROK_CHANNELS": ""},
            clear=False,
        )
        self.env.start()
        os.environ.pop("PRISMGATE_GROK_CHANNELS", None)
        self.gw = patch("core.config.GATEWAYS_DIR", str(self.ws / "gateways"))
        self.gw.start()
        self.app = patch("core.config.APP_DIR", str(self.ws))
        self.app.start()
        self.build = patch.object(grok_adapter, "_managed_build_enabled", return_value=True)
        self.build.start()

    def tearDown(self):
        self.build.stop()
        self.app.stop()
        self.gw.stop()
        self.env.stop()
        self.temp.cleanup()

    def test_historical_console_settings_are_ignored(self):
        settings = self.ws / "settings.json"
        settings.write_text(json.dumps({"grok_channels": ["web", "console", "build"]}), encoding="utf-8")
        self.assertEqual(grok_adapter.enabled_channels(), ("web", "build"))
        self.assertNotIn("console", grok_adapter.enabled_channels())

    def test_console_only_config_does_not_fallback_to_paid_channel(self):
        with patch.dict(os.environ, {"PRISMGATE_GROK_CHANNELS": "console"}, clear=False):
            self.assertEqual(grok_adapter.enabled_channels(), ("web",))
            self.assertNotIn("console", grok_adapter.enabled_channels())
        settings = self.ws / "settings.json"
        settings.write_text(json.dumps({"grok_channels": ["console"]}), encoding="utf-8")
        with patch.object(grok_adapter, "_managed_build_enabled", return_value=False):
            self.assertEqual(grok_adapter.enabled_channels(), ("web",))

    def test_console_accounts_are_excluded_from_hosted_stats_and_catalog(self):
        _write_db(
            self.db,
            [
                (1, "grok_web", 1, "active", None, 0),
                (2, "grok_console", 1, "active", None, 0),
            ],
            caps=[(1, "grok-chat-fast"), (2, "grok-4.7"), (2, "grok-stt")],
        )
        before = self.db.read_bytes()
        summary = grok_adapter.account_summary(str(self.ws))
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["total"], 1)
        self.assertEqual(summary["enabled"], 1)
        self.assertEqual(summary["healthy"], 1)
        self.assertEqual(summary["by_channel"]["web"]["healthy"], 1)
        self.assertNotIn("console", summary["by_channel"])
        self.assertEqual(summary["model_account_counts"].get("console/grok-4.7", 0), 0)
        self.assertNotIn("console", summary.get("route_channels", {}).get("grok-4.7", []))
        self.assertFalse(summary["key_allows"].get("console", False))
        ids = [item["id"] for item in grok_adapter.list_models(self.port, "test-grok-key", str(self.ws))]
        self.assertIn("Web/grok-chat-fast", ids)
        self.assertTrue(all(not mid.startswith("Console/") for mid in ids))
        self.assertEqual(self.db.read_bytes(), before)

    def test_console_only_accounts_do_not_publish_or_route_paid_models(self):
        _write_db(
            self.db,
            [(9, "grok_console", 1, "active", None, 0)],
            caps=[(9, "grok-4.7"), (9, "grok-stt")],
        )
        summary = grok_adapter.account_summary(str(self.ws))
        self.assertEqual(summary["total"], 0)
        self.assertEqual(summary["grouped_total"], 0)
        ids = grok_adapter.list_models(self.port, "test-grok-key", str(self.ws))
        self.assertEqual(ids, [])
        with self.assertRaises(ValueError):
            grok_adapter.qualify_model("Console/grok-4.7")
        with self.assertRaises(ValueError):
            grok_adapter.qualify_model("grok-stt")
        routed = grok_adapter.qualify_model("grok-chat-fast")
        self.assertEqual(routed, "Web/grok-chat-fast")
        self.assertFalse(routed.startswith("Console/"))
        paid = grok_adapter.run_model({"model": "Console/grok-4.7", "prompt": "hi"}, self.port, "test-grok-key")
        self.assertFalse(paid["ok"])
        self.assertIn("Console", paid["error"])
        asr = grok_adapter.transcribe(self.port, "test-grok-key", b"RIFF", "audio/wav", "Console/grok-stt")
        self.assertFalse(asr["ok"])

    def test_disabled_channel_is_not_counted_as_credential_failure(self):
        _write_db(
            self.db,
            [
                (1, "grok_web", 1, "active", None, 0),
                (2, "grok_build", 0, "reauthRequired", None, 0),
            ],
            caps=[(1, "grok-chat-fast")],
            links=[(1, 2)],
        )
        summary = grok_adapter.account_summary(str(self.ws))
        self.assertEqual(summary["total"], 2)
        self.assertEqual(summary["enabled"], 1)
        self.assertEqual(summary["healthy"], 1)
        self.assertEqual(summary["grouped_total"], 1)
        self.assertEqual(summary["grouped_healthy"], 1)
        self.assertEqual(summary["grouped_callable"], 1)
        self.assertEqual(summary["grouped_degraded"], 0)
        probe = grok_adapter.probe_account(self.port, str(self.ws))
        self.assertEqual(probe["state"], "ok")
        self.assertNotIn("异常", probe["summary"])
        self.assertNotIn("过期", probe["detail"])

    def test_single_channel_failure_is_not_masked_by_healthy_peer(self):
        _write_db(
            self.db,
            [
                (1, "grok_web", 1, "active", None, 0),
                (2, "grok_build", 1, "reauthRequired", None, 0),
            ],
            caps=[(1, "grok-chat-fast")],
            links=[(1, 2)],
        )
        summary = grok_adapter.account_summary(str(self.ws))
        self.assertEqual(summary["grouped_total"], 1)
        self.assertEqual(summary["grouped_callable"], 1)
        self.assertEqual(summary["grouped_healthy"], 0)
        self.assertEqual(summary["grouped_degraded"], 1)
        probe = grok_adapter.probe_account(self.port, str(self.ws))
        self.assertEqual(probe["state"], "warn")
        self.assertIn("异常渠道", probe["summary"])

    def test_cooling_quota_and_probing_remain_visible_evidence(self):
        _write_db(
            self.db,
            [
                (1, "grok_web", 1, "active", _future_iso(), 0),
                (2, "grok_build", 1, "active", None, 0),
                (3, "grok_web", 1, "active", None, 0),
            ],
            caps=[(2, "grok-4.7"), (3, "grok-chat-fast")],
            recovery=[(2, "exhausted"), (3, "probing")],
        )
        summary = grok_adapter.account_summary(str(self.ws))
        self.assertEqual(summary["healthy"], 0)
        self.assertEqual(summary["grouped_degraded"], 3)
        probe = grok_adapter.probe_account(self.port, str(self.ws))
        self.assertEqual(probe["state"], "warn")

        cooling = _public_account({
            "id": "1",
            "provider": "grok_web",
            "enabled": True,
            "authStatus": "active",
            "cooldownUntil": _future_iso(),
        })
        exhausted = _public_account({
            "id": "2",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "active",
            "quota": {"status": "waitingReset"},
        })
        probing = _public_account({
            "id": "3",
            "provider": "grok_web",
            "enabled": True,
            "authStatus": "active",
            "quota": {"status": "probing"},
        })
        expired = _public_account({
            "id": "4",
            "provider": "grok_web",
            "enabled": True,
            "authStatus": "reauthRequired",
        })
        self.assertEqual(cooling["status"], "cooling")
        self.assertEqual(exhausted["status"], "quota_exhausted")
        self.assertEqual(probing["status"], "probing")
        self.assertEqual(expired["status"], "expired")

    def test_group_accounts_keep_web_and_build_independent(self):
        grouped = _group_accounts([
            {
                "id": "11",
                "label": "same-person",
                "provider": "web",
                "status": "ok",
                "enabled": True,
                "quota": "—",
                "needs_reauth": False,
                "linked_ids": ["22"],
                "linked_providers": ["build"],
            },
            {
                "id": "22",
                "label": "same-person-build",
                "provider": "build",
                "status": "expired",
                "enabled": True,
                "quota": "—",
                "needs_reauth": True,
                "linked_ids": ["11"],
                "linked_providers": ["web"],
            },
            {
                "id": "33",
                "label": "console-hidden",
                "provider": "console",
                "status": "ok",
                "enabled": True,
                "quota": "—",
                "needs_reauth": False,
                "linked_ids": [],
                "linked_providers": [],
            },
        ])
        self.assertEqual(len(grouped), 1)
        row = grouped[0]
        self.assertTrue(row["web_ready"])
        self.assertFalse(row["build_ready"])
        self.assertEqual(row["web_status"], "ok")
        self.assertEqual(row["build_status"], "expired")
        self.assertEqual(row["status"], "warn")
        self.assertFalse(row["needs_reauth"])
        self.assertNotIn("console", row["providers"])

    def test_disabled_channel_does_not_pollute_group_top_level(self):
        grouped = _group_accounts([
            {
                "id": "11",
                "label": "same-person",
                "provider": "web",
                "status": "ok",
                "enabled": True,
                "quota": "—",
                "needs_reauth": False,
                "linked_ids": ["22"],
                "linked_providers": ["build"],
            },
            {
                "id": "22",
                "label": "same-person-build",
                "provider": "build",
                "status": "expired",
                "enabled": False,
                "quota": "—",
                "needs_reauth": True,
                "linked_ids": ["11"],
                "linked_providers": ["web"],
            },
        ])
        row = grouped[0]
        self.assertEqual(row["status"], "ok")
        self.assertTrue(row["enabled"])
        self.assertTrue(row["web_ready"])
        self.assertFalse(row["build_ready"])
        self.assertFalse(row["build_enabled"])
        self.assertTrue(row["build_needs_reauth"])
        self.assertFalse(row["needs_reauth"])

    def test_enrich_does_not_warn_only_because_peer_is_disabled(self):
        grouped = [{
            "id": "11",
            "web_id": "11",
            "build_id": "22",
            "status": "ok",
            "web_ready": True,
            "build_ready": False,
            "web_enabled": True,
            "build_enabled": False,
            "web_status": "ok",
            "build_status": "ok",
            "web_error": "",
            "build_error": "",
            "plan": "",
            "quota_lines": [],
        }]
        with patch("core.grok_adapter.grok_db_path", return_value=str(self.ws / "missing.db")):
            enriched = _enrich_grouped_accounts(grouped)
        self.assertEqual(enriched[0]["status"], "ok")

    def test_offline_probe_keeps_offline_evidence(self):
        _write_db(self.db, [(1, "grok_web", 1, "active", None, 0)], caps=[(1, "grok-chat-fast")])
        probe = grok_adapter.probe_account(1, str(self.ws))
        self.assertEqual(probe["state"], "err")
        self.assertIn("离线", probe["summary"] + probe["detail"])

    def test_list_hides_console_without_dropping_pagination_or_compat_import(self):
        client = GrokAccounts(port=9)
        public_console = _public_account({
            "id": "33",
            "provider": "grok_console",
            "name": "console-user",
            "enabled": True,
            "authStatus": "active",
        })
        self.assertEqual(public_console["provider"], "console")
        grouped = _group_accounts([public_console])
        self.assertEqual(grouped, [])
        rejected = client.dispatch("import", {"provider": "console", "sso": "historical-console-sso"})
        self.assertFalse(rejected.get("ok"), rejected)
        self.assertIn("Console", str(rejected.get("error") or ""))
        self.assertIn("console", grok_adapter.CHANNEL_PREFIX)
        self.assertIn("grok-stt", grok_adapter.CONSOLE_MODELS)

    def _enrich_build_signals(self, *, cooldown: str | None, recovery: str | None):
        accounts = [
            (10, "grok_web", 1, "active", None, 0),
            (11, "grok_build", 1, "active", cooldown, 0),
        ]
        recovery_rows = [(11, recovery)] if recovery else []
        _write_db(self.db, accounts, caps=[(10, "grok-chat-fast"), (11, "grok-4.7")], links=[(10, 11)], recovery=recovery_rows)
        grouped = [{
            "id": "10",
            "web_id": "10",
            "build_id": "11",
            "status": "ok",
            "web_status": "ok",
            "build_status": "ok",
            "web_ready": True,
            "build_ready": True,
            "web_enabled": True,
            "build_enabled": True,
            "web_cooldown_until": "",
            "build_cooldown_until": "",
            "web_error": "",
            "build_error": "",
        }]
        profiles = self.ws / "web-profiles"
        profiles.mkdir(parents=True, exist_ok=True)
        old_profiles = os.environ.get("PRISMGATE_GROK_PROFILES")
        os.environ["PRISMGATE_GROK_PROFILES"] = str(profiles)
        try:
            from core import grok_auto_heal

            grok_auto_heal._write_state({
                "accounts": {
                    "10": {
                        "last_heal_at": 1700000000,
                        "last_heal_status": "ok",
                        "last_heal_message": "2小时前自动续登成功",
                    }
                }
            })
            with patch("core.grok_adapter.grok_db_path", return_value=str(self.db)):
                return _enrich_grouped_accounts(grouped)[0]
        finally:
            if old_profiles is None:
                os.environ.pop("PRISMGATE_GROK_PROFILES", None)
            else:
                os.environ["PRISMGATE_GROK_PROFILES"] = old_profiles

    def test_enrich_cooldown_only_keeps_cooling_and_heal_history(self):
        cool_until = _future_iso()
        item = self._enrich_build_signals(cooldown=cool_until, recovery=None)
        self.assertTrue(item["web_ready"])
        self.assertEqual(item["web_status"], "ok")
        self.assertFalse(item["build_ready"])
        self.assertEqual(item["build_status"], "cooling")
        self.assertEqual(item["build_cooldown_until"], cool_until)
        self.assertFalse(item.get("build_quota_exhausted"))
        self.assertIn("渠道冷却中", item["build_error"])
        self.assertNotIn("额度耗尽", item["build_error"])
        self.assertEqual(item["status"], "warn")
        self.assertEqual(item["last_heal_status"], "ok")
        self.assertEqual(item["last_heal_message"], "2小时前自动续登成功")

    def test_enrich_quota_exhausted_only_keeps_quota_signal(self):
        item = self._enrich_build_signals(cooldown=None, recovery="exhausted")
        self.assertTrue(item["web_ready"])
        self.assertFalse(item["build_ready"])
        self.assertEqual(item["build_status"], "quota_exhausted")
        self.assertEqual(item.get("build_cooldown_until") or "", "")
        self.assertEqual(item.get("build_quota_recovery"), "exhausted")
        self.assertTrue(item.get("build_quota_exhausted"))
        self.assertIn("额度耗尽等待恢复", item["build_error"])
        self.assertNotIn("渠道冷却中", item["build_error"])
        self.assertEqual(item["status"], "warn")
        self.assertEqual(item["last_heal_message"], "2小时前自动续登成功")

    def test_enrich_cooldown_and_quota_exhausted_keeps_both_signals(self):
        cool_until = _future_iso()
        item = self._enrich_build_signals(cooldown=cool_until, recovery="exhausted")
        public_both = _public_account({
            "id": "11",
            "provider": "grok_build",
            "enabled": True,
            "authStatus": "active",
            "cooldownUntil": cool_until,
            "quota": {"status": "waitingReset"},
        })
        self.assertEqual(public_both["status"], "cooling")
        self.assertEqual(public_both["cooldown_until"], cool_until)
        self.assertTrue(public_both["quota_exhausted"])
        self.assertEqual(public_both["quota"], "等待额度重置")
        self.assertTrue(item["web_ready"])
        self.assertEqual(item["web_status"], "ok")
        self.assertFalse(item["build_ready"])
        self.assertEqual(item["build_status"], "cooling")
        self.assertEqual(item["build_cooldown_until"], cool_until)
        self.assertEqual(item.get("build_quota_recovery"), "exhausted")
        self.assertTrue(item.get("build_quota_exhausted"))
        self.assertIn("渠道冷却中", item["build_error"])
        self.assertIn("额度耗尽等待恢复", item["build_error"])
        self.assertEqual(item["status"], "warn")
        self.assertEqual(item["last_heal_at"], 1700000000)
        self.assertEqual(item["last_heal_status"], "ok")
        self.assertEqual(item["last_heal_message"], "2小时前自动续登成功")


if __name__ == "__main__":
    unittest.main()
