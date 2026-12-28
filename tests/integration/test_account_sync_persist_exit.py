# -*- coding: utf-8 -*-
"""账号档案后台落盘与管家退出的独立子进程对照。

只用临时目录、随机回环端口、假账号。禁止连接 18999，禁止真实账号或桌面。
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

FORBIDDEN_PORT = 18999
ROOT = Path(__file__).resolve().parents[2]
PY = sys.executable
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.account_sync import AccountSyncManager, _atomic_write_accounts
from tests.compat.manager_exit import ManagerExitController


FAKE_A = "fake-a@example.test"
FAKE_B = "fake-b@example.test"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = int(sock.getsockname()[1])
    if port == FORBIDDEN_PORT:
        return _free_port()
    return port


def _port_open(port: int) -> bool:
    if port == FORBIDDEN_PORT:
        raise AssertionError("refusing to probe forbidden port")
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.3)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _can_bind(port: int) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def _http_json(port: int, timeout: float = 0.6) -> dict | None:
    if port == FORBIDDEN_PORT:
        raise AssertionError("refusing to call forbidden port")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/status", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _wait_file(path: Path, timeout: float = 6.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if path.exists():
            return True
        time.sleep(0.03)
    return False


class _GatewayHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        return

    def do_GET(self) -> None:
        body = b'{"ok":true,"role":"gateway-dummy"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class _ManagerHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        return

    def handle(self) -> None:
        controller = getattr(self.server, "exit_controller", None)
        if controller is not None and not controller.begin_request():
            self.close_connection = True
            try:
                body = b'{"ok":false,"error":"manager shutting down"}'
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception:
                pass
            return
        try:
            super().handle()
        finally:
            if controller is not None:
                controller.end_request()

    def do_GET(self) -> None:
        mode = os.environ.get("EXIT_MODE", "")
        tmp = Path(os.environ["EXIT_TMP"])
        if mode == "hung_readonly":
            (tmp / "hung.started").write_text("1", encoding="utf-8")
            time.sleep(60)
        body = b'{"ok":true,"role":"manager-dummy","status":"ready"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class FakeWindow:
    def __init__(self) -> None:
        self.hidden = False
        self.destroyed = False

    def hide(self) -> None:
        self.hidden = True

    def destroy(self) -> None:
        self.destroyed = True
        self.hidden = True


def _child_main() -> None:
    mode = os.environ["EXIT_MODE"]
    tmp = Path(os.environ["EXIT_TMP"])
    port = int(os.environ["EXIT_PORT"])
    if port == FORBIDDEN_PORT:
        raise SystemExit("child refused forbidden port")
    ready = tmp / "ready"
    hidden_done = tmp / "hidden"
    hide_cmd = tmp / "hide.cmd"
    exit_cmd = tmp / "exit.cmd"
    window = FakeWindow()
    if mode in {"slow_save", "exception_save", "concurrent_save"}:
        controller = ManagerExitController()
    else:
        controller = ManagerExitController(
            inflight_wait_sec=0.4,
            component_wait_sec=0.2,
            http_join_sec=0.4,
            watchdog_sec=1.6,
        )
    controller.bind_window(window)

    mgr_dir = tmp / "GatewayManager"
    mgr_dir.mkdir(parents=True, exist_ok=True)
    store = mgr_dir / "account-profiles.json"
    store.write_text(
        json.dumps([{"email": FAKE_A, "keep": True, "last_status": "idle"}], ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    manager = AccountSyncManager(
        manager_dir=str(mgr_dir),
        workspace_dir=str(tmp),
        default_proxy_url="http://127.0.0.1:9",
        admin_token_getter=lambda _sid: "dummy-token",
    )
    manager.set_persist_guard(controller.begin_write, controller.end_write)

    server = ThreadingHTTPServer(("127.0.0.1", port), _ManagerHandler)
    serve_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.05},
        daemon=True,
        name="child-http-serve",
    )
    controller.bind_http(server, serve_thread)
    serve_thread.start()
    ready.write_text(str(port), encoding="utf-8")

    real_atomic = _atomic_write_accounts

    def _slow_atomic(path: str, accounts: list) -> None:
        (tmp / "write.started").write_text("1", encoding="utf-8")
        time.sleep(2.0)
        real_atomic(path, accounts)
        (tmp / "write.done").write_text("1", encoding="utf-8")

    def _boom_atomic(path: str, accounts: list) -> None:
        (tmp / "write.started").write_text("1", encoding="utf-8")
        time.sleep(0.3)
        raise OSError("simulated persist failure")

    patches = []
    if mode == "slow_save":
        patches.append(patch("core.account_sync._atomic_write_accounts", side_effect=_slow_atomic))
    elif mode == "exception_save":
        patches.append(patch("core.account_sync._atomic_write_accounts", side_effect=_boom_atomic))
    elif mode == "concurrent_save":
        patches.append(patch("core.account_sync._atomic_write_accounts", side_effect=_slow_atomic))

    for item in patches:
        item.start()
    try:
        if mode == "hide":
            while not hide_cmd.exists():
                time.sleep(0.03)
            window.hide()
            hidden_done.write_text("hidden", encoding="utf-8")
            while not exit_cmd.exists():
                time.sleep(0.03)
            controller.request_exit(wait=False)
            time.sleep(6)
            raise SystemExit("hide child hung after exit request")

        if mode == "hung_readonly":
            while not (tmp / "hung.started").exists():
                time.sleep(0.02)
            while not exit_cmd.exists():
                time.sleep(0.03)
            controller.request_exit(wait=False)
            time.sleep(6)
            raise SystemExit("hung readonly child hung after exit request")

        def _mutate() -> None:
            if mode == "concurrent_save":
                threads = [
                    threading.Thread(target=lambda: manager.upsert_account({"email": FAKE_A, "auto_heal": False})),
                    threading.Thread(target=lambda: manager.upsert_account({"email": FAKE_B})),
                ]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(8)
            else:
                manager.upsert_account({
                    "email": FAKE_A,
                    "auto_heal": False,
                    "proxy_url": "http://127.0.0.1:9",
                })

        worker = threading.Thread(target=_mutate, name="account-save-worker")
        worker.start()
        while not (tmp / "write.started").exists():
            time.sleep(0.02)
        time.sleep(0.1)
        while not exit_cmd.exists():
            time.sleep(0.03)
        if mode == "concurrent_save":
            threads = [
                threading.Thread(target=lambda: controller.request_exit(wait=False)),
                threading.Thread(target=lambda: controller.request_exit(wait=False)),
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(1)
        else:
            controller.request_exit(wait=False)
        time.sleep(8)
        raise SystemExit("account sync child hung after exit request")
    finally:
        for item in patches:
            item.stop()


def _gateway_main() -> None:
    port = int(os.environ["GATEWAY_PORT"])
    if port == FORBIDDEN_PORT:
        raise SystemExit("gateway refused forbidden port")
    ready = Path(os.environ["GATEWAY_READY"])
    server = ThreadingHTTPServer(("127.0.0.1", port), _GatewayHandler)
    thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.05},
        daemon=True,
    )
    thread.start()
    ready.write_text(str(port), encoding="utf-8")
    while True:
        time.sleep(0.2)


class AccountSyncPersistExitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_acc_exit_")))
        self.gateway_port = _free_port()
        self.manager_port = _free_port()
        while self.manager_port == self.gateway_port:
            self.manager_port = _free_port()
        self.gateway_ready = self.tmp / "gateway.ready"
        self.child_ready = self.tmp / "ready"
        env = os.environ.copy()
        env.update({
            "GATEWAY_PORT": str(self.gateway_port),
            "GATEWAY_READY": str(self.gateway_ready),
            "PYTHONUNBUFFERED": "1",
            "PYTHONPATH": str(ROOT),
        })
        self.gateway = subprocess.Popen(
            [PY, str(Path(__file__).resolve()), "--gateway"],
            cwd=tempfile.gettempdir(),  # 子进程通过环境变量定位临时数据，避免 Windows 工作目录锁。
            env=env,
        )
        self.addCleanup(self._stop_gateway)
        self.assertTrue(_wait_file(self.gateway_ready), "gateway dummy did not start")
        self.assertEqual(_http_json(self.gateway_port), {"ok": True, "role": "gateway-dummy"})
        self.child: subprocess.Popen | None = None

    def _stop_proc(self, proc: subprocess.Popen | None) -> None:
        if proc is None or proc.poll() is not None:
            return
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2)

    def _stop_gateway(self) -> None:
        self._stop_proc(self.gateway)

    def tearDown(self) -> None:
        self._stop_proc(self.child)

    def _spawn_child(self, mode: str) -> subprocess.Popen:
        env = os.environ.copy()
        env.update({
            "EXIT_MODE": mode,
            "EXIT_TMP": str(self.tmp),
            "EXIT_PORT": str(self.manager_port),
            "PYTHONUNBUFFERED": "1",
            "PYTHONPATH": str(ROOT),
        })
        self.child = subprocess.Popen(
            [PY, str(Path(__file__).resolve()), "--child"],
            cwd=tempfile.gettempdir(),  # 子进程通过环境变量定位临时数据，避免 Windows 工作目录锁。
            env=env,
        )
        cmdline = " ".join(self.child.args) if isinstance(self.child.args, list) else str(self.child.args)
        self.assertNotIn("app.py", cmdline)
        self.assertNotIn(str(FORBIDDEN_PORT), cmdline)
        return self.child

    def _assert_gateway_alive(self) -> None:
        self.assertIsNone(self.gateway.poll())
        self.assertEqual(_http_json(self.gateway_port), {"ok": True, "role": "gateway-dummy"})

    def _assert_child_exited_and_port_released(self, timeout: float = 6.0) -> None:
        assert self.child is not None
        try:
            code = self.child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.fail("manager child did not exit in time")
        self.assertEqual(code, 0)
        deadline = time.time() + 2
        released = False
        while time.time() < deadline:
            if (not _port_open(self.manager_port)) and _can_bind(self.manager_port):
                released = True
                break
            time.sleep(0.05)
        self.assertTrue(released, "manager port was not released for rebind")
        self._assert_gateway_alive()

    def _store(self) -> Path:
        return self.tmp / "GatewayManager" / "account-profiles.json"

    def test_slow_account_save_survives_exit(self) -> None:
        self._spawn_child("slow_save")
        self.assertTrue(_wait_file(self.child_ready))
        self.assertTrue(_wait_file(self.tmp / "write.started", timeout=4), "slow account save did not start")
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")
        self._assert_child_exited_and_port_released()
        saved = json.loads(self._store().read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["email"], FAKE_A)
        self.assertFalse(saved[0]["auto_heal"])
        self.assertEqual(saved[0]["proxy_url"], "http://127.0.0.1:9")
        self.assertTrue((self.tmp / "write.done").exists())
        leftovers = list((self.tmp / "GatewayManager").glob(".account-profiles-*.tmp"))
        self.assertEqual(leftovers, [])

    def test_exception_account_save_keeps_original_and_exits(self) -> None:
        self._spawn_child("exception_save")
        self.assertTrue(_wait_file(self.child_ready))
        self.assertTrue(_wait_file(self.tmp / "write.started", timeout=4), "failing account save did not start")
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")
        self._assert_child_exited_and_port_released()
        saved = json.loads(self._store().read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["email"], FAKE_A)
        self.assertTrue(saved[0]["keep"])
        self.assertFalse((self.tmp / "write.done").exists())

    def test_concurrent_account_save_and_exit(self) -> None:
        self._spawn_child("concurrent_save")
        self.assertTrue(_wait_file(self.child_ready))
        self.assertTrue(_wait_file(self.tmp / "write.started", timeout=4), "concurrent account save did not start")
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")
        self._assert_child_exited_and_port_released(timeout=8.0)
        raw = self._store().read_text(encoding="utf-8")
        saved = json.loads(raw)
        emails = {item["email"] for item in saved}
        self.assertIn(FAKE_A, emails)
        self.assertNotEqual(raw.strip(), "[")
        self.assertTrue((self.tmp / "write.done").exists())

    def test_hung_readonly_still_exits_and_keeps_gateway(self) -> None:
        self._spawn_child("hung_readonly")
        self.assertTrue(_wait_file(self.child_ready))
        worker = threading.Thread(target=lambda: _http_json(self.manager_port, timeout=8), daemon=True)
        worker.start()
        self.assertTrue(_wait_file(self.tmp / "hung.started", timeout=4), "hung readonly did not start")
        started = time.time()
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")
        self._assert_child_exited_and_port_released(timeout=4.5)
        self.assertLess(time.time() - started, 4.5)
        worker.join(1)
        saved = json.loads(self._store().read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["email"], FAKE_A)

    def test_hide_keeps_serving_until_explicit_exit(self) -> None:
        child = self._spawn_child("hide")
        self.assertTrue(_wait_file(self.child_ready))
        (self.tmp / "hide.cmd").write_text("hide", encoding="utf-8")
        self.assertTrue(_wait_file(self.tmp / "hidden"))
        self.assertIsNone(child.poll())
        self.assertEqual((_http_json(self.manager_port) or {}).get("status"), "ready")
        self._assert_gateway_alive()
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")
        self._assert_child_exited_and_port_released()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--child":
        _child_main()
    elif len(sys.argv) > 1 and sys.argv[1] == "--gateway":
        _gateway_main()
    else:
        unittest.main()
