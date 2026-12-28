# -*- coding: utf-8 -*-
"""设置页“设置备份”折叠区的隔离 Playwright 回归测试。

使用临时端口与模拟 /api/settings/backups/* 接口托管真实 ui/ 资源，
不修改 app.py，不连接真实服务、账号或配置目录。
"""
from __future__ import annotations

import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"


class _MockBackupApiState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.proxy_url = "http://127.0.0.1:7897"
            self.low_credit_warn = 200
            self.can_undo = False
            self.create_delay = 0.0
            self.restore_fail_once = False
            self.token_seq = 0
            self.valid_token = ""
            self.backups = [
                {"id": "bak_same", "created_at": "2026-12-25 18:00:00"},
                {"id": "bak_diff", "created_at": "2026-12-25 17:30:00"},
            ]
            self.requests: list[tuple[str, str, dict]] = []

    def status_payload(self) -> dict:
        with self.lock:
            return {
                "seq": 1,
                "timestamp": "18:45:00",
                "running_count": 1,
                "total_count": 1,
                "autostart_count": 1,
                "all_autostart": True,
                "manager_autostart": False,
                "watchdog_enabled": True,
                "notify_enabled": True,
                "low_credit_warn": self.low_credit_warn,
                "cookie_expire_warn_days": 7,
                "colab_idle_stop_minutes": 30,
                "proxy_url": self.proxy_url,
                "total_log_mb": 0.5,
                "model_total": 10,
                "model_alias_count": 2,
                "total_watchdog_restarts": 0,
                "services": [
                    {
                        "id": "flow2api",
                        "name": "Flow2API",
                        "desc": "Flow2API 网关",
                        "port": 8009,
                        "admin_url": "http://127.0.0.1:8009/",
                        "running": True,
                        "user_stopped": False,
                        "pid": 9009,
                        "mem_mb": 20.0,
                        "autostart": True,
                        "watchdog_restarts": 0,
                        "account": {"state": "ok", "summary": "1 个正常账号"},
                    }
                ],
            }


def _make_handler(state: _MockBackupApiState):
    static = {
        "/style.css": "text/css",
        "/history.css": "text/css",
        "/access.css": "text/css",
        "/model_details.css": "text/css",
        "/app.js": "application/javascript",
        "/history.js": "application/javascript",
        "/access.js": "application/javascript",
        "/model_details.js": "application/javascript",
        "/ops.js": "application/javascript",
        "/nav.js": "application/javascript",
        "/plugins.js": "application/javascript",
        "/plugins.css": "text/css",
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            return

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, obj: dict) -> None:
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8") or "{}")

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self._send(200, (UI_DIR / "index.html").read_bytes(), "text/html; charset=utf-8")
                return
            if path in static:
                self._send(200, (UI_DIR / path[1:]).read_bytes(), static[path] + "; charset=utf-8")
                return
            if path == "/logo.png":
                logo = BASE_DIR / "assets" / "logo.png"
                self._send(200, logo.read_bytes() if logo.exists() else b"", "image/png")
                return
            if path == "/api/status":
                self._json(200, state.status_payload())
                return
            if path == "/api/preflight":
                self._json(200, {"ok": True, "checked_at": "18:45:00", "summary": {"pass": 1, "warn": 0, "error": 0}, "checks": []})
                return
            if path == "/api/settings/backups":
                with state.lock:
                    state.requests.append(("GET", path, {}))
                    payload = {"backups": list(state.backups), "can_undo": state.can_undo}
                self._json(200, payload)
                return
            self._json(404, {"error": "未找到接口"})

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            body = self._read_json()
            if path == "/api/settings/backups/create":
                with state.lock:
                    delay = state.create_delay
                    state.requests.append(("POST", path, body))
                if delay > 0:
                    time.sleep(delay)
                with state.lock:
                    new_id = f"bak_new_{len(state.backups) + 1}"
                    state.backups.insert(0, {"id": new_id, "created_at": "2026-12-25 18:46:00"})
                self._json(200, {"ok": True, "id": new_id})
                return

            if path == "/api/settings/backups/preview":
                bid = str(body.get("id") or "")
                with state.lock:
                    state.requests.append(("POST", path, body))
                    if bid == "bak_same":
                        self._json(200, {"changes": [], "token": ""})
                        return
                    state.token_seq += 1
                    tok = f"tok_{state.token_seq}"
                    state.valid_token = tok
                    changes = [
                        {
                            "key": "low_credit_warn",
                            "before": state.low_credit_warn,
                            "after": 500,
                        },
                        {
                            "key": "grok_channels",
                            "before": {"web": True, "build": True},
                            "after": {"web": True, "build": False, "console": True},
                        },
                        {
                            "key": "v1_disabled_models",
                            "before": [],
                            "after": ["demo/<img src=x onerror=window.__xss=1>"],
                        },
                    ]
                self._json(200, {"changes": changes, "token": tok})
                return

            if path == "/api/settings/backups/restore":
                with state.lock:
                    state.requests.append(("POST", path, body))
                    if state.restore_fail_once:
                        state.restore_fail_once = False
                        self._json(409, {"error": "预览凭证已过期，请重新预览后再确认恢复"})
                        return
                    if not body.get("confirm") or body.get("token") != state.valid_token:
                        self._json(400, {"error": "确认参数或凭证无效"})
                        return
                    state.low_credit_warn = 500
                    state.can_undo = True
                self._json(200, {"ok": True})
                return

            if path == "/api/settings/backups/undo":
                with state.lock:
                    state.requests.append(("POST", path, body))
                    if not body.get("confirm") or not state.can_undo:
                        self._json(400, {"error": "当前无法撤销上次恢复"})
                        return
                    state.low_credit_warn = 200
                    state.can_undo = False
                self._json(200, {"ok": True, "skipped": ["v1_max_concurrent", "grok_channels"]})
                return

            self._json(404, {"error": "未找到接口"})

    return Handler


class SettingsBackupsUiE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockBackupApiState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, args=(0.05,), daemon=True)
        cls.thread.start()
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(2)

    def setUp(self) -> None:
        self.state.reset()
        self.context = self.browser.new_context(viewport={"width": 1360, "height": 820})
        self.page = self.context.new_page()

    def tearDown(self) -> None:
        self.context.close()

    def _open_settings_and_expand_backups(self) -> None:
        self.page.goto(self.base + "/", wait_until="load")
        self.page.wait_for_function("() => document.body.getAttribute('data-pg-view') === 'overview'")
        self.page.click('.desktop-nav-item[data-view="settings"]')
        self.page.wait_for_function("() => document.body.getAttribute('data-pg-view') === 'settings'")
        # 默认折叠
        self.assertFalse(self.page.eval_on_selector("#settingsBackupFold", "el => el.open"))
        self.page.click("#settingsBackupSummary")
        self.page.wait_for_function("() => document.getElementById('settingsBackupSelect').options.length >= 2")

    def test_01_scope_create_dedup_and_no_change_disables_restore(self) -> None:
        self._open_settings_and_expand_backups()
        scope_text = (self.page.text_content(".settings-backup-scope") or "").strip()
        self.assertEqual(
            scope_text,
            "仅备份本机的守护、通知、预警、并发等设置，不含账号凭据、代理地址、任务和作品。",
        )
        self.assertNotIn("自动启动", scope_text)

        # 防重复提交：慢创建时双击只发一次 POST
        self.state.create_delay = 0.25
        self.page.evaluate("""() => {
          document.getElementById('btnSettingsBackupCreate').click();
          document.getElementById('btnSettingsBackupCreate').click();
        }""")
        self.page.wait_for_function("() => (document.getElementById('settingsBackupFeedback').textContent || '').includes('已创建')")
        create_calls = [r for r in self.state.requests if r[1] == "/api/settings/backups/create"]
        self.assertEqual(len(create_calls), 1)
        self.assertEqual(create_calls[0][2], {})

        # 选择无变化备份：不可恢复
        self.page.select_option("#settingsBackupSelect", "bak_same")
        self.page.click("#btnSettingsBackupPreview")
        self.page.wait_for_function("() => (document.getElementById('settingsBackupChanges').textContent || '').includes('无需恢复')")
        self.assertTrue(self.page.is_hidden("#settingsBackupRestoreConfirmBox"))
        self.assertTrue(self.page.is_disabled("#btnSettingsBackupRestore"))

    def test_02_preview_xss_safe_expired_repreview_restore_and_undo_preserves_dirty_form(self) -> None:
        self._open_settings_and_expand_backups()
        self.state.restore_fail_once = True

        # 选择有变化备份并预览
        self.page.select_option("#settingsBackupSelect", "bak_diff")
        self.page.click("#btnSettingsBackupPreview")
        self.page.wait_for_function("() => document.querySelectorAll('.settings-backup-change-row').length === 3")

        # 安全文本渲染与真实白名单中文字段（grok_channels 仅展示 Web / Build，不展示 console）
        self.assertIsNone(self.page.evaluate("() => window.__xss || null"))
        changes_text = self.page.text_content("#settingsBackupChanges") or ""
        self.assertIn("低积分预警阈值", changes_text)
        self.assertIn("Grok 渠道开关（仅 Web / Build）", changes_text)
        self.assertIn("Web 开启、Build 关闭", changes_text)
        self.assertNotIn("console", changes_text.lower())
        self.assertIn("聚合网关禁用模型", changes_text)
        self.assertIn("demo/<img src=x onerror=window.__xss=1>", changes_text)

        # 未勾选确认前恢复按钮禁用
        self.assertTrue(self.page.is_disabled("#btnSettingsBackupRestore"))
        self.page.check("#chkSettingsBackupRestoreConfirm")
        self.assertFalse(self.page.is_disabled("#btnSettingsBackupRestore"))

        # 首次恢复命中 409 过期错误 -> 显示中文错误与重新预览按钮
        self.page.click("#btnSettingsBackupRestore")
        self.page.wait_for_function("() => (document.getElementById('settingsBackupFeedback').textContent || '').includes('预览凭证已过期')")
        self.assertFalse(self.page.is_hidden("#btnSettingsBackupRePreview"))
        self.assertTrue(self.page.is_disabled("#btnSettingsBackupRestore"))

        # 点击重新预览获取新 token，再次勾选确认并恢复成功
        self.page.click("#btnSettingsBackupRePreview")
        self.page.wait_for_function("() => document.getElementById('btnSettingsBackupRePreview').hidden === true")
        self.page.check("#chkSettingsBackupRestoreConfirm")
        self.page.click("#btnSettingsBackupRestore")
        self.page.wait_for_function("() => (document.getElementById('settingsBackupFeedback').textContent || '').includes('已恢复所选设置备份')")

        # 验证契约载荷与未脏表单自动同步（不改动代理地址）
        restore_calls = [r for r in self.state.requests if r[1] == "/api/settings/backups/restore"]
        self.assertEqual(len(restore_calls), 2)
        self.assertEqual(restore_calls[-1][2], {"id": "bak_diff", "token": "tok_2", "confirm": True})
        self.assertEqual(self.page.input_value("#cfgProxyUrl"), "http://127.0.0.1:7897")
        self.assertEqual(self.page.input_value("#cfgLowCreditWarn"), "500")
        self.assertFalse(self.page.is_disabled("#btnSettingsBackupUndo"))

        # 用户修改表单形成未保存草稿，再执行撤销上次恢复 -> 必须保留草稿且反馈跳过项
        self.page.fill("#cfgLowCreditWarn", "888")
        self.page.click("#btnSettingsBackupUndo")
        self.assertFalse(self.page.is_hidden("#settingsBackupUndoConfirmBox"))
        self.page.click("#btnSettingsBackupUndoConfirm")
        self.page.wait_for_function("() => (document.getElementById('settingsBackupFeedback').textContent || '').includes('已撤销上次恢复')")

        undo_calls = [r for r in self.state.requests if r[1] == "/api/settings/backups/undo"]
        self.assertEqual(len(undo_calls), 1)
        self.assertEqual(undo_calls[0][2], {"confirm": True})

        fb = self.page.text_content("#settingsBackupFeedback") or ""
        self.assertIn("以下项已跳过：聚合网关最大并发、Grok 渠道开关（仅 Web / Build）", fb)
        self.assertIn("未保存的表单修改", fb)
        # 未保存草稿绝不被覆盖
        self.assertEqual(self.page.input_value("#cfgLowCreditWarn"), "888")
        self.assertTrue(self.page.is_disabled("#btnSettingsBackupUndo"))


if __name__ == "__main__":
    unittest.main()
