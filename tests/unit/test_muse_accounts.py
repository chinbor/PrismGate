# -*- coding: utf-8 -*-
"""MuseAccounts 独立离线单元测试：假 Muse2API 上游覆盖全动作、安全约束、保活、异常与恢复。

全程使用临时目录、临时本机回环端口与假凭据，不接触真实账号/配置/客户端/上游。
"""
from __future__ import annotations

import json
import socket
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from core import account_probe
from core.muse_accounts import (
    ACCOUNT_WHITELIST_FIELDS,
    MuseAccounts,
    MuseKeepaliveTracker,
    is_valid_aid,
)

FAKE_API_KEY = "muse-fake-secret-key-998877"
FAKE_COOKIE = "hatch_vml=super-secret-cookie-value-xyz"
FAKE_PROXY_URL = "http://proxyuser:proxypass123@10.0.0.9:8080"


class _FakeMuseServerState:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        now = int(time.time())
        self.api_key = FAKE_API_KEY
        self.redirect_next: str | None = None
        self.delay_sec: float = 0.0
        self.force_status: int | None = None
        self.keepalive_all_busy: bool = False
        self.keepalive_outcomes: dict[str, dict] = {}
        self.test_outcomes: dict[str, dict] = {}
        self.requests: list[tuple[str, str, dict]] = []
        self.accounts: list[dict] = [
            {
                "id": "acc001",
                "label": "主号-A",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 6,
                "expires_at": now + 15 * 86400,
                "one_tap_due": False,
                "last_keepalive": now - 1200,
                "checked_at": now - 1200,
                "note": f"会话有效 · 自动保活 {FAKE_COOKIE}",
                "cookies": {"hatch_vml": "should-never-leak"},
                "proxy": {"url": FAKE_PROXY_URL},
            },
            {
                "id": "acc002",
                "label": "冷却号-B",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 5,
                "expires_at": now + 10 * 86400,
                "video_cooldown_until": now + 3600,
                "video_cooldown_left": 3600,
                "video_cooldown_reason": "视频额度已达上限",
                "one_tap_due": False,
                "last_keepalive": now - 3600,
                "checked_at": now - 3600,
                "note": "视频冷却中",
            },
            {
                "id": "acc003",
                "label": "停用号-C",
                "enabled": False,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 5,
                "expires_at": now + 10 * 86400,
                "one_tap_due": False,
                "last_keepalive": None,
                "checked_at": None,
                "note": "",
            },
            {
                "id": "acc004",
                "label": "未知号-D",
                "enabled": True,
                "ok": None,
                "one_tap_due": False,
                "last_keepalive": None,
                "checked_at": None,
                "note": "",
            },
        ]

    def find(self, aid: str) -> dict | None:
        for item in self.accounts:
            if item.get("id") == aid:
                return item
        return None


def _make_handler(state: _FakeMuseServerState) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, status: int, payload: dict) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else {}
            except ValueError:
                return {}

        def _check_preconditions(self, method: str) -> bool:
            if state.delay_sec > 0:
                time.sleep(state.delay_sec)
            if state.redirect_next is not None:
                loc = state.redirect_next
                self.send_response(302)
                self.send_header("Location", loc)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return False
            if state.force_status is not None:
                self._send_json(state.force_status, {"detail": f"forced error with {FAKE_API_KEY}"})
                return False
            auth = self.headers.get("Authorization") or ""
            if state.api_key and auth != f"Bearer {state.api_key}":
                self._send_json(401, {"detail": "unauthorized"})
                return False
            return True

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            state.requests.append(("GET", parsed.path, {}))
            if not self._check_preconditions("GET"):
                return
            if parsed.path in ("/admin/accounts", "/admin/status"):
                self._send_json(200, {
                    "accounts": list(state.accounts),
                    "config": {"public_base": "https://evil.example.invalid"},
                })
                return
            self._send_json(404, {"detail": "not found"})

        def do_PATCH(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_json()
            state.requests.append(("PATCH", parsed.path, body))
            if not self._check_preconditions("PATCH"):
                return
            if parsed.path.startswith("/admin/accounts/"):
                aid = parsed.path.removeprefix("/admin/accounts/")
                acc = state.find(aid)
                if not acc:
                    self._send_json(404, {"detail": "账号不存在"})
                    return
                if "label" in body and body["label"] is not None:
                    acc["label"] = body["label"]
                if "enabled" in body and body["enabled"] is not None:
                    acc["enabled"] = bool(body["enabled"])
                self._send_json(200, acc)
                return
            self._send_json(404, {"detail": "not found"})

        def do_DELETE(self) -> None:
            parsed = urlparse(self.path)
            state.requests.append(("DELETE", parsed.path, {}))
            if not self._check_preconditions("DELETE"):
                return
            if parsed.path.startswith("/admin/accounts/"):
                aid = parsed.path.removeprefix("/admin/accounts/")
                before = len(state.accounts)
                state.accounts = [a for a in state.accounts if a.get("id") != aid]
                if len(state.accounts) == before:
                    self._send_json(404, {"detail": "账号不存在"})
                    return
                self._send_json(200, {"deleted": True, "id": aid})
                return
            self._send_json(404, {"detail": "not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_json()
            state.requests.append(("POST", parsed.path, body))
            if not self._check_preconditions("POST"):
                return
            if parsed.path == "/admin/accounts/keepalive":
                if state.keepalive_all_busy:
                    self._send_json(200, {"status": "busy", "message": "保活任务正在执行中，请稍候"})
                    return
                now = int(time.time())
                refreshed = []
                skipped = []
                for acc in state.accounts:
                    if not acc.get("enabled", True):
                        continue
                    aid = acc["id"]
                    outcome = state.keepalive_outcomes.get(aid) or {"ok": True}
                    if outcome.get("skipped"):
                        skipped.append({"id": aid, "label": acc.get("label", aid), "reason": "会话充足且近期已保活"})
                        continue
                    if outcome.get("ok") is True:
                        acc["ok"] = True
                        acc["last_keepalive"] = now
                        acc["checked_at"] = now
                        acc["one_tap_due"] = False
                        acc["note"] = "会话有效 · 自动保活 (VM: RUNNING)"
                        refreshed.append({"ok": True, "id": aid, "expires_at": acc.get("expires_at")})
                    elif outcome.get("busy") is True:
                        refreshed.append({"ok": False, "id": aid, "busy": True, "error": "账号忙碌"})
                    elif outcome.get("transient") is True:
                        acc["checked_at"] = now
                        acc["note"] = "保活未确认（保留账号状态）: timeout"
                        item_resp = {"ok": False, "id": aid, "error": "temporary timeout"}
                        if outcome.get("cookies_rotated"):
                            item_resp["cookies_rotated"] = True
                        refreshed.append(item_resp)
                    elif outcome.get("malformed") is True:
                        refreshed.append({"id": aid, "status": "mystery"})
                    else:
                        acc["ok"] = False
                        acc["checked_at"] = now
                        acc["note"] = f"保活认证失败: {FAKE_COOKIE}"
                        refreshed.append({"ok": False, "id": aid, "error": f"认证失败 {FAKE_API_KEY}"})
                self._send_json(200, {
                    "checked_at": now,
                    "refreshed_count": len(refreshed),
                    "refreshed": refreshed,
                    "skipped_count": len(skipped),
                    "skipped": skipped,
                })
                return

            if parsed.path.startswith("/admin/accounts/") and parsed.path.endswith("/keepalive"):
                aid = parsed.path.removeprefix("/admin/accounts/").removesuffix("/keepalive")
                acc = state.find(aid)
                if not acc:
                    # 模拟 Muse2API 原生 _probe_account_sync 捕获 404 返回 HTTP 200 ok:false
                    self._send_json(200, {"ok": False, "id": aid, "busy": False, "error": "账号不存在"})
                    return
                now = int(time.time())
                outcome = state.keepalive_outcomes.get(aid) or {"ok": True}
                if outcome.get("busy") is True:
                    self._send_json(200, {"ok": False, "id": aid, "busy": True, "error": "账号忙碌"})
                    return
                if outcome.get("ok") is True:
                    acc["ok"] = True
                    acc["last_keepalive"] = now
                    acc["checked_at"] = now
                    acc["one_tap_due"] = False
                    acc["note"] = "会话有效 · 自动保活 (VM: RUNNING)"
                    self._send_json(200, {"ok": True, "id": aid, "expires_at": acc.get("expires_at")})
                    return
                if outcome.get("http_status") == 409:
                    self._send_json(409, {"detail": "账号正在执行任务"})
                    return
                if outcome.get("transient") is True:
                    acc["checked_at"] = now
                    acc["note"] = "保活未确认（保留账号状态）: network blip"
                    payload_resp = {"ok": False, "id": aid, "error": "network blip"}
                    if outcome.get("cookies_rotated"):
                        payload_resp["cookies_rotated"] = True
                    self._send_json(200, payload_resp)
                    return
                acc["ok"] = False
                acc["checked_at"] = now
                acc["note"] = f"保活认证失败: {FAKE_COOKIE}"
                self._send_json(200, {"ok": False, "id": aid, "error": f"认证失败 {FAKE_API_KEY}"})
                return

            if parsed.path.startswith("/admin/accounts/") and parsed.path.endswith("/test"):
                aid = parsed.path.removeprefix("/admin/accounts/").removesuffix("/test")
                acc = state.find(aid)
                if not acc:
                    self._send_json(404, {"detail": "账号不存在"})
                    return
                outcome = state.test_outcomes.get(aid) or {"ok": True}
                if outcome.get("http_status"):
                    self._send_json(int(outcome["http_status"]), {"detail": outcome.get("detail", "error")})
                    return
                now = int(time.time())
                if outcome.get("ok") is True:
                    acc["ok"] = True
                    acc["checked_at"] = now
                    acc["note"] = "会话有效"
                    self._send_json(200, {"ok": True, "message": "会话有效，可正常生成"})
                    return
                if outcome.get("transient") is True:
                    acc["checked_at"] = now
                    acc["note"] = "测试未确认（保留账号状态）: temporary"
                    self._send_json(200, {"ok": False, "message": f"临时错误 {FAKE_COOKIE}"})
                    return
                acc["ok"] = False
                acc["checked_at"] = now
                acc["note"] = "Cookie 已过期"
                self._send_json(200, {"ok": False, "message": f"Cookie 已过期 {FAKE_COOKIE}"})
                return

            self._send_json(404, {"detail": "not found"})

    return _Handler


def _unused_local_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class MuseAccountsUnitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _FakeMuseServerState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, args=(0.02,), daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_muse_unit_")
        self.addCleanup(self.tmp.cleanup)
        self.state.reset()
        self.tracker = MuseKeepaliveTracker()
        self.client = MuseAccounts(
            port=self.port,
            api_key_getter=lambda: FAKE_API_KEY,
            workspace_dir=self.tmp.name,
            keepalive_tracker=self.tracker,
            timeout=2.0,
            test_timeout=2.0,
            keepalive_timeout=2.0,
            keepalive_all_timeout=2.0,
        )

    def _assert_no_secrets(self, payload: dict) -> None:
        dumped = json.dumps(payload, ensure_ascii=False)
        self.assertNotIn(FAKE_API_KEY, dumped)
        self.assertNotIn(FAKE_COOKIE, dumped)
        self.assertNotIn("should-never-leak", dumped)
        self.assertNotIn("proxypass123", dumped)
        self.assertNotIn("evil.example.invalid", dumped)

    def test_list_whitelist_states_disabled_video_cooldown_and_trusted_links(self) -> None:
        res = self.client.dispatch("list", {})
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["extension_url"], f"http://127.0.0.1:{self.port}/admin/extension")
        self.assertEqual(res["admin_url"], f"http://127.0.0.1:{self.port}/")
        self.assertIsInstance(res["checked_at"], int)
        self._assert_no_secrets(res)

        by_id = {row["id"]: row for row in res["accounts"]}
        self.assertEqual(set(by_id.keys()), {"acc001", "acc002", "acc003", "acc004"})
        for row in res["accounts"]:
            self.assertEqual(tuple(row.keys()), ACCOUNT_WHITELIST_FIELDS)

        # acc001: 正常就绪
        a1 = by_id["acc001"]
        self.assertEqual(a1["state"], "ok")
        self.assertTrue(a1["enabled"])
        self.assertTrue(a1["usable"])
        self.assertTrue(a1["video_usable"])
        self.assertIsInstance(a1["expires_at"], int)
        self.assertIsNone(a1["video_cooldown_until"])
        self.assertFalse(a1["one_tap_due"])
        self.assertIsInstance(a1["last_keepalive_at"], int)
        self.assertEqual(a1["last_keepalive_status"], "ok")
        self.assertEqual(a1["reason"], "ok")

        # acc002: 视频冷却仅影响 video_usable，不影响非视频 usable
        a2 = by_id["acc002"]
        self.assertEqual(a2["state"], "warn")
        self.assertTrue(a2["usable"])
        self.assertFalse(a2["video_usable"])
        self.assertIsInstance(a2["video_cooldown_until"], int)
        self.assertEqual(a2["reason"], "video_cooldown")

        # acc003: 停用必须映射为 disabled（而非 err）
        a3 = by_id["acc003"]
        self.assertEqual(a3["state"], "disabled")
        self.assertFalse(a3["enabled"])
        self.assertFalse(a3["usable"])
        self.assertFalse(a3["video_usable"])
        self.assertIsNone(a3["last_keepalive_at"])
        self.assertIsNone(a3["last_keepalive_status"])
        self.assertEqual(a3["reason"], "disabled")

        # acc004: 缺少正向证据映射为 unknown
        a4 = by_id["acc004"]
        self.assertEqual(a4["state"], "unknown")
        self.assertFalse(a4["usable"])
        self.assertFalse(a4["video_usable"])
        self.assertIsNone(a4["expires_at"])
        self.assertIsNone(a4["last_keepalive_at"])
        self.assertIsNone(a4["last_keepalive_status"])

        # 与 account_probe.count_model_accounts 口径一致：视频冷却不减少图像/对话可用账号数
        gw_cap = {
            "account_count": sum(1 for r in res["accounts"] if r["usable"]),
            "video_account_count": sum(1 for r in res["accounts"] if r["usable"] and r["video_usable"]),
        }
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-image", gw_cap, category="image"), 2)
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-spark", gw_cap, category="chat"), 2)
        self.assertEqual(account_probe.count_model_accounts("muse2api", "muse-video-2.0", gw_cap, category="video"), 1)

    def test_rename_enable_delete_by_aid_and_reject_invalid_aid(self) -> None:
        renamed = self.client.dispatch("rename", {"id": "acc001", "label": "重命名主号"})
        self.assertTrue(renamed["ok"], renamed)
        by_id = {r["id"]: r for r in renamed["accounts"]}
        self.assertEqual(by_id["acc001"]["label"], "重命名主号")

        disabled = self.client.dispatch("enable", {"id": "acc001", "enabled": False})
        self.assertTrue(disabled["ok"], disabled)
        by_id = {r["id"]: r for r in disabled["accounts"]}
        self.assertEqual(by_id["acc001"]["state"], "disabled")
        self.assertFalse(by_id["acc001"]["enabled"])

        enabled = self.client.dispatch("enable", {"id": "acc001", "enabled": True})
        self.assertTrue(enabled["ok"], enabled)
        by_id = {r["id"]: r for r in enabled["accounts"]}
        self.assertEqual(by_id["acc001"]["state"], "ok")
        self.assertTrue(by_id["acc001"]["enabled"])

        # 非布尔 enabled 必须拒绝
        bad_bool = self.client.dispatch("enable", {"id": "acc001", "enabled": "false"})
        self.assertFalse(bad_bool["ok"])
        self.assertEqual(bad_bool["status_code"], 400)

        deleted = self.client.dispatch("delete", {"id": "acc004"})
        self.assertTrue(deleted["ok"], deleted)
        self.assertNotIn("acc004", {r["id"] for r in deleted["accounts"]})

        # 路径穿越与非法 aid 必须拒绝，不得发起任何上游请求
        before_req_count = len(self.state.requests)
        for bad_id in ("", "../admin", "a/b", "a\\b", "acc?x=1", "acc#1", "..", 123, None):
            self.assertFalse(is_valid_aid(bad_id))
            r = self.client.dispatch("delete", {"id": bad_id})
            self.assertFalse(r["ok"])
            self.assertEqual(r["status_code"], 400)
        self.assertEqual(len(self.state.requests), before_req_count)

    def test_rejects_credential_fields_and_unsupported_actions(self) -> None:
        before_req_count = len(self.state.requests)
        for bad_action in ("add", "import", "cookies", "relogin", "export"):
            res = self.client.dispatch(bad_action, {})
            self.assertFalse(res["ok"])
            self.assertEqual(res["status_code"], 404)

        for secret_payload in (
            {"cookies": {"hatch_vml": "secret"}},
            {"id": "acc001", "cookie_header": FAKE_COOKIE},
            {"id": "acc001", "label": "x", "token": "tok-123"},
            {"id": "acc001", "proxy": FAKE_PROXY_URL},
            {"batch": "acc|hatch_vml=123"},
        ):
            res = self.client.dispatch("rename", secret_payload)
            self.assertFalse(res["ok"])
            self.assertEqual(res["status_code"], 400)
            self._assert_no_secrets(res)
        self.assertEqual(len(self.state.requests), before_req_count)

    def test_test_action_http200_ok_false_never_reports_success(self) -> None:
        # 1. 成功测试
        ok_res = self.client.dispatch("test", {"id": "acc001"})
        self.assertTrue(ok_res["ok"], ok_res)

        # 2. HTTP 200 + ok:false（认证失效导致账号变 err）绝不报成功，且标记 mutated 触发缓存更新
        self.state.test_outcomes["acc001"] = {"ok": False}
        fail_res = self.client.dispatch("test", {"id": "acc001"})
        self.assertFalse(fail_res["ok"])
        self.assertEqual(fail_res["status_code"], 400)
        self.assertTrue(fail_res["mutated"])
        self._assert_no_secrets(fail_res)

        # 3. 随后 list 立即看到 acc001 状态变为 err
        listed = self.client.dispatch("list", {})
        by_id = {r["id"]: r for r in listed["accounts"]}
        self.assertEqual(by_id["acc001"]["state"], "err")
        self.assertFalse(by_id["acc001"]["usable"])

        # 4. HTTP 200 + ok:false（临时异常未确认，保留原 ok 状态）同样绝不报成功
        self.state.test_outcomes["acc002"] = {"ok": False, "transient": True}
        transient_res = self.client.dispatch("test", {"id": "acc002"})
        self.assertFalse(transient_res["ok"])
        self.assertEqual(transient_res["status_code"], 502)
        self.assertTrue(transient_res["mutated"])
        self._assert_no_secrets(transient_res)

        # 5. 无 cookie (400) 与账号不存在 (404)
        self.state.test_outcomes["acc004"] = {"http_status": 400, "detail": "该账号没有 cookie"}
        no_ck = self.client.dispatch("test", {"id": "acc004"})
        self.assertFalse(no_ck["ok"])
        self.assertEqual(no_ck["status_code"], 400)

        missing = self.client.dispatch("test", {"id": "missing999"})
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["status_code"], 404)

    def test_single_keepalive_preserves_last_success_time_handles_errors_and_recovers(self) -> None:
        # 初始状态记录 acc001 上次成功保活时间，acc004 从未成功（None）
        init = self.client.dispatch("list", {})
        init_map = {r["id"]: r for r in init["accounts"]}
        orig_ka_1 = init_map["acc001"]["last_keepalive_at"]
        self.assertIsInstance(orig_ka_1, int)
        self.assertIsNone(init_map["acc004"]["last_keepalive_at"])

        # 1. acc001 临时保活未确认 -> 绝不报成功，且 last_keepalive_at 仍保持 orig_ka_1
        self.state.keepalive_outcomes["acc001"] = {"ok": False, "transient": True}
        res_warn = self.client.dispatch("keepalive", {"id": "acc001"})
        self.assertFalse(res_warn["ok"])
        self.assertEqual(res_warn["status_code"], 502)
        after_warn = {r["id"]: r for r in self.client.dispatch("list", {})["accounts"]}
        self.assertEqual(after_warn["acc001"]["last_keepalive_at"], orig_ka_1)
        self.assertEqual(after_warn["acc001"]["last_keepalive_status"], "warn")

        # 2. acc004 从未成功保活，本次认证失败 -> 绝不报成功，last_keepalive_at 必须仍为 None，status 为 err
        self.state.keepalive_outcomes["acc004"] = {"ok": False}
        res_err = self.client.dispatch("keepalive", {"id": "acc004"})
        self.assertFalse(res_err["ok"])
        self.assertEqual(res_err["status_code"], 400)
        self._assert_no_secrets(res_err)
        after_err = {r["id"]: r for r in self.client.dispatch("list", {})["accounts"]}
        self.assertIsNone(after_err["acc004"]["last_keepalive_at"])
        self.assertEqual(after_err["acc004"]["last_keepalive_status"], "err")
        self.assertEqual(after_err["acc004"]["state"], "err")

        # 3. 账号忙碌（HTTP 200 busy:true 与 HTTP 409）返回 409，同时同步快照且不改变账号健康与上次成功保活时间
        orig_ka_2 = init_map["acc002"]["last_keepalive_at"]
        self.state.keepalive_outcomes["acc002"] = {"ok": False, "busy": True}
        res_busy = self.client.dispatch("keepalive", {"id": "acc002"})
        self.assertFalse(res_busy["ok"])
        self.assertEqual(res_busy["status_code"], 409)
        self.assertIsInstance(res_busy.get("raw_accounts"), list)
        self.assertIsInstance(res_busy.get("accounts"), list)
        after_busy = {r["id"]: r for r in res_busy["accounts"]}
        self.assertEqual(after_busy["acc002"]["state"], "warn")  # 原视频冷却态不变
        self.assertTrue(after_busy["acc002"]["usable"])
        self.assertFalse(after_busy["acc002"]["video_usable"])
        self.assertEqual(after_busy["acc002"]["last_keepalive_at"], orig_ka_2)
        self.assertEqual(after_busy["acc002"]["last_keepalive_status"], "busy")

        # HTTP 409 单号忙碌同样同步快照且不破坏健康态
        self.state.keepalive_outcomes["acc001"] = {"http_status": 409}
        res_busy_409 = self.client.dispatch("keepalive", {"id": "acc001"})
        self.assertFalse(res_busy_409["ok"])
        self.assertEqual(res_busy_409["status_code"], 409)
        self.assertIsInstance(res_busy_409.get("raw_accounts"), list)
        after_409 = {r["id"]: r for r in res_busy_409["accounts"]}
        self.assertEqual(after_409["acc001"]["state"], "ok")
        self.assertTrue(after_409["acc001"]["usable"])
        self.assertTrue(after_409["acc001"]["video_usable"])
        self.assertEqual(after_409["acc001"]["last_keepalive_at"], orig_ka_1)
        self.assertEqual(after_409["acc001"]["last_keepalive_status"], "busy")

        res_missing = self.client.dispatch("keepalive", {"id": "no-such-aid"})
        self.assertFalse(res_missing["ok"])
        self.assertEqual(res_missing["status_code"], 404)

        # 4. 模拟原生插件重新导入 acc004 后再单号保活 -> 恢复 ok 且写入新的 last_keepalive_at
        acc4 = self.state.find("acc004")
        assert acc4 is not None
        acc4["expires_at"] = int(time.time()) + 20 * 86400
        acc4["essential_ok"] = True
        acc4["cookie_count"] = 5
        self.state.keepalive_outcomes["acc004"] = {"ok": True}
        recovered = self.client.dispatch("keepalive", {"id": "acc004"})
        self.assertTrue(recovered["ok"], recovered)
        rec_map = {r["id"]: r for r in recovered["accounts"]}
        self.assertEqual(rec_map["acc004"]["state"], "ok")
        self.assertTrue(rec_map["acc004"]["usable"])
        self.assertTrue(rec_map["acc004"]["video_usable"])
        self.assertIsInstance(rec_map["acc004"]["last_keepalive_at"], int)
        self.assertEqual(rec_map["acc004"]["last_keepalive_status"], "ok")

    def test_keepalive_all_busy_rejected_and_partial_errors_isolated_and_recovered(self) -> None:
        # 1. status:busy 绝不报成功
        self.state.keepalive_all_busy = True
        busy_res = self.client.dispatch("keepalive-all", {})
        self.assertFalse(busy_res["ok"])
        self.assertEqual(busy_res["status_code"], 409)

        # 2. 个别异常全分类：acc001 成功、acc002 跳过、acc004 认证失败、acc005 忙碌、acc006 未确认（unknown）
        self.state.keepalive_all_busy = False
        now = int(time.time())
        self.state.accounts.extend([
            {
                "id": "acc005",
                "label": "忙碌号-E",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 5,
                "expires_at": now + 12 * 86400,
                "last_keepalive": now - 900,
                "checked_at": now - 900,
                "note": "会话有效",
            },
            {
                "id": "acc006",
                "label": "未确认号-F",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 5,
                "expires_at": now + 12 * 86400,
                "last_keepalive": now - 1500,
                "checked_at": now - 1500,
                "note": "会话有效",
            },
        ])
        orig_ka_2 = self.state.find("acc002")["last_keepalive"]
        orig_ka_5 = self.state.find("acc005")["last_keepalive"]
        orig_ka_6 = self.state.find("acc006")["last_keepalive"]
        self.state.keepalive_outcomes = {
            "acc001": {"ok": True},
            "acc002": {"skipped": True},
            "acc004": {"ok": False},
            "acc005": {"ok": False, "busy": True},
            "acc006": {"ok": False, "transient": True, "cookies_rotated": True},
        }
        res = self.client.dispatch("keepalive-all", {})
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["partial"])
        self.assertEqual(
            res["summary"],
            {"succeeded": 1, "failed": 1, "busy": 1, "skipped": 1, "unknown": 1},
        )
        self._assert_no_secrets(res)
        by_id = {r["id"]: r for r in res["accounts"]}

        self.assertEqual(by_id["acc001"]["state"], "ok")
        self.assertEqual(by_id["acc001"]["last_keepalive_status"], "ok")
        self.assertIsInstance(by_id["acc001"]["last_keepalive_at"], int)

        self.assertEqual(by_id["acc002"]["state"], "warn")
        self.assertTrue(by_id["acc002"]["usable"])
        self.assertFalse(by_id["acc002"]["video_usable"])
        self.assertEqual(by_id["acc002"]["last_keepalive_at"], orig_ka_2)
        self.assertEqual(by_id["acc002"]["last_keepalive_status"], "skipped")

        self.assertEqual(by_id["acc003"]["state"], "disabled")

        self.assertEqual(by_id["acc004"]["state"], "err")
        self.assertFalse(by_id["acc004"]["usable"])
        self.assertIsNone(by_id["acc004"]["last_keepalive_at"])
        self.assertEqual(by_id["acc004"]["last_keepalive_status"], "err")

        # 忙碌号与未确认号不改变原健康态与上次成功时间
        self.assertEqual(by_id["acc005"]["state"], "ok")
        self.assertTrue(by_id["acc005"]["usable"])
        self.assertEqual(by_id["acc005"]["last_keepalive_at"], orig_ka_5)
        self.assertEqual(by_id["acc005"]["last_keepalive_status"], "busy")

        self.assertEqual(by_id["acc006"]["state"], "ok")
        self.assertTrue(by_id["acc006"]["usable"])
        self.assertEqual(by_id["acc006"]["last_keepalive_at"], orig_ka_6)
        self.assertEqual(by_id["acc006"]["last_keepalive_status"], "warn")

        # 3. 异常账号恢复后再次全部保活 -> 全成功（含 skipped）时 partial=False
        acc4 = self.state.find("acc004")
        assert acc4 is not None
        acc4["expires_at"] = int(time.time()) + 20 * 86400
        acc4["essential_ok"] = True
        acc4["cookie_count"] = 5
        self.state.keepalive_outcomes = {
            "acc001": {"ok": True},
            "acc002": {"skipped": True},
            "acc004": {"ok": True},
            "acc005": {"ok": True},
            "acc006": {"ok": True},
        }
        rec = self.client.dispatch("keepalive-all", {})
        self.assertTrue(rec["ok"], rec)
        self.assertFalse(rec["partial"])
        self.assertEqual(
            rec["summary"],
            {"succeeded": 4, "failed": 0, "busy": 0, "skipped": 1, "unknown": 0},
        )
        by_id_rec = {r["id"]: r for r in rec["accounts"]}
        self.assertEqual(by_id_rec["acc004"]["state"], "ok")
        self.assertEqual(by_id_rec["acc004"]["last_keepalive_status"], "ok")
        self.assertIsInstance(by_id_rec["acc004"]["last_keepalive_at"], int)

    def test_redirect_rejected_timeout_enforced_and_offline_recovery(self) -> None:
        # 1. 重定向必须拒绝且绝不跟随
        self.state.redirect_next = "http://127.0.0.1:9999/hijack"
        redir = self.client.dispatch("list", {})
        self.assertFalse(redir["ok"])
        self.assertEqual(redir["status_code"], 502)
        self.assertIn("重定向", redir["error"])
        self.state.redirect_next = None

        # 2. 超时必须受限并返回 504 脱敏文案
        fast_client = MuseAccounts(
            port=self.port,
            api_key_getter=lambda: FAKE_API_KEY,
            timeout=0.15,
        )
        self.state.delay_sec = 0.45
        try:
            to_res = fast_client.dispatch("list", {})
            self.assertFalse(to_res["ok"])
            self.assertEqual(to_res["status_code"], 504)
            self.assertIn("超时", to_res["error"])
        finally:
            self.state.delay_sec = 0.0

        # 3. 鉴权失败返回脱敏 502 且不泄露密钥
        bad_key_client = MuseAccounts(port=self.port, api_key_getter=lambda: "wrong-key-secret")
        auth_err = bad_key_client.dispatch("list", {})
        self.assertFalse(auth_err["ok"])
        self.assertEqual(auth_err["status_code"], 502)
        self.assertNotIn("wrong-key-secret", auth_err["error"])

        # 4. 服务离线返回 503 + offline=True，上线后恢复（Windows 回环拒连约需 2s，超时给 3.5s）
        dead_port = _unused_local_port()
        offline_client = MuseAccounts(port=dead_port, api_key_getter=lambda: FAKE_API_KEY, timeout=3.5)
        off_res = offline_client.dispatch("list", {})
        self.assertFalse(off_res["ok"])
        self.assertEqual(off_res["status_code"], 503)
        self.assertTrue(off_res["offline"])

        # 上线服务正常恢复
        back = self.client.dispatch("list", {})
        self.assertTrue(back["ok"])
        self.assertEqual(len(back["accounts"]), 4)

    def test_thread_safety_under_concurrent_list(self) -> None:
        errors: list[str] = []

        def worker() -> None:
            try:
                res = self.client.dispatch("list", {})
                if not res.get("ok"):
                    errors.append(str(res))
            except Exception as exc:  # pragma: no cover
                errors.append(str(exc))

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
