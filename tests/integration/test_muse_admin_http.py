# -*- coding: utf-8 -*-
"""POST /api/muse-accounts/{action} 独立集成测试：安全约束、会话校验、缓存刷新与离线/插件导入恢复。

全程使用临时目录、临时端口与假 Muse2API 服务，不接触真实账号/配置/现有客户端/真实上游。
"""
from __future__ import annotations

import json
import socket
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from tests.compat import http_host as app
from core import account_probe, grok_adapter, model_catalog, model_health, v1_gateway
from core.muse_accounts import (
    ACCOUNT_WHITELIST_FIELDS,
    MuseAccounts,
    MuseKeepaliveTracker,
)
from core.muse_admin_http import MuseAdminSessions
from tests.unit.test_muse_accounts import FAKE_API_KEY, FAKE_COOKIE, _FakeMuseServerState, _make_handler


def _unused_local_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class MuseAdminHttpIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_muse_http_")
        self.addCleanup(self.tmp.cleanup)

        self.muse_state = _FakeMuseServerState()
        self.muse_server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self.muse_state))
        self.addCleanup(self.muse_server.server_close)
        self.muse_thread = threading.Thread(target=self.muse_server.serve_forever, args=(0.02,), daemon=True)
        self.muse_thread.start()
        self.addCleanup(self.muse_thread.join, 2)
        self.addCleanup(self.muse_server.shutdown)
        self.muse_port = self.muse_server.server_address[1]

        self.tracker = MuseKeepaliveTracker()
        self.account_cache: dict[str, dict] = {}
        self.seq_bumps: list[int] = []
        self.active_port = self.muse_port

        def on_sync(raw_accounts, *, changed=False, offline=False, now=None):
            cur = float(now if now is not None else time.time())
            prev = self.account_cache.get("muse2api") or {}
            if raw_accounts is not None:
                summary = account_probe.summarize_muse_accounts(
                    raw_accounts,
                    workspace_dir=self.tmp.name,
                    now=cur,
                )
                self.account_cache["muse2api"] = summary
                if changed or prev.get("summary") != summary.get("summary"):
                    self.seq_bumps.append(1)
            elif offline:
                if prev.get("state") != "offline":
                    self.account_cache["muse2api"] = {"state": "offline", "summary": "未运行", "detail": "", "checked_at": cur}
                    self.seq_bumps.append(1)

        def factory():
            return MuseAccounts(
                port=self.active_port,
                api_key_getter=lambda: FAKE_API_KEY,
                workspace_dir=self.tmp.name,
                keepalive_tracker=self.tracker,
                timeout=3.5,
                test_timeout=3.5,
                keepalive_timeout=3.5,
                keepalive_all_timeout=3.5,
            )

        self.sessions = MuseAdminSessions(factory=factory, on_sync=on_sync)
        self.enterContext(patch.object(app, "_MUSE_SESSIONS", self.sessions))
        self.enterContext(patch.object(app, "_ACCOUNT_CACHE", self.account_cache))
        self.enterContext(patch.object(model_health, "PATH", f"{self.tmp.name}/health.json"))
        self.enterContext(patch.object(model_health, "LIFECYCLE_PATH", f"{self.tmp.name}/lifecycle.json"))
        self.enterContext(patch.object(v1_gateway.gm_config, "WORKSPACE_DIR", self.tmp.name))
        account_probe.invalidate_tier_capabilities_cache()
        model_catalog.invalidate_models_cache("muse2api")
        v1_gateway.invalidate_model_index()

        self.pg_server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(self.pg_server.server_close)
        self.pg_thread = threading.Thread(target=self.pg_server.serve_forever, args=(0.02,), daemon=True)
        self.pg_thread.start()
        self.addCleanup(self.pg_thread.join, 2)
        self.addCleanup(self.pg_server.shutdown)
        self.pg_port = self.pg_server.server_address[1]

    def _request(
        self,
        action: str,
        *,
        cookie: str = "",
        payload=None,
        raw_body: bytes | None = None,
        expected_status: int = 200,
        method: str = "POST",
        **headers,
    ) -> tuple[dict, str, dict[str, str]]:
        conn = HTTPConnection("127.0.0.1", self.pg_port, timeout=4)
        try:
            req_headers = {
                "Origin": f"http://127.0.0.1:{self.pg_port}",
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/json",
            }
            if cookie:
                req_headers["Cookie"] = cookie
            req_headers.update(headers)
            body = raw_body if raw_body is not None else json.dumps({} if payload is None else payload).encode("utf-8")
            conn.request(method, f"/api/muse-accounts/{action}", body=body, headers=req_headers)
            resp = conn.getresponse()
            self.assertEqual(resp.status, expected_status, f"action={action} status={resp.status}")
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            raw = resp.read()
            self.assertNotIn(FAKE_API_KEY.encode("utf-8"), raw)
            self.assertNotIn(FAKE_COOKIE.encode("utf-8"), raw)
            data = json.loads(raw.decode("utf-8")) if raw else {}
            set_cookie = resp.getheader("Set-Cookie", "")
            cookie_pair = set_cookie.split(";", 1)[0] if set_cookie else ""
            return data, cookie_pair, resp_headers
        finally:
            conn.close()

    def test_security_guards_cors_isolation_and_session_lifecycle(self) -> None:
        # 1. Host / Origin / Sec-Fetch-Site / Content-Type / 长度 / JSON 格式 / 未知动作 / 禁止传凭证
        self._request("list", expected_status=403, Origin="https://external.invalid")
        self._request("list", expected_status=403, Host="external.invalid")
        self._request("list", expected_status=403, **{"Sec-Fetch-Site": "cross-site"})
        self._request("list", expected_status=415, **{"Content-Type": "text/plain"})
        self._request("list", expected_status=400, payload=[])
        self._request("list", expected_status=413, payload={"label": "x" * 65536})
        self._request("import", expected_status=404)
        self._request("add", expected_status=404)
        self._request("cookies", expected_status=404)

        # OPTIONS 预检不开放 CORS（管理端点禁止跨域）
        conn = HTTPConnection("127.0.0.1", self.pg_port, timeout=4)
        try:
            conn.request("OPTIONS", "/api/muse-accounts/list", headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
            })
            opt_resp = conn.getresponse()
            opt_resp.read()
            self.assertIsNone(opt_resp.getheader("Access-Control-Allow-Origin"))
        finally:
            conn.close()

        # 2. 未建立会话直接调用写操作/保活/测试必须返回 401
        for act, body in (
            ("rename", {"id": "acc001", "label": "x"}),
            ("enable", {"id": "acc001", "enabled": False}),
            ("delete", {"id": "acc004"}),
            ("test", {"id": "acc001"}),
            ("keepalive", {"id": "acc001"}),
            ("keepalive-all", {}),
        ):
            data, _, hdrs = self._request(act, payload=body, expected_status=401)
            self.assertEqual(data["ok"], False)
            self.assertEqual(hdrs.get("cache-control"), "no-store")

        # 3. list 建立 HttpOnly + SameSite=Strict 会话 Cookie 并返回严格白名单字段
        data, cookie, hdrs = self._request("list", expected_status=200)
        self.assertTrue(data["ok"])
        self.assertEqual(set(data.keys()), {"ok", "accounts", "extension_url", "admin_url", "checked_at"})
        self.assertEqual(data["extension_url"], f"http://127.0.0.1:{self.muse_port}/admin/extension")
        self.assertEqual(data["admin_url"], f"http://127.0.0.1:{self.muse_port}/")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        set_cookie_full = hdrs.get("set-cookie", "")
        self.assertIn("pg_muse_session=", set_cookie_full)
        self.assertIn("HttpOnly", set_cookie_full)
        self.assertIn("SameSite=Strict", set_cookie_full)
        self.assertIn("Path=/api/muse-accounts/", set_cookie_full)
        for row in data["accounts"]:
            self.assertEqual(tuple(row.keys()), ACCOUNT_WHITELIST_FIELDS)

        # 4. 禁止经 PrismGate 传递凭证（即使已持有效会话）
        cred_err, _, _ = self._request(
            "rename",
            cookie=cookie,
            payload={"id": "acc001", "label": "ok", "cookies": {"hatch_vml": "secret"}},
            expected_status=400,
        )
        self.assertFalse(cred_err["ok"])
        self.assertIn("原生插件", cred_err["error"])

        # 5. 有效会话允许执行 rename/enable/delete/test/keepalive/keepalive-all
        ren, _, _ = self._request("rename", cookie=cookie, payload={"id": "acc001", "label": "主号-新"})
        self.assertTrue(ren["ok"])
        self.assertEqual({r["id"]: r["label"] for r in ren["accounts"]}["acc001"], "主号-新")

        # 6. 会话超时失效 (401)
        with patch("core.muse_admin_http.time.monotonic", return_value=10**12):
            self._request("rename", cookie=cookie, payload={"id": "acc001", "label": "过期"}, expected_status=401)

        # 7. invalidate_all() 撤销全部会话（例如后台凭据更新后）
        self.sessions.invalidate_all()
        self._request("keepalive-all", cookie=cookie, expected_status=401)

        # 8. 重新 list 可恢复新会话
        _, new_cookie, _ = self._request("list", expected_status=200)
        self.assertTrue(new_cookie)
        self.assertNotEqual(new_cookie, cookie)
        ka, _, _ = self._request("keepalive-all", cookie=new_cookie, expected_status=200)
        self.assertTrue(ka["ok"])

    def test_plugin_import_and_mutations_refresh_homepage_and_routing_cache(self) -> None:
        # 初始状态：Muse2API 只有 0 个账号
        self.muse_state.accounts = []
        services = [{"id": "muse2api", "name": "Muse2API", "port": self.muse_port}]
        muse_models = [
            model_catalog.classify_model_meta("muse2api", "muse-spark", "Muse Spark"),
            model_catalog.classify_model_meta("muse2api", "muse-image-2.0", "Muse Image 2.0"),
            model_catalog.classify_model_meta("muse2api", "muse-video-2.0", "Muse Video 2.0"),
        ]

        def fake_listing(service_id, _services, _get_key, force_refresh=False):
            return {"ok": True, "models": list(muse_models), "counts": {"all": len(muse_models)}}

        def fake_probe_http(port, path, headers=None, timeout=1.5):
            if port == 18610 and path == "/admin/status":
                return {"accounts": list(self.muse_state.accounts)}
            raise RuntimeError("offline")

        with (
            patch.object(account_probe, "_http_get_json", side_effect=fake_probe_http),
            patch.object(model_catalog, "list_service_models", side_effect=fake_listing),
            patch.object(grok_adapter, "is_configured", return_value=False),
            patch.object(grok_adapter, "account_summary", return_value={"ok": False, "total": 0}),
        ):
            # 1. 先预热路由缓存：0 账号 -> auto/image-best 与 auto/video-best 均不可用 (503)
            caps0 = account_probe.get_gateway_tier_capabilities(self.tmp.name, force_refresh=True, get_api_key=lambda _: FAKE_API_KEY)
            self.assertEqual(caps0["muse2api"]["account_count"], 0)
            with self.assertRaises(v1_gateway.V1Error) as ctx_img:
                v1_gateway.resolve_model_candidates("auto/image-best", services, lambda _: FAKE_API_KEY, tier_caps=caps0)
            self.assertEqual(ctx_img.exception.status, 503)

            # 首次 list 获取会话，首页缓存记为 0 账号
            res0, cookie, _ = self._request("list", expected_status=200)
            self.assertEqual(res0["accounts"], [])
            self.assertEqual(self.account_cache["muse2api"]["total"], 0)

            # 连续无变化 list 不重复失效路由缓存
            with (
                patch("core.muse_admin_http.invalidate_models_cache") as inv_models,
                patch("core.muse_admin_http.invalidate_model_index") as inv_index,
                patch.object(account_probe, "invalidate_tier_capabilities_cache") as inv_caps,
            ):
                self._request("list", cookie=cookie, expected_status=200)
                inv_models.assert_not_called()
                inv_index.assert_not_called()
                inv_caps.assert_not_called()

            # 2. 模拟用户通过 Muse2API 原生插件导入了一个视频冷却中的可用账号（仅影响 video，不影响 image）
            now = int(time.time())
            self.muse_state.accounts = [{
                "id": "plug01",
                "label": "插件导入号",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 5,
                "expires_at": now + 20 * 86400,
                "video_cooldown_until": now + 3600,
                "video_cooldown_left": 3600,
                "one_tap_due": False,
                "last_keepalive": now - 60,
                "checked_at": now - 60,
            }]
            # 用户回到控制台点击刷新（调用 list）：必须检测到变化并立即刷新首页缓存与全部路由缓存
            bumps_before = len(self.seq_bumps)
            with (
                patch("core.muse_admin_http.invalidate_models_cache", wraps=model_catalog.invalidate_models_cache) as inv_models,
                patch("core.muse_admin_http.invalidate_model_index", wraps=v1_gateway.invalidate_model_index) as inv_index,
                patch.object(account_probe, "invalidate_tier_capabilities_cache", wraps=account_probe.invalidate_tier_capabilities_cache) as inv_caps,
            ):
                res_imp, _, _ = self._request("list", cookie=cookie, expected_status=200)
                inv_models.assert_called_once_with("muse2api")
                inv_index.assert_called_once()
                inv_caps.assert_called_once()
            self.assertGreater(len(self.seq_bumps), bumps_before)
            self.assertEqual(len(res_imp["accounts"]), 1)
            self.assertEqual(res_imp["accounts"][0]["state"], "warn")
            self.assertTrue(res_imp["accounts"][0]["usable"])
            self.assertFalse(res_imp["accounts"][0]["video_usable"])
            self.assertEqual(self.account_cache["muse2api"]["active"], 1)
            self.assertEqual(self.account_cache["muse2api"]["video_active"], 0)

            # 路由缓存已自动清空，此时不传 force_refresh 也能立刻拿到最新能力：生图可路由，视频仍不可用
            caps1 = account_probe.get_gateway_tier_capabilities(self.tmp.name, force_refresh=False, get_api_key=lambda _: FAKE_API_KEY)
            self.assertEqual(caps1["muse2api"]["account_count"], 1)
            self.assertEqual(caps1["muse2api"]["video_account_count"], 0)
            cands_img = v1_gateway.resolve_model_candidates("auto/image-best", services, lambda _: FAKE_API_KEY, tier_caps=caps1)
            self.assertEqual((cands_img[0][0], cands_img[0][1]), ("muse2api", "muse-image-2.0"))
            cands_chat = v1_gateway.resolve_model_candidates("auto/chat-best", services, lambda _: FAKE_API_KEY, tier_caps=caps1)
            self.assertEqual((cands_chat[0][0], cands_chat[0][1]), ("muse2api", "muse-spark"))
            with self.assertRaises(v1_gateway.V1Error) as ctx_vid:
                v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: FAKE_API_KEY, tier_caps=caps1)
            self.assertEqual(ctx_vid.exception.status, 503)

            # 3. test 返回 HTTP 200 + ok:false（认证失效）不得报成功，且立即更新首页缓存并清空路由缓存
            self.muse_state.test_outcomes["plug01"] = {"ok": False}
            fail_test, _, _ = self._request("test", cookie=cookie, payload={"id": "plug01"}, expected_status=400)
            self.assertFalse(fail_test["ok"])
            self.assertEqual(self.account_cache["muse2api"]["active"], 0)
            self.assertEqual(self.account_cache["muse2api"]["state"], "err")
            caps2 = account_probe.get_gateway_tier_capabilities(self.tmp.name, force_refresh=False, get_api_key=lambda _: FAKE_API_KEY)
            self.assertEqual(caps2["muse2api"]["account_count"], 0)

            # 4. keepalive-all busy 不得报成功 (409)
            self.muse_state.keepalive_all_busy = True
            busy, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=409)
            self.assertFalse(busy["ok"])
            self.muse_state.keepalive_all_busy = False

            # 5. 插件重新导入恢复（且无视频冷却），单号保活后生图和视频全部恢复可路由
            self.muse_state.accounts[0]["video_cooldown_until"] = None
            self.muse_state.accounts[0]["video_cooldown_left"] = 0
            self.muse_state.keepalive_outcomes["plug01"] = {"ok": True}
            rec, _, _ = self._request("keepalive", cookie=cookie, payload={"id": "plug01"}, expected_status=200)
            self.assertTrue(rec["ok"])
            self.assertEqual(rec["accounts"][0]["state"], "ok")
            self.assertTrue(rec["accounts"][0]["video_usable"])
            self.assertEqual(self.account_cache["muse2api"]["active"], 1)
            self.assertEqual(self.account_cache["muse2api"]["video_active"], 1)
            caps3 = account_probe.get_gateway_tier_capabilities(self.tmp.name, force_refresh=False, get_api_key=lambda _: FAKE_API_KEY)
            cands_vid = v1_gateway.resolve_model_candidates("auto/video-best", services, lambda _: FAKE_API_KEY, tier_caps=caps3)
            self.assertEqual((cands_vid[0][0], cands_vid[0][1]), ("muse2api", "muse-video-2.0"))

    def test_offline_marks_homepage_offline_and_recovers_when_service_returns(self) -> None:
        # 先正常 list 建立会话
        res, cookie, _ = self._request("list", expected_status=200)
        self.assertTrue(res["ok"])
        self.assertEqual(self.account_cache["muse2api"]["total"], 4)

        # 切换到未监听端口模拟 Muse2API 离线（需要新建会话客户端指向离线端口）
        self.active_port = _unused_local_port()
        self.sessions.invalidate_all()
        off_res, off_cookie, _ = self._request("list", expected_status=503)
        self.assertFalse(off_res["ok"])
        self.assertIn("Muse2API", off_res["error"])
        self.assertEqual(self.account_cache["muse2api"]["state"], "offline")

        # 服务恢复上线：再次 list 立即恢复首页缓存
        self.active_port = self.muse_port
        self.sessions.invalidate_all()
        back_res, _, _ = self._request("list", expected_status=200)
        self.assertTrue(back_res["ok"])
        self.assertEqual(self.account_cache["muse2api"]["total"], 4)
        self.assertEqual(self.account_cache["muse2api"]["active"], 2)

    def test_app_on_muse_accounts_sync_updates_fast_status_and_seq(self) -> None:
        now = int(time.time())
        seq_before = app._STATE_SEQ
        with (
            patch.object(app, "WORKSPACE_DIR", self.tmp.name),
            patch.object(app, "_ACCOUNT_CACHE", self.account_cache),
            patch.object(app, "_RUNTIME_CACHE", {"muse2api": {"running": True, "pid": 1234, "mem_mb": 10.0}}),
        ):
            app._on_muse_accounts_sync(
                [{
                    "id": "sync01",
                    "label": "同步号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 5,
                    "expires_at": now + 10 * 86400,
                    "video_cooldown_until": now + 1800,
                }],
                changed=True,
                now=now,
            )
            self.assertGreater(app._STATE_SEQ, seq_before)
            status = app.get_fast_status()
            muse_svc = next(s for s in status["services"] if s["id"] == "muse2api")
            self.assertEqual(muse_svc["account"]["total"], 1)
            self.assertEqual(muse_svc["account"]["active"], 1)
            self.assertEqual(muse_svc["account"]["video_active"], 0)

            seq_mid = app._STATE_SEQ
            app._on_muse_accounts_sync(None, changed=True, offline=True, now=now + 5)
            self.assertGreater(app._STATE_SEQ, seq_mid)
            self.assertEqual(self.account_cache["muse2api"]["state"], "offline")

    def test_http_keepalive_all_summary_partial_whitelist_and_single_busy_snapshot_sync(self) -> None:
        now = int(time.time())
        self.muse_state.accounts.append({
            "id": "acc005",
            "label": "临时异常号",
            "enabled": True,
            "ok": True,
            "essential_ok": True,
            "cookie_count": 5,
            "expires_at": now + 10 * 86400,
            "last_keepalive": now - 600,
            "checked_at": now - 600,
            "note": "会话有效",
        })
        listed, cookie, _ = self._request("list", expected_status=200)
        self.assertNotIn("summary", listed)
        self.assertNotIn("partial", listed)

        # 1. keepalive-all 全局 busy 仍返回 HTTP 409
        self.muse_state.keepalive_all_busy = True
        global_busy, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=409)
        self.assertEqual(set(global_busy.keys()), {"ok", "error"})
        self.assertFalse(global_busy["ok"])
        self.muse_state.keepalive_all_busy = False

        # 2. keepalive-all 混合结果（成功 + 跳过 + 失败 + 未确认）透过 HTTP 白名单返回 summary 与 partial:true
        self.muse_state.keepalive_outcomes = {
            "acc001": {"ok": True},
            "acc002": {"skipped": True},
            "acc004": {"ok": False},
            "acc005": {"ok": False, "transient": True, "cookies_rotated": True},
        }
        ka_partial, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=200)
        self.assertTrue(ka_partial["ok"])
        self.assertEqual(
            set(ka_partial.keys()),
            {"ok", "accounts", "extension_url", "admin_url", "checked_at", "summary", "partial"},
        )
        self.assertEqual(
            ka_partial["summary"],
            {"succeeded": 1, "failed": 1, "busy": 0, "skipped": 1, "unknown": 1},
        )
        self.assertIs(ka_partial["partial"], True)

        # 3. 仅有未确认（unknown）无 confirmed failed 时也必须标 partial:true，绝不静默全成功
        acc4 = self.muse_state.find("acc004")
        assert acc4 is not None
        acc4["expires_at"] = now + 15 * 86400
        acc4["essential_ok"] = True
        acc4["cookie_count"] = 5
        self.muse_state.keepalive_outcomes = {
            "acc001": {"ok": True},
            "acc002": {"ok": True},
            "acc004": {"ok": True},
            "acc005": {"ok": False, "transient": True},
        }
        ka_unknown_only, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=200)
        self.assertEqual(
            ka_unknown_only["summary"],
            {"succeeded": 3, "failed": 0, "busy": 0, "skipped": 0, "unknown": 1},
        )
        self.assertIs(ka_unknown_only["partial"], True)

        # 4. 全成功（含 skipped）时 partial:false
        self.muse_state.keepalive_outcomes = {
            "acc001": {"ok": True},
            "acc002": {"skipped": True},
            "acc004": {"ok": True},
            "acc005": {"ok": True},
        }
        ka_clean, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=200)
        self.assertEqual(
            ka_clean["summary"],
            {"succeeded": 3, "failed": 0, "busy": 0, "skipped": 1, "unknown": 0},
        )
        self.assertIs(ka_clean["partial"], False)

        # 5. 单号 busy (409) 时同步最新快照到首页缓存，且动作忙碌绝不改变该账号健康态
        # 先在 Muse2API 中模拟插件新导入一个账号 acc006，再对健康账号 acc001 发起 busy 的单号保活
        self.muse_state.accounts.append({
            "id": "acc006",
            "label": "新导入号-G",
            "enabled": True,
            "ok": True,
            "essential_ok": True,
            "cookie_count": 5,
            "expires_at": now + 18 * 86400,
            "last_keepalive": None,
            "checked_at": None,
        })
        self.muse_state.keepalive_outcomes["acc001"] = {"ok": False, "busy": True}
        orig_acc1_ka = {r["id"]: r for r in ka_clean["accounts"]}["acc001"]["last_keepalive_at"]
        busy_single, _, _ = self._request("keepalive", cookie=cookie, payload={"id": "acc001"}, expected_status=409)
        self.assertFalse(busy_single["ok"])
        self.assertEqual(set(busy_single.keys()), {"ok", "error"})
        # 首页缓存已同步到包含 acc006 的最新快照，且 acc001 健康态仍为 ok（未被 busy 降级）
        self.assertEqual(self.account_cache["muse2api"]["total"], 6)
        self.assertIn("acc006", self.account_cache["muse2api"]["per_account"])
        self.assertEqual(self.account_cache["muse2api"]["per_account"]["acc001"]["state"], "ok")
        self.assertTrue(self.account_cache["muse2api"]["per_account"]["acc001"]["usable"])
        # 随后 list 核对 acc001 健康态与上次成功时间保持不变，仅 last_keepalive_status 为 busy
        after_list, _, _ = self._request("list", cookie=cookie, expected_status=200)
        acc1_after = {r["id"]: r for r in after_list["accounts"]}["acc001"]
        self.assertEqual(acc1_after["state"], "ok")
        self.assertTrue(acc1_after["usable"])
        self.assertTrue(acc1_after["video_usable"])
        self.assertEqual(acc1_after["last_keepalive_at"], orig_acc1_ka)
        self.assertEqual(acc1_after["last_keepalive_status"], "busy")

    def test_http_summary_whitelist_strips_extra_or_negative_fields(self) -> None:
        class _DirtySummaryClient:
            port = 18610

            def dispatch(self, action, payload):
                return {
                    "ok": True,
                    "accounts": [],
                    "checked_at": 1700000000,
                    "summary": {
                        "succeeded": 2,
                        "failed": -3,
                        "busy": True,
                        "skipped": 1,
                        "unknown": 1,
                        "secret_field": "should-never-leak",
                    },
                    "partial": False,
                }

        dirty_sessions = MuseAdminSessions(factory=_DirtySummaryClient)
        with patch.object(app, "_MUSE_SESSIONS", dirty_sessions):
            _, cookie, _ = self._request("list", expected_status=200)
            res, _, _ = self._request("keepalive-all", cookie=cookie, expected_status=200)
            self.assertEqual(
                res["summary"],
                {"succeeded": 2, "failed": 0, "busy": 0, "skipped": 1, "unknown": 1},
            )
            self.assertNotIn("secret_field", res["summary"])
            # 即使底层错标 partial=False，只要 unknown>0 HTTP 层仍强制标 partial=True
            self.assertIs(res["partial"], True)

    def test_client_disconnect_handled_locally_without_swallowing_other_errors(self) -> None:
        import io
        from unittest.mock import MagicMock

        class _FakeHeaders(dict):
            def get_content_type(self):
                return "application/json"

        class _DisconnectWriter:
            def __init__(self, exc: Exception) -> None:
                self._exc = exc

            def write(self, _data: bytes) -> int:
                raise self._exc

        def _make_handler_with_writer(exc: Exception):
            body = b"{}"
            h = MagicMock()
            h.headers = _FakeHeaders({
                "Host": "127.0.0.1:18999",
                "Origin": "http://127.0.0.1:18999",
                "Sec-Fetch-Site": "same-origin",
                "Content-Length": str(len(body)),
            })
            h.rfile = io.BytesIO(body)
            h.wfile = _DisconnectWriter(exc)
            h.server = MagicMock(server_port=18999)
            return h

        # 正常客户端断开（WinError 10053 / BrokenPipe / ConnectionReset）应局部静默结束
        for exc in (
            ConnectionAbortedError(10053, "Software caused connection abort"),
            BrokenPipeError("broken pipe"),
            ConnectionResetError("connection reset"),
        ):
            self.sessions.handle(_make_handler_with_writer(exc), "list")

        # 非断开类异常（如 RuntimeError）绝不可被吞掉
        with self.assertRaises(RuntimeError):
            self.sessions.handle(_make_handler_with_writer(RuntimeError("unexpected write bug")), "list")

    def test_homepage_summary_distinguishes_video_cooldown_only_from_credential_issues(self) -> None:
        now = int(time.time())
        # 1. 仅视频冷却：凭据健康，首页 state 保持 ok 且明确 reason=video_cooldown、video_cooldown_only=True
        cool_only = account_probe.summarize_muse_accounts(
            [{
                "id": "m_cool",
                "label": "仅冷却号",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 6,
                "expires_at": now + 15 * 86400,
                "video_cooldown_until": now + 3600,
                "video_cooldown_left": 3600,
                "one_tap_due": False,
            }],
            workspace_dir=self.tmp.name,
            now=now,
        )
        self.assertEqual(cool_only["state"], "ok")
        self.assertEqual(cool_only["reason"], "video_cooldown")
        self.assertTrue(cool_only["video_cooldown_only"])
        self.assertEqual(cool_only["active"], 1)
        self.assertEqual(cool_only["video_active"], 0)
        self.assertIn("视频冷却", cool_only["summary"])

        # 2. 真实凭据临期/待续期告警：state=warn, reason=credential_warn, video_cooldown_only=False
        cred_warn = account_probe.summarize_muse_accounts(
            [{
                "id": "m_due",
                "label": "待续期号",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 6,
                "expires_at": now + 10 * 86400,
                "one_tap_due": True,
            }],
            workspace_dir=self.tmp.name,
            now=now,
        )
        self.assertEqual(cred_warn["state"], "warn")
        self.assertEqual(cred_warn["reason"], "credential_warn")
        self.assertFalse(cred_warn["video_cooldown_only"])

        # 3. 真实凭据失效：state=err, reason=credential_error, video_cooldown_only=False
        cred_err = account_probe.summarize_muse_accounts(
            [{
                "id": "m_bad",
                "label": "失效号",
                "enabled": True,
                "ok": False,
                "essential_ok": True,
                "cookie_count": 6,
                "expires_at": now + 10 * 86400,
            }],
            workspace_dir=self.tmp.name,
            now=now,
        )
        self.assertEqual(cred_err["state"], "err")
        self.assertEqual(cred_err["reason"], "credential_error")
        self.assertFalse(cred_err["video_cooldown_only"])

        # 4. 混合（1 冷却 + 1 失效）：归类为 partial_error（凭据告警优先于仅冷却）
        mixed = account_probe.summarize_muse_accounts(
            [
                {
                    "id": "m_cool",
                    "label": "仅冷却号",
                    "enabled": True,
                    "ok": True,
                    "essential_ok": True,
                    "cookie_count": 6,
                    "expires_at": now + 15 * 86400,
                    "video_cooldown_until": now + 3600,
                },
                {
                    "id": "m_bad",
                    "label": "失效号",
                    "enabled": True,
                    "ok": False,
                    "essential_ok": True,
                    "cookie_count": 6,
                    "expires_at": now + 10 * 86400,
                },
            ],
            workspace_dir=self.tmp.name,
            now=now,
        )
        self.assertEqual(mixed["state"], "warn")
        self.assertEqual(mixed["reason"], "partial_error")
        self.assertFalse(mixed["video_cooldown_only"])


if __name__ == "__main__":
    unittest.main()
