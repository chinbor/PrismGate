# -*- coding: utf-8 -*-
"""管家退出的独立子进程对照。

只用临时目录、随机回环端口、假窗口和假托盘。
禁止连接 18999，禁止启动真实管家或真实网关。
"""
from __future__ import annotations

import errno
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

FORBIDDEN_PORT = 18999
ROOT = Path(__file__).resolve().parents[2]
PY = sys.executable
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.compat.manager_exit import ManagerExitController
from core.settings_store import atomic_write_json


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


def _http_json(port: int, path: str = "/status", timeout: float = 0.6) -> dict | None:
    if port == FORBIDDEN_PORT:
        raise AssertionError("refusing to call forbidden port")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _http_post(port: int, path: str, payload: dict | None = None, timeout: float = 6.0) -> dict | None:
    if port == FORBIDDEN_PORT:
        raise AssertionError("refusing to call forbidden port")
    data = json.dumps(payload or {}).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {"ok": True, "status": resp.status}
    except Exception:
        return None


def _wait_file(path: Path, timeout: float = 6.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if path.exists():
            return True
        time.sleep(0.03)
    return False


def _is_transient_cleanup_error(exc: BaseException) -> bool:
    if not isinstance(exc, OSError):
        return False
    if getattr(exc, "winerror", None) in {5, 32}:
        return True
    return exc.errno in {errno.EACCES, errno.EAGAIN, 13}


def _cleanup_tempdir(tmpdir: tempfile.TemporaryDirectory, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            tmpdir.cleanup()
            return
        except OSError as exc:
            if (not _is_transient_cleanup_error(exc)) or time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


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
        if mode in {"hung_readonly", "hung_readonly_with_write"}:
            (tmp / "hung.started").write_text("1", encoding="utf-8")
            time.sleep(60)
        body = b'{"ok":true,"role":"manager-dummy","status":"ready"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        tmp = Path(os.environ["EXIT_TMP"])
        mode = os.environ.get("EXIT_MODE", "")
        target = tmp / "settings.json"
        controller = getattr(self.server, "exit_controller", None)
        tracked = False
        if controller is not None:
            tracked = bool(controller.begin_write())
            if not tracked:
                body = b'{"ok":false,"error":"manager shutting down"}'
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        (tmp / "write.started").write_text("1", encoding="utf-8")
        try:
            if mode == "slow_atomic":
                time.sleep(2.0)
                atomic_write_json(str(target), {"keep": False, "n": 2, "token": "fake-exit-token"})
            elif mode == "slow_nonatomic":
                with open(target, "w", encoding="utf-8") as handle:
                    handle.write("{")
                    handle.flush()
                    time.sleep(2.0)
                    handle.seek(0)
                    handle.truncate()
                    json.dump({"keep": False, "n": 2, "token": "fake-exit-token"}, handle)
            elif mode == "exception_write":
                time.sleep(0.3)
                raise RuntimeError("simulated persist failure")
            elif mode == "concurrent_write":
                time.sleep(1.8)
                atomic_write_json(str(target), {"keep": False, "n": 2, "token": "fake-exit-token"})
            elif mode == "hung_readonly_with_write":
                time.sleep(1.8)
                atomic_write_json(str(target), {"keep": False, "n": 2, "token": "fake-exit-token"})
            (tmp / "write.done").write_text("1", encoding="utf-8")
            body = b'{"ok":true,"saved":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            if tracked and controller is not None:
                controller.end_write()


class FakeWindow:
    def __init__(self, *, hidden: bool = False, block: bool = False) -> None:
        self.hidden = hidden
        self.block = block
        self.destroyed = False

    def hide(self) -> None:
        self.hidden = True

    def destroy(self) -> None:
        if self.block:
            time.sleep(60)
        self.destroyed = True
        self.hidden = True


class FakeTray:
    def __init__(self, *, block: bool = False) -> None:
        self.block = block
        self.stopped = False

    def stop(self) -> None:
        if self.block:
            time.sleep(60)
        self.stopped = True


def _child_app_settings(tmp: Path, port: int, ready: Path, exit_cmd: Path) -> None:
    """用真实 app 处理器与临时 settings.json 验证慢写不被 os._exit 截断。"""
    from tests.compat import http_host as app
    from unittest.mock import patch

    from core.settings_store import SettingsStore, manager_settings_defaults

    if port == FORBIDDEN_PORT:
        raise SystemExit("child refused forbidden port")
    path = tmp / "settings.json"
    original = {
        "watchdog_enabled": True,
        "notify_enabled": True,
        "v1_api_key": "gm_fake_exit_key",
        "admin_auth": {"username": "admin", "password": "fake-admin-pass"},
        "user_stopped_services": [],
    }
    path.write_text(json.dumps(original, ensure_ascii=False, indent=2), encoding="utf-8")
    store = SettingsStore(str(path), manager_settings_defaults())
    loaded = store.load()
    app._SETTINGS_STORE = store
    app.SETTINGS_PATH = str(path)
    app.track_settings_writes(store)
    app._sync_settings_memory(loaded)
    app._LIFECYCLE = None

    real_atomic = atomic_write_json

    def _slow_atomic(target: str, data: dict) -> None:
        (tmp / "write.started").write_text("1", encoding="utf-8")
        time.sleep(2.0)
        real_atomic(target, data)
        (tmp / "write.done").write_text("1", encoding="utf-8")

    server = ThreadingHTTPServer(("127.0.0.1", port), app.ManagerRequestHandler)
    serve_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.05},
        daemon=True,
        name="child-app-http-serve",
    )
    app._MANAGER_EXIT.bind_http(server, serve_thread)
    serve_thread.start()
    ready.write_text(str(port), encoding="utf-8")
    with patch.object(app.subprocess, "Popen"), patch.object(app.subprocess, "run"), patch(
        "core.settings_store.atomic_write_json", side_effect=_slow_atomic
    ):
        while not (tmp / "write.started").exists():
            time.sleep(0.02)
        time.sleep(0.1)
        app._MANAGER_EXIT.request_exit(wait=False)
        time.sleep(8)
        raise SystemExit("app settings child hung after exit request")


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
    window = None if mode == "no_window" else FakeWindow(
        hidden=(mode == "no_window"),
        block=(mode == "destroy_block"),
    )
    tray = FakeTray(block=(mode == "stop_block"))
    if mode in {
        "slow_atomic",
        "slow_nonatomic",
        "exception_write",
        "concurrent_write",
        "app_settings",
        "hung_readonly_with_write",
    }:
        controller = ManagerExitController()
    else:
        controller = ManagerExitController(
            inflight_wait_sec=0.4,
            component_wait_sec=0.2,
            http_join_sec=0.4,
            watchdog_sec=1.6,
        )
    controller.bind_window(window)
    controller.bind_tray(tray)

    if mode in {
        "slow_atomic",
        "slow_nonatomic",
        "exception_write",
        "concurrent_write",
        "hung_readonly_with_write",
    }:
        (tmp / "settings.json").write_text(
            json.dumps({"keep": True, "n": 1, "token": "fake-exit-token"}, ensure_ascii=False),
            encoding="utf-8",
        )

    if mode == "incomplete":
        ready.write_text("incomplete", encoding="utf-8")
        controller.request_exit(wait=False)
        time.sleep(5)
        raise SystemExit("incomplete startup exit hung")

    if mode == "app_settings":
        _child_app_settings(tmp, port, ready, exit_cmd)
        return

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

    if mode == "hide":
        while not hide_cmd.exists():
            time.sleep(0.03)
        if window is not None:
            window.hide()
        hidden_done.write_text("hidden", encoding="utf-8")
        while not exit_cmd.exists():
            time.sleep(0.03)
    else:
        while not exit_cmd.exists():
            time.sleep(0.03)

    if mode in {
        "slow_atomic",
        "slow_nonatomic",
        "exception_write",
        "concurrent_write",
        "hung_readonly_with_write",
    }:
        while not (tmp / "write.started").exists():
            time.sleep(0.02)
        time.sleep(0.1)
        if mode == "concurrent_write":
            threads = [
                threading.Thread(target=lambda: controller.request_exit(wait=False)),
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
        raise SystemExit("manager child hung after slow write exit")

    if mode == "repeat_exit":
        threads = [
            threading.Thread(target=lambda: controller.request_exit(wait=False)),
            threading.Thread(target=lambda: controller.request_exit(wait=False)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(1)
    elif mode == "tray_callback":
        def _tray_quit() -> None:
            controller.request_exit(wait=False)

        callback = threading.Thread(target=_tray_quit, name="fake-tray-callback")
        callback.start()
        callback.join(1.0)
        if callback.is_alive():
            raise SystemExit("tray callback blocked")
    else:
        controller.request_exit(wait=False)

    time.sleep(6)
    raise SystemExit("manager child hung after exit request")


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


class ManagerExitProcessTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="pg_exit_")
        self.tmp = Path(self._tmpdir.name)
        self.addCleanup(self._cleanup_tmpdir)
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
            cwd=str(self.tmp),
            env=env,
        )
        self.addCleanup(self._stop_gateway)
        self.assertTrue(_wait_file(self.gateway_ready), "gateway dummy did not start")
        self.assertEqual(_http_json(self.gateway_port), {"ok": True, "role": "gateway-dummy"})
        self.child: subprocess.Popen | None = None

    def _stop_proc(self, proc: subprocess.Popen | None) -> None:
        if proc is None:
            return
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
        self.assertIsNotNone(proc.poll(), "child process did not exit")

    def _stop_gateway(self) -> None:
        self._stop_proc(self.gateway)

    def _cleanup_tmpdir(self) -> None:
        self._stop_proc(self.child)
        self._stop_gateway()
        if self.child is not None:
            self.assertIsNotNone(self.child.poll(), "manager child still running before cleanup")
        self.assertIsNotNone(self.gateway.poll(), "gateway dummy still running before cleanup")
        _cleanup_tempdir(self._tmpdir)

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
            cwd=str(self.tmp),
            env=env,
        )
        cmdline = " ".join(self.child.args) if isinstance(self.child.args, list) else str(self.child.args)
        self.assertNotIn("app.py", cmdline)
        self.assertNotIn(str(FORBIDDEN_PORT), cmdline)
        return self.child

    def _assert_gateway_alive(self) -> None:
        self.assertIsNone(self.gateway.poll())
        self.assertEqual(_http_json(self.gateway_port), {"ok": True, "role": "gateway-dummy"})

    def _assert_child_exited_and_port_released(self, timeout: float = 4.0) -> None:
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
        rebound = ThreadingHTTPServer(("127.0.0.1", self.manager_port), _ManagerHandler)
        try:
            self.assertEqual(int(rebound.server_port), self.manager_port)
        finally:
            rebound.server_close()
        self._assert_gateway_alive()

    def _signal_exit(self) -> None:
        (self.tmp / "exit.cmd").write_text("exit", encoding="utf-8")

    def test_normal_exit_releases_port(self) -> None:
        child = self._spawn_child("normal")
        self.assertTrue(_wait_file(self.child_ready))
        self.assertEqual((_http_json(self.manager_port) or {}).get("role"), "manager-dummy")
        self._signal_exit()
        self._assert_child_exited_and_port_released()
        self.assertEqual(child.returncode, 0)

    def test_destroy_block_still_exits(self) -> None:
        self._spawn_child("destroy_block")
        self.assertTrue(_wait_file(self.child_ready))
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=4.5)

    def test_tray_stop_block_still_exits(self) -> None:
        self._spawn_child("stop_block")
        self.assertTrue(_wait_file(self.child_ready))
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=4.5)

    def test_concurrent_status_polling_during_exit(self) -> None:
        self._spawn_child("normal")
        self.assertTrue(_wait_file(self.child_ready))
        stop = threading.Event()

        def _poll() -> None:
            while not stop.is_set():
                _http_json(self.manager_port, timeout=0.2)
                time.sleep(0.03)

        poller = threading.Thread(target=_poll, daemon=True)
        poller.start()
        try:
            self._signal_exit()
            self._assert_child_exited_and_port_released()
        finally:
            stop.set()
            poller.join(1)

    def test_repeated_exit_is_idempotent(self) -> None:
        self._spawn_child("repeat_exit")
        self.assertTrue(_wait_file(self.child_ready))
        self._signal_exit()
        self._assert_child_exited_and_port_released()

    def test_hide_keeps_serving_until_explicit_exit(self) -> None:
        child = self._spawn_child("hide")
        self.assertTrue(_wait_file(self.child_ready))
        (self.tmp / "hide.cmd").write_text("hide", encoding="utf-8")
        self.assertTrue(_wait_file(self.tmp / "hidden"))
        self.assertIsNone(child.poll())
        self.assertEqual((_http_json(self.manager_port) or {}).get("status"), "ready")
        self._assert_gateway_alive()
        self._signal_exit()
        self._assert_child_exited_and_port_released()

    def test_tray_callback_returns_without_waiting_destroy(self) -> None:
        self._spawn_child("tray_callback")
        self.assertTrue(_wait_file(self.child_ready))
        self._signal_exit()
        self._assert_child_exited_and_port_released()

    def test_incomplete_startup_exits_self_only(self) -> None:
        self._spawn_child("incomplete")
        self.assertTrue(_wait_file(self.child_ready))
        assert self.child is not None
        self.child.wait(timeout=4)
        self.assertEqual(self.child.returncode, 0)
        self._assert_gateway_alive()
        self.assertTrue(_can_bind(self.manager_port))

    def test_no_window_mode_exits_and_releases_port(self) -> None:
        self._spawn_child("no_window")
        self.assertTrue(_wait_file(self.child_ready))
        self._signal_exit()
        self._assert_child_exited_and_port_released()

    def _start_slow_write(self) -> threading.Thread:
        result: dict[str, object] = {}

        def _post() -> None:
            result["resp"] = _http_post(self.manager_port, "/save", timeout=8)

        worker = threading.Thread(target=_post, daemon=True)
        worker.start()
        self.assertTrue(_wait_file(self.tmp / "write.started", timeout=4), "slow write did not start")
        worker.result = result  # type: ignore[attr-defined]
        return worker

    def test_slow_atomic_write_survives_exit(self) -> None:
        self._spawn_child("slow_atomic")
        self.assertTrue(_wait_file(self.child_ready))
        worker = self._start_slow_write()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        saved = json.loads((self.tmp / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["n"], 2)
        self.assertTrue((self.tmp / "write.done").exists())
        self._assert_gateway_alive()

    def test_slow_nonatomic_write_is_not_truncated(self) -> None:
        self._spawn_child("slow_nonatomic")
        self.assertTrue(_wait_file(self.child_ready))
        worker = self._start_slow_write()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        raw = (self.tmp / "settings.json").read_text(encoding="utf-8")
        saved = json.loads(raw)
        self.assertEqual(saved["n"], 2)
        self.assertNotEqual(raw.strip(), "{")
        self._assert_gateway_alive()

    def test_exception_write_keeps_original_and_exits(self) -> None:
        self._spawn_child("exception_write")
        self.assertTrue(_wait_file(self.child_ready))
        worker = self._start_slow_write()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        saved = json.loads((self.tmp / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["n"], 1)
        self.assertFalse((self.tmp / "write.done").exists())
        self._assert_gateway_alive()

    def test_concurrent_exit_during_slow_write(self) -> None:
        self._spawn_child("concurrent_write")
        self.assertTrue(_wait_file(self.child_ready))
        worker = self._start_slow_write()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        saved = json.loads((self.tmp / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["n"], 2)
        self._assert_gateway_alive()

    def test_app_settings_slow_write_survives_production_exit(self) -> None:
        self._spawn_child("app_settings")
        self.assertTrue(_wait_file(self.child_ready))
        result: dict[str, object] = {}

        def _post() -> None:
            result["resp"] = _http_post(
                self.manager_port,
                "/api/settings",
                {"notify_enabled": False},
                timeout=8,
            )

        worker = threading.Thread(target=_post, daemon=True)
        worker.start()
        self.assertTrue(_wait_file(self.tmp / "write.started", timeout=4), "settings write did not start")
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        saved = json.loads((self.tmp / "settings.json").read_text(encoding="utf-8"))
        self.assertFalse(saved["notify_enabled"])
        self.assertEqual(saved["v1_api_key"], "gm_fake_exit_key")
        self.assertTrue((self.tmp / "write.done").exists())
        self._assert_gateway_alive()

    def test_hung_readonly_request_still_exits(self) -> None:
        self._spawn_child("hung_readonly")
        self.assertTrue(_wait_file(self.child_ready))
        hung: dict[str, object] = {}

        def _hang() -> None:
            hung["resp"] = _http_json(self.manager_port, timeout=8)

        worker = threading.Thread(target=_hang, daemon=True)
        worker.start()
        self.assertTrue(_wait_file(self.tmp / "hung.started", timeout=4), "hung readonly did not start")
        started = time.time()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=4.5)
        self.assertLess(time.time() - started, 4.5)
        worker.join(1)
        self._assert_gateway_alive()

    def test_hung_readonly_does_not_truncate_tracked_write(self) -> None:
        self._spawn_child("hung_readonly_with_write")
        self.assertTrue(_wait_file(self.child_ready))
        hung = threading.Thread(
            target=lambda: _http_json(self.manager_port, timeout=8),
            daemon=True,
        )
        hung.start()
        self.assertTrue(_wait_file(self.tmp / "hung.started", timeout=4), "hung readonly did not start")
        worker = self._start_slow_write()
        self._signal_exit()
        self._assert_child_exited_and_port_released(timeout=6.0)
        worker.join(2)
        hung.join(1)
        saved = json.loads((self.tmp / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["n"], 2)
        self.assertTrue((self.tmp / "write.done").exists())
        self._assert_gateway_alive()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--child":
        _child_main()
    elif len(sys.argv) > 1 and sys.argv[1] == "--gateway":
        _gateway_main()
    else:
        unittest.main()
