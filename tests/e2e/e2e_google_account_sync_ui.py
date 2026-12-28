# -*- coding: utf-8 -*-
"""永久离线 UI 端到端回归测试：Google 五合一账号托管弹窗（Playwright + Edge + 模拟后端）。

不触碰后端实现、真实账号、配置、在线服务或付费请求，使用临时端口与假数据验证真实浏览器 DOM 行为：
1. 静态资源版本校验：index.html 引用的带 ?v= 的 app.js / access.js 与磁盘一致且返回 200；
2. runSyncAccount 重绘恢复：请求中禁用并防重复提交；返回含 state 的 500/脱敏错误后，新重绘 DOM 的「同步」「仅重试失败项」「删除」按钮立即可恢复并重试成功；
3. 登录 / 删除 / 更新选项同类重绘恢复：返回权威 state 时新按钮/复选框立即恢复可操作；网络断开/HTML 500 无 state 时也可重试并正确脱敏；
4. 全部同步（sync-all）时序：启动同步中... -> 批量同步中... -> 轮询完成恢复为「全部同步」；连续 3 次 500 轮询失败时保留缓存列表、展示脱敏告警条并恢复可点击；
5. 后端同形分支：HTTP 200 + ok:false + healing:true 时保持「批量同步中...」，healing 结束后由弹窗轮询恢复；关窗重开后延迟旧 sync-all 响应不得覆盖新状态；
6. 全程无未捕获异常 / console.error。
"""
from __future__ import annotations

import json
import re
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"
FAKE_EMAIL = "google-e2e@example.com"
SECRET_BEARER = "ya29.FAKE_SECRET_BEARER_TOKEN_1234567890"
SECRET_SK = "sk-proj-FAKE_SECRET_KEY_1234567890"


class _MockGoogleSyncState:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.reset()

    def reset(self) -> None:
        now = int(time.time())
        with self.lock:
            self.healing = False
            self.poll_err_remaining = 0
            self.sync_mode = "ok"
            self.login_mode = "ok"
            self.delete_mode = "ok"
            self.flag_mode = "ok"
            self.sync_all_mode = "healing_then_done"
            self.sync_all_polls = 0
            self.sync_all_delay_ms = 0
            self.sync_all_http_ok = True
            self.list_healing_override = None
            self.action_delay_ms = 0
            self.sync_calls = 0
            self.last_sync_payload = {}
            self.sync_payloads: list[dict] = []
            self.verify_409_once = False
            self.login_calls = 0
            self.delete_calls = 0
            self.flag_calls = 0
            self.sync_all_calls = 0
            self.accounts = [
                {
                    "email": FAKE_EMAIL,
                    "tier": "Pro",
                    "sync_aistudio2api": True,
                    "sync_gemini2api": True,
                    "sync_flow2api": True,
                    "sync_flowmusic2api": True,
                    "sync_vids2api": True,
                    "auto_heal": True,
                    "proxy_url": "",
                    "profile_ready": True,
                    "browser_open": False,
                    "last_sync_at": now - 60,
                    "last_success_at": now - 120,
                    "last_status": "err",
                    "last_message": "Flow2API 待同步",
                    "cooldown_left_min": 0,
                    "next_retry_at": 0,
                    "heal_paused_targets": [],
                    "failed_targets": ["flow2api"],
                    "live_status": "err",
                    "gateways": {
                        "aistudio2api": {"enabled": True, "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced", "sync_message": "ok", "last_success_at": now - 60, "next_retry_at": 0, "retry_left_sec": 0},
                        "gemini2api": {"enabled": True, "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced", "sync_message": "ok", "last_success_at": now - 60, "next_retry_at": 0, "retry_left_sec": 0},
                        "flow2api": {"enabled": True, "state": "err", "label": "过期", "sync_status": "err", "sync_outcome": "failed", "sync_message": "模拟失败", "last_success_at": now - 300, "next_retry_at": 0, "retry_left_sec": 0},
                        "flowmusic2api": {"enabled": True, "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced", "sync_message": "ok", "last_success_at": now - 60, "next_retry_at": 0, "retry_left_sec": 0},
                        "vids2api": {"enabled": True, "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced", "sync_message": "ok", "last_success_at": now - 60, "next_retry_at": 0, "retry_left_sec": 0},
                    },
                }
            ]

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "chrome_available": True,
                "chrome_path": "chrome.exe",
                "default_proxy": "",
                "healing": self.healing,
                "accounts": json.loads(json.dumps(self.accounts)),
            }

    def status_payload(self) -> dict:
        return {
            "seq": 1,
            "timestamp": "14:00:00",
            "running_count": 1,
            "total_count": 1,
            "model_total": 3,
            "proxy_url": "",
            "watchdog_enabled": True,
            "services": [
                {
                    "id": "flow2api",
                    "name": "Flow2API",
                    "port": 8009,
                    "running": True,
                    "mem_mb": 42,
                    "autostart": True,
                    "admin_url": "http://127.0.0.1:18991/",
                    "account": {"state": "ok", "summary": "正常"},
                }
            ],
            "colab": {"installed": False, "accounts": []},
        }


def _make_handler(state: _MockGoogleSyncState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_bytes(self, code: int, body: bytes, ctype: str) -> None:
            try:
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                return

        def _send_json(self, code: int, obj: dict) -> None:
            self._send_bytes(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self._send_bytes(200, (UI_DIR / "index.html").read_bytes(), "text/html; charset=utf-8")
                return
            if path in (
                "/style.css", "/app.js", "/nav.js", "/plugins.js", "/plugins.css", "/history.css", "/history.js",
                "/access.css", "/access.js", "/model_details.css", "/model_details.js", "/ops.js",
            ):
                mime = "text/css" if path.endswith(".css") else "application/javascript"
                self._send_bytes(200, (UI_DIR / path[1:]).read_bytes(), mime + "; charset=utf-8")
                return
            if path == "/logo.png":
                logo = BASE_DIR / "assets" / "logo.png"
                self._send_bytes(200, logo.read_bytes() if logo.exists() else b"", "image/png")
                return
            if path == "/favicon.ico":
                self._send_bytes(204, b"", "image/x-icon")
                return
            if path == "/api/status":
                self._send_json(200, state.status_payload())
                return
            if path == "/api/preflight":
                self._send_json(200, {"ok": True, "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []})
                return
            if path == "/api/logs":
                self._send_json(200, {"ok": True, "text": ""})
                return
            if path == "/api/account-sync":
                send_err = False
                with state.lock:
                    if state.poll_err_remaining > 0:
                        state.poll_err_remaining -= 1
                        send_err = True
                    elif state.healing:
                        state.sync_all_polls += 1
                        if state.sync_all_mode == "healing_then_done" and state.sync_all_polls >= 1:
                            state.healing = False
                    snap = None if send_err else state.snapshot()
                    if snap is not None and state.list_healing_override is not None:
                        snap["healing"] = bool(state.list_healing_override)
                if send_err:
                    self._send_bytes(500, b"<html>500 Bad Gateway</html>", "text/html; charset=utf-8")
                    return
                self._send_json(200, {"ok": True, "state": snap})
                return
            self._send_json(404, {"ok": False, "message": "not found"})

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8") or "{}")

            with state.lock:
                delay_ms = state.action_delay_ms
            if path == "/api/account-sync/sync-all":
                with state.lock:
                    sd = state.sync_all_delay_ms
                if sd > 0:
                    time.sleep(sd / 1000.0)
            elif delay_ms > 0:
                time.sleep(delay_ms / 1000.0)

            if path == "/api/account-sync/sync":
                with state.lock:
                    state.sync_calls += 1
                    state.last_sync_payload = dict(payload)
                    state.sync_payloads.append(dict(payload))
                    mode = state.sync_mode
                    if mode == "fail_with_state":
                        state.accounts[0]["last_message"] = "sync failed once"
                        snap = state.snapshot()
                        self._send_json(500, {"ok": False, "message": f"Bearer {SECRET_BEARER}", "state": snap})
                        return
                    if mode == "html500":
                        self._send_bytes(500, b"<html>500 sync boom</html>", "text/html; charset=utf-8")
                        return
                    if state.verify_409_once and payload.get("verify_only") is True:
                        state.verify_409_once = False
                        # 模拟后台状态已变为失败，409 不带 state 迫使前端主动重新加载列表
                        for acc in state.accounts:
                            if acc["email"] == payload.get("email"):
                                acc["failed_targets"] = list(payload.get("targets") or ["aistudio2api"])
                                for tid in acc["failed_targets"]:
                                    acc["gateways"][tid].update({
                                        "state": "err",
                                        "label": "失效",
                                        "sync_status": "err",
                                        "sync_outcome": "failed",
                                        "can_query_original": False,
                                        "needs_manual_verify": False,
                                        "sync_message": "后台已变为失败，请明确点击局部重试",
                                    })
                        self._send_json(409, {"ok": False, "error": "状态已变为失败，请刷新后手动确认局部重试"})
                        return
                    now = int(time.time())
                    target_email = str(payload.get("email") or "").strip().lower()
                    target_acc = next(
                        (a for a in state.accounts if a["email"].lower() == target_email),
                        state.accounts[0],
                    )
                    targets = list(payload.get("targets") or [])
                    if targets:
                        for tid in targets:
                            if tid in target_acc["gateways"]:
                                target_acc["gateways"][tid].update({
                                    "state": "ok",
                                    "label": "正常",
                                    "sync_status": "ok",
                                    "sync_outcome": "synced",
                                    "sync_message": "已恢复",
                                    "last_success_at": now,
                                })
                        target_acc["failed_targets"] = [t for t in target_acc.get("failed_targets", []) if t not in targets]
                    else:
                        target_acc["failed_targets"] = []
                        target_acc["gateways"]["flow2api"].update({
                            "state": "ok",
                            "label": "正常",
                            "sync_status": "ok",
                            "sync_outcome": "synced",
                            "sync_message": "已恢复",
                            "last_success_at": now,
                        })
                    if not target_acc.get("failed_targets"):
                        target_acc["last_status"] = "ok"
                        target_acc["live_status"] = "ok"
                        target_acc["last_message"] = "同步全部成功"
                    target_acc["last_sync_at"] = now
                    target_acc["last_success_at"] = now
                    snap = state.snapshot()
                self._send_json(200, {"ok": True, "message": "同步成功", "state": snap, "status": state.status_payload()})
                return

            if path == "/api/account-sync/login":
                with state.lock:
                    state.login_calls += 1
                    mode = state.login_mode
                    if mode == "fail_with_state":
                        self._send_json(500, {"ok": False, "message": "<html>500 login boom</html>", "state": state.snapshot()})
                        return
                self._send_json(200, {"ok": True, "message": "已打开登录窗口", "state": state.snapshot()})
                return

            if path == "/api/account-sync/delete":
                with state.lock:
                    state.delete_calls += 1
                    mode = state.delete_mode
                    if mode == "fail_with_state":
                        self._send_json(500, {"ok": False, "message": f"Cookie: SID=abc; api_key={SECRET_SK}", "state": state.snapshot()})
                        return
                    state.accounts = []
                    snap = state.snapshot()
                self._send_json(200, {"ok": True, "message": "已移除", "state": snap})
                return

            if path == "/api/account-sync/save":
                with state.lock:
                    state.flag_calls += 1
                    mode = state.flag_mode
                    if mode == "fail_with_state":
                        self._send_json(500, {"ok": False, "message": f'{{"token": "{SECRET_SK}"}}', "state": state.snapshot()})
                        return
                    if mode == "html500":
                        self._send_bytes(500, b"<html>500 flag boom</html>", "text/html; charset=utf-8")
                        return
                    for k, v in payload.items():
                        if k != "email":
                            state.accounts[0][k] = v
                    snap = state.snapshot()
                self._send_json(200, {"ok": True, "message": "已保存", "state": snap})
                return

            if path == "/api/account-sync/sync-all":
                with state.lock:
                    state.sync_all_calls += 1
                    http_ok = state.sync_all_http_ok
                    mode = state.sync_all_mode
                    if mode == "busy_healing":
                        state.healing = True
                        snap = state.snapshot()
                        self._send_json(200, {
                            "ok": False,
                            "message": "已有批量同步或自动续登任务正在进行中，请稍候",
                            "state": snap,
                        })
                        return
                    if mode == "stale_heal_done":
                        snap = state.snapshot()
                        snap["healing"] = True
                        snap["accounts"][0]["email"] = "stale-post@example.com"
                        self._send_json(200, {
                            "ok": False,
                            "message": "已有批量同步或自动续登任务正在进行中，请稍候",
                            "state": snap,
                        })
                        return
                    state.healing = True
                    state.sync_all_polls = 0
                    snap = state.snapshot()
                self._send_json(200, {"ok": True if http_ok else False, "message": "已启动批量同步", "state": snap})
                return

            self._send_json(200, {"ok": True})

    return Handler


class GoogleAccountSyncPlaywrightE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockGoogleSyncState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.port = cls.server.server_address[1]
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(channel="msedge", headless=True)

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            cls.browser.close()
        finally:
            cls.pw.stop()
            cls.server.shutdown()
            cls.server.server_close()

    def _open_google_modal(self):
        ctx = self.browser.new_context(viewport={"width": 1100, "height": 660})
        page = ctx.new_page()
        page_errors: list[str] = []
        console_errors: list[str] = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("dialog", lambda d: d.accept())
        page.goto(f"http://127.0.0.1:{self.port}/", wait_until="domcontentloaded")
        page.click("#btnAccountSyncTop")
        page.wait_for_selector("#accountSyncModal.show")
        page.wait_for_selector(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']")
        return ctx, page, page_errors, console_errors

    def test_01_static_asset_versions_loaded(self) -> None:
        self.state.reset()
        ctx, page, page_errors, console_errors = self._open_google_modal()
        try:
            html = (UI_DIR / "index.html").read_text(encoding="utf-8")
            app_match = re.search(r'<script src="(/app\.js\?v=[^"]+)"', html)
            acc_match = re.search(r'<script src="(/access\.js\?v=[^"]+)"', html)
            self.assertIsNotNone(app_match)
            self.assertIsNotNone(acc_match)
            loaded = page.evaluate(
                "() => Array.from(document.querySelectorAll('script[src]')).map(s => s.getAttribute('src'))"
            )
            self.assertIn(app_match.group(1), loaded)
            self.assertIn(acc_match.group(1), loaded)
            self.assertEqual(page_errors, [])
            self.assertEqual(console_errors, [])
        finally:
            ctx.close()

    def test_02_sync_login_flag_delete_recover_after_rerender(self) -> None:
        self.state.reset()
        ctx, page, page_errors, _ = self._open_google_modal()
        try:
            card_sel = f".pg-acc-card[data-account-email='{FAKE_EMAIL}']"
            sync_sel = f"{card_sel} .pg-acc-actions [data-pg-action='sync-account']"
            login_sel = f"{card_sel} .pg-acc-actions [data-pg-action='login']"
            del_sel = f"{card_sel} .pg-acc-actions [data-pg-action='delete-account']"
            retry_sel = f"{card_sel} .pg-acc-actions [data-pg-action='retry-failed']"
            flag_sel = f"{card_sel} input[data-pg-flag='sync_flow2api']"

            # 1) 同步失败且返回 state：请求中禁用并防重复，重绘后新按钮立即可点击并重试成功
            self.state.sync_mode = "fail_with_state"
            self.state.action_delay_ms = 220
            page.click(sync_sel)
            page.wait_for_function(
                f"() => {{ const b = document.querySelector(\"{sync_sel}\"); return b && b.disabled && b.textContent.includes('同步中'); }}"
            )
            # 确认重绘后按钮恢复可点（不再卡死禁用）
            page.wait_for_function(
                f"() => {{ const b = document.querySelector(\"{sync_sel}\"); return b && !b.disabled && b.textContent.trim() === '同步'; }}"
            )
            self.assertFalse(page.locator(retry_sel).is_disabled())
            self.assertFalse(page.locator(del_sel).is_disabled())
            toast_txt = page.locator("#toast").inner_text()
            self.assertNotIn(SECRET_BEARER, toast_txt)
            self.assertEqual(self.state.sync_calls, 1)

            # 再次点击重试成功
            self.state.sync_mode = "ok"
            self.state.action_delay_ms = 0
            page.click(sync_sel)
            page.wait_for_function(
                f"() => {{ const c = document.querySelector(\"{card_sel}\"); return c && c.getAttribute('data-pg-live-status') === 'ok'; }}"
            )
            self.assertEqual(self.state.sync_calls, 2)
            self.assertFalse(page.locator(sync_sel).is_disabled())

            # 2) 登录失败返回 HTML 500 + state：脱敏且新登录/删除按钮立即恢复可点，再重试成功
            self.state.login_mode = "fail_with_state"
            page.click(login_sel)
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('HTTP 500') || document.getElementById('toast').textContent.includes('失败')")
            page.wait_for_function(
                f"() => {{ const b = document.querySelector(\"{login_sel}\"); return b && !b.disabled && b.textContent.trim() === '登录'; }}"
            )
            self.assertFalse(page.locator(del_sel).is_disabled())
            self.assertNotIn("<html>", page.locator("#toast").inner_text())
            self.state.login_mode = "ok"
            page.click(login_sel)
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('已打开登录窗口')")
            self.assertFalse(page.locator(login_sel).is_disabled())

            # 3) 勾选选项失败返回 state：新复选框恢复可勾选并回滚到权威值；无 state 的 HTML 500 也回滚并可勾选
            self.state.flag_mode = "fail_with_state"
            page.locator(f"{card_sel} .pg-acc-detail > summary").click()
            page.click(flag_sel)
            page.wait_for_function(
                f"() => {{ const i = document.querySelector(\"{flag_sel}\"); return i && !i.disabled && i.checked === true; }}"
            )
            self.assertNotIn(SECRET_SK, page.locator("#toast").inner_text())

            self.state.flag_mode = "html500"
            page.click(flag_sel)
            page.wait_for_function(
                f"() => {{ const i = document.querySelector(\"{flag_sel}\"); return i && !i.disabled && i.checked === true; }}"
            )
            self.assertNotIn("<html>", page.locator("#toast").inner_text())

            # 4) 删除失败返回 state：脱敏、不误报已移除、所有按钮恢复可点击；重试删除成功移除卡片
            self.state.delete_mode = "fail_with_state"
            page.click(del_sel)
            page.wait_for_function(
                f"() => {{ const b = document.querySelector(\"{del_sel}\"); return b && !b.disabled && b.textContent.trim() === '删除'; }}"
            )
            self.assertFalse(page.locator(login_sel).is_disabled())
            self.assertFalse(page.locator(sync_sel).is_disabled())
            toast_del = page.locator("#toast").inner_text()
            self.assertNotIn(SECRET_SK, toast_del)
            self.assertNotIn("已移除", toast_del)

            # 5) 同步遇到 HTML 500（无 state）时脱敏且可再次重试
            self.state.sync_mode = "html500"
            page.click(sync_sel)
            page.wait_for_function("() => document.getElementById('toast').textContent.includes('HTTP 500')")
            page.wait_for_function(
                f"() => {{ const b = document.querySelector(\"{sync_sel}\"); return b && !b.disabled && b.textContent.trim() === '同步'; }}"
            )
            self.assertNotIn("<html>", page.locator("#toast").inner_text())

            self.state.delete_mode = "ok"
            page.click(del_sel)
            page.wait_for_function(
                f"() => document.querySelector(\"{card_sel}\") === null && document.getElementById('accountSyncList').textContent.includes('暂无已纳管账号')"
            )
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_03_sync_all_healing_and_poll_error_recovery(self) -> None:
        self.state.reset()
        ctx, page, page_errors, _ = self._open_google_modal()
        try:
            # 1) 启动中 -> 批量同步中 -> 轮询完成恢复为 全部同步
            self.state.sync_all_delay_ms = 250
            self.state.sync_all_mode = "healing_then_done"
            page.click("#btnSyncAllAccounts")
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && b.disabled && b.textContent.trim() === '启动同步中...'; }"
            )
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && b.disabled && b.textContent.trim() === '批量同步中...'; }"
            )
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && !b.disabled && b.textContent.trim() === '全部同步'; }",
                timeout=8000,
            )
            self.assertIn("全部账号串行同步已完成", page.locator("#toast").inner_text())

            # 2) 连续 3 次 500 轮询失败：保留缓存卡片、显示脱敏告警条并恢复 全部同步 按钮可点击
            self.state.sync_all_delay_ms = 0
            self.state.sync_all_mode = "stay_healing"
            self.state.poll_err_remaining = 5
            page.click("#btnSyncAllAccounts")
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && b.disabled && b.textContent.trim() === '批量同步中...'; }"
            )
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && !b.disabled && b.textContent.trim() === '全部同步'; }",
                timeout=12000,
            )
            self.assertTrue(page.locator(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']").is_visible())
            banner_txt = page.locator("#accountSyncErrorBanner").inner_text()
            self.assertIn("HTTP 500", banner_txt)
            self.assertNotIn("<html>", banner_txt)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_04_sync_all_busy_healing_and_stale_reopen(self) -> None:
        self.state.reset()
        ctx, page, page_errors, _ = self._open_google_modal()
        try:
            # 1) 后端同形：HTTP 200 + ok:false + healing:true，按钮保持批量同步中，结束后由弹窗轮询恢复
            self.state.sync_all_mode = "busy_healing"
            self.state.sync_all_delay_ms = 0
            page.click("#btnSyncAllAccounts")
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && b.disabled && b.textContent.trim() === '批量同步中...'; }"
            )
            self.assertIn("已有批量同步", page.locator("#toast").inner_text())
            self.assertEqual(self.state.sync_all_calls, 1)
            page.evaluate("() => runSyncAllAccounts()")
            self.assertEqual(self.state.sync_all_calls, 1)
            with self.state.lock:
                self.state.healing = False
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && !b.disabled && b.textContent.trim() === '全部同步'; }",
                timeout=8000,
            )

            # 2) 关窗重开后，延迟旧 sync-all 响应不得覆盖新列表，也不得把按钮重新打成批量同步中
            self.state.reset()
            self.state.sync_all_mode = "stale_heal_done"
            self.state.sync_all_delay_ms = 700
            self.state.list_healing_override = False
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && !b.disabled && b.textContent.trim() === '全部同步'; }",
                timeout=8000,
            )
            page.click("#btnSyncAllAccounts")
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && b.disabled && b.textContent.trim() === '启动同步中...'; }"
            )
            page.click("#accountSyncModal .modal-head button.btn-sm:not(.btn-primary)")
            page.wait_for_function("() => !document.getElementById('accountSyncModal').classList.contains('show')")
            page.click("#btnAccountSyncTop")
            page.wait_for_selector("#accountSyncModal.show")
            page.wait_for_selector(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']")
            page.wait_for_function(
                """() => {
                  const b = document.getElementById('btnSyncAllAccounts');
                  const fresh = document.querySelector(".pg-acc-card[data-account-email='%s']");
                  const stale = document.querySelector(".pg-acc-card[data-account-email='stale-post@example.com']");
                  return !!(b && fresh && !stale && b.textContent.trim() !== '启动同步中...');
                }""" % FAKE_EMAIL,
                timeout=8000,
            )
            self.assertTrue(page.locator(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']").is_visible())
            self.assertEqual(page.locator(".pg-acc-card[data-account-email='stale-post@example.com']").count(), 0)
            page.wait_for_function(
                "() => { const b = document.getElementById('btnSyncAllAccounts'); return b && !b.disabled && b.textContent.trim() === '全部同步'; }",
                timeout=8000,
            )
            self.assertEqual(self.state.sync_all_calls, 1)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_05_unconfirmed_query_only_and_retry_confirmed_failures(self) -> None:
        self.state.reset()
        now = int(time.time())
        with self.state.lock:
            acc = self.state.accounts[0]
            acc["failed_targets"] = ["flow2api", "aistudio2api"]
            acc["gateways"]["aistudio2api"].update({
                "state": "unknown",
                "label": "状态未知",
                "sync_status": "unconfirmed",
                "sync_outcome": "unconfirmed",
                "sync_message": "导入结果未确认",
                "last_success_at": 0,
                "next_retry_at": 0,
                "retry_left_sec": 0,
            })
            acc["gateways"]["flow2api"].update({
                "state": "err",
                "label": "过期",
                "sync_status": "err",
                "sync_outcome": "failed",
                "sync_message": "确认失败",
                "last_success_at": now - 300,
            })
        ctx, page, page_errors, _ = self._open_google_modal()
        try:
            card = page.locator(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']")
            card_text = card.inner_text()
            self.assertIn("结果待确认", card_text)
            self.assertIn("查询状态", card_text)
            self.assertIn("待查询确认", card_text)
            self.assertNotIn("仅重试失败项 (2)", card_text)
            self.assertIn("仅重试失败项 (1)", card_text)
            self.assertEqual(
                card.locator("[data-pg-gw-row='aistudio2api'] [data-pg-action='retry-one']").count(),
                0,
            )
            self.assertEqual(
                card.locator("[data-pg-gw-row='aistudio2api'] [data-pg-action='query-status']").count(),
                1,
            )
            before_sync = self.state.sync_calls
            card.locator(".pg-acc-risk-clone[data-pg-action='query-status']").click()
            page.wait_for_timeout(400)
            self.assertEqual(self.state.sync_calls, before_sync, "查询待确认结果不得重复提交同步")
            card.locator("[data-pg-action='retry-failed']").click()
            page.wait_for_function(
                "() => document.querySelector('.pg-acc-card [data-pg-action=\"retry-failed\"]') === null",
                timeout=8000,
            )
            self.assertEqual(self.state.sync_calls, before_sync + 1)
            self.assertEqual(self.state.last_sync_payload.get("targets"), ["flow2api"])
            self.assertTrue(self.state.last_sync_payload.get("only_failed"))
            self.assertTrue(self.state.last_sync_payload.get("retry_confirmed"))
            self.assertNotIn("verify_only", self.state.last_sync_payload)
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()

    def test_05_manual_verify_409_backend_changed_to_failed_and_dual_account_isolation(self) -> None:
        now = int(time.time())
        second_email = "second.google@example.invalid"
        with self.state.lock:
            self.state.verify_409_once = True
            self.state.accounts[0]["failed_targets"] = []
            self.state.accounts[0]["gateways"]["flow2api"].update({
                "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced",
            })
            self.state.accounts[0]["gateways"]["aistudio2api"].update({
                "state": "unknown",
                "label": "状态未知",
                "sync_status": "unconfirmed",
                "sync_outcome": "unconfirmed",
                "can_query_original": False,
                "needs_manual_verify": True,
                "sync_message": "缺少原导入任务编号，请核实状态",
                "last_success_at": now - 600,
            })
            acc_b = json.loads(json.dumps(self.state.accounts[0]))
            acc_b["email"] = second_email
            acc_b["failed_targets"] = ["flow2api"]
            acc_b["gateways"]["aistudio2api"].update({
                "state": "ok", "label": "正常", "sync_status": "ok", "sync_outcome": "synced",
                "can_query_original": False, "needs_manual_verify": False,
            })
            acc_b["gateways"]["flow2api"].update({
                "state": "err", "label": "过期", "sync_status": "err", "sync_outcome": "failed",
                "sync_message": "已确认失败",
            })
            self.state.accounts.append(acc_b)

        ctx, page, page_errors, _ = self._open_google_modal()
        try:
            card_a = page.locator(f".pg-acc-card[data-account-email='{FAKE_EMAIL}']")
            card_b = page.locator(f".pg-acc-card[data-account-email='{second_email}']")
            card_a.wait_for(state="visible")
            card_b.wait_for(state="visible")

            # 1) 账号 A 点击「核实状态」遇后台变失败 409：发 verify_only:true，自动刷新出重试按钮，绝不自动重试
            card_a.locator(".pg-acc-risk-clone[data-pg-action='verify-status']").click()
            page.wait_for_function(
                f"() => Boolean(document.querySelector(\".pg-acc-card[data-account-email='{FAKE_EMAIL}'] [data-pg-action='retry-failed']\"))",
                timeout=8000,
            )
            self.assertEqual(len(self.state.sync_payloads), 1)
            self.assertEqual(
                self.state.sync_payloads[0],
                {"email": FAKE_EMAIL, "only_failed": True, "verify_only": True, "targets": ["aistudio2api"]},
            )

            # 2) 用户二次明确点击账号 A 的局部重试：才发 retry_confirmed:true（且无 verify_only）
            card_a.locator("[data-pg-action='retry-failed']").click()
            page.wait_for_function(
                f"() => document.querySelector(\".pg-acc-card[data-account-email='{FAKE_EMAIL}'] [data-pg-action='retry-failed']\") === null",
                timeout=8000,
            )
            self.assertEqual(len(self.state.sync_payloads), 2)
            self.assertEqual(
                self.state.sync_payloads[1],
                {"email": FAKE_EMAIL, "only_failed": True, "retry_confirmed": True, "targets": ["aistudio2api"]},
            )

            # 3) 双账号隔离：账号 B 独立执行局部重试，不串扰账号 A
            card_b.locator("[data-pg-action='retry-failed']").click()
            page.wait_for_function(
                f"() => document.querySelector(\".pg-acc-card[data-account-email='{second_email}'] [data-pg-action='retry-failed']\") === null",
                timeout=8000,
            )
            self.assertEqual(len(self.state.sync_payloads), 3)
            self.assertEqual(
                self.state.sync_payloads[2],
                {"email": second_email, "only_failed": True, "retry_confirmed": True, "targets": ["flow2api"]},
            )
            self.assertEqual(page_errors, [])
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()
