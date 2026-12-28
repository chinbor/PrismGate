# -*- coding: utf-8 -*-
"""管家退出控制器：临时端口、假窗口、假托盘。不导入 app，不触碰真实配置。"""
from __future__ import annotations

import ast
import json
import socket
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from core.manager_exit import ManagerExitController


FORBIDDEN_PORT = 18999
APP_PY = Path(__file__).resolve().parents[2] / "app.py"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = int(sock.getsockname()[1])
    if port == FORBIDDEN_PORT:
        return _free_port()
    return port


def _port_open(port: int) -> bool:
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


class _StatusHandler(BaseHTTPRequestHandler):
    delay_sec = 0.0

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
        if self.delay_sec:
            time.sleep(self.delay_sec)
        body = b'{"ok":true,"status":"ready"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class FakeWindow:
    def __init__(self, *, block: bool = False) -> None:
        self.hidden = False
        self.destroyed = False
        self.block = block
        self.destroy_entered = threading.Event()
        self.destroy_thread = ""

    def hide(self) -> None:
        self.hidden = True

    def destroy(self) -> None:
        self.destroy_thread = threading.current_thread().name
        self.destroy_entered.set()
        if self.block:
            time.sleep(30)
        self.destroyed = True
        self.hidden = True


class FakeTray:
    def __init__(self, *, block: bool = False) -> None:
        self.stopped = False
        self.block = block
        self.stop_entered = threading.Event()
        self.stop_thread = ""

    def stop(self) -> None:
        self.stop_thread = threading.current_thread().name
        self.stop_entered.set()
        if self.block:
            time.sleep(30)
        self.stopped = True


class ManagerExitUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.exits: list[int] = []
        self.exit_event = threading.Event()

        def _fake_exit(code: int) -> None:
            self.exits.append(int(code))
            self.exit_event.set()

        self.controller = ManagerExitController(
            inflight_wait_sec=0.4,
            component_wait_sec=0.15,
            http_join_sec=0.4,
            watchdog_sec=1.2,
            exit_fn=_fake_exit,
        )
        self.server = None
        self.serve_thread = None

    def tearDown(self) -> None:
        if self.server is not None:
            try:
                if self.serve_thread is not None and self.serve_thread.is_alive():
                    self.server.shutdown()
            except Exception:
                pass
            try:
                self.server.server_close()
            except Exception:
                pass

    def _start_http(self, handler=_StatusHandler) -> int:
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        port = int(self.server.server_port)
        self.assertNotEqual(port, FORBIDDEN_PORT)
        self.serve_thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
            name="test-http-serve",
        )
        self.controller.bind_http(self.server, self.serve_thread)
        self.serve_thread.start()
        deadline = time.time() + 2
        while time.time() < deadline:
            if _port_open(port):
                return port
            time.sleep(0.02)
        self.fail("HTTP server did not start")

    def test_hide_does_not_start_exit(self) -> None:
        window = FakeWindow()
        self.controller.bind_window(window)
        self.assertFalse(self.controller.request_hide())
        window.hide()
        self.assertTrue(window.hidden)
        self.assertFalse(window.destroyed)
        self.assertFalse(self.controller.is_exiting())
        self.assertTrue(self.controller.accepting_requests())
        self.assertEqual(self.exits, [])

    def test_normal_exit_closes_http_and_is_idempotent(self) -> None:
        port = self._start_http()
        window = FakeWindow()
        tray = FakeTray()
        self.controller.bind_window(window)
        self.controller.bind_tray(tray)
        self.controller.request_exit(wait=True, timeout=2)
        self.controller.request_exit(wait=True, timeout=1)
        self.assertTrue(self.exit_event.wait(1))
        self.assertEqual(self.exits, [0])
        self.assertTrue(self.controller.http_closed())
        self.assertFalse(self.controller.accepting_requests())
        self.assertTrue(window.destroyed)
        self.assertTrue(tray.stopped)
        self.assertNotEqual(window.destroy_thread, "test-http-serve")
        deadline = time.time() + 2
        rebound = False
        while time.time() < deadline:
            if (not _port_open(port)) and _can_bind(port):
                rebound = True
                break
            time.sleep(0.05)
        self.assertTrue(rebound)

    def test_shutdown_not_called_from_serve_thread(self) -> None:
        self._start_http()
        self.controller.request_exit(wait=True, timeout=2)
        self.assertEqual(self.controller.shutdown_thread_name, "prismgate-manager-exit")
        self.assertFalse(self.controller.shutdown_from_serve_thread)

    def test_destroy_block_still_finishes_via_watchdog_or_bound(self) -> None:
        port = self._start_http()
        window = FakeWindow(block=True)
        self.controller.bind_window(window)
        started = time.time()
        self.controller.request_exit(wait=False)
        self.assertTrue(window.destroy_entered.wait(1.5))
        self.assertTrue(self.exit_event.wait(2.0))
        self.assertLess(time.time() - started, 2.0)
        self.assertEqual(self.exits[-1], 0)
        deadline = time.time() + 2
        while time.time() < deadline and _port_open(port):
            time.sleep(0.05)
        self.assertFalse(_port_open(port))

    def test_tray_stop_block_does_not_hang_exit(self) -> None:
        self._start_http()
        tray = FakeTray(block=True)
        self.controller.bind_tray(tray)
        self.controller.request_exit(wait=False)
        self.assertTrue(tray.stop_entered.wait(1.5))
        self.assertTrue(self.exit_event.wait(2.0))
        self.assertEqual(self.exits[-1], 0)

    def test_incomplete_startup_without_http_or_window(self) -> None:
        self.controller.request_exit(wait=True, timeout=2)
        self.assertTrue(self.exit_event.wait(1))
        self.assertEqual(self.exits, [0])
        self.assertTrue(self.controller.http_closed())

    def test_new_requests_are_refused_after_exit_starts(self) -> None:
        port = self._start_http()
        self.controller.request_exit(wait=False)
        refused = False
        deadline = time.time() + 1.5
        while time.time() < deadline:
            try:
                conn = HTTPConnection("127.0.0.1", port, timeout=0.3)
                conn.request("GET", "/status")
                resp = conn.getresponse()
                body = resp.read()
                conn.close()
                if resp.status == 503 or b"shutting down" in body:
                    refused = True
                    break
            except Exception:
                refused = True
                break
            time.sleep(0.05)
        self.assertTrue(self.exit_event.wait(2))
        self.assertTrue(refused)

    def test_inflight_write_can_finish_before_close(self) -> None:
        class SlowHandler(_StatusHandler):
            delay_sec = 0.2

        port = self._start_http(SlowHandler)
        result: dict[str, object] = {}

        def _call() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                conn.request("GET", "/status")
                resp = conn.getresponse()
                result["status"] = resp.status
                result["body"] = resp.read()
            except Exception as exc:
                result["error"] = str(exc)
            finally:
                conn.close()

        worker = threading.Thread(target=_call)
        worker.start()
        time.sleep(0.05)
        self.controller.request_exit(wait=True, timeout=2)
        worker.join(2)
        self.assertEqual(result.get("status"), 200)
        self.assertIn(b"ready", result.get("body") or b"")

    def test_app_quit_path_does_not_sync_destroy_on_caller(self) -> None:
        source = APP_PY.read_text(encoding="utf-8")
        tree = ast.parse(source)
        quit_fn = None
        closing_fn = None
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef) and node.name == "quit_application":
                quit_fn = node
            if isinstance(node, ast.FunctionDef) and node.name == "_on_closing":
                closing_fn = node
        self.assertIsNotNone(quit_fn)
        self.assertIsNotNone(closing_fn)
        quit_src = ast.get_source_segment(source, quit_fn) or ""
        close_src = ast.get_source_segment(source, closing_fn) or ""
        self.assertIn("request_exit", quit_src)
        self.assertNotIn(".destroy(", quit_src)
        self.assertNotIn("os._exit", quit_src)
        self.assertNotIn(".stop(", quit_src)
        self.assertIn("SHUTDOWN_HIDE", close_src)
        self.assertNotIn("request_exit", close_src)
        self.assertNotIn("SHUTDOWN_EXIT", close_src)
        self.assertIn("track_settings_writes", source)
        self.assertIn("track_account_sync_writes", source)
        self.assertIn("begin_write", source)

    def test_slow_write_is_not_treated_as_gui_hang(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_exit_unit_")))
        target = tmp / "settings.json"
        target.write_text(json.dumps({"keep": True, "n": 1}), encoding="utf-8")
        finished = threading.Event()

        class SlowWriteHandler(_StatusHandler):
            def do_GET(self) -> None:
                controller = getattr(self.server, "exit_controller", None)
                if controller is not None:
                    controller.begin_write()
                try:
                    time.sleep(0.9)
                    target.write_text(json.dumps({"keep": False, "n": 2}), encoding="utf-8")
                    finished.set()
                    super().do_GET()
                finally:
                    if controller is not None:
                        controller.end_write()

        port = self._start_http(SlowWriteHandler)
        result: dict[str, object] = {}

        def _call() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", "/save")
                resp = conn.getresponse()
                result["status"] = resp.status
                result["body"] = resp.read()
            except Exception as exc:
                result["error"] = str(exc)
            finally:
                conn.close()

        worker = threading.Thread(target=_call)
        worker.start()
        time.sleep(0.05)
        started = time.time()
        self.controller.request_exit(wait=True, timeout=3)
        worker.join(3)
        self.assertTrue(finished.is_set())
        self.assertTrue(self.exit_event.is_set())
        self.assertGreaterEqual(time.time() - started, 0.7)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["n"], 2)
        self.assertEqual(result.get("status"), 200)
        self.assertEqual(self.exits, [0])

    def test_write_exception_still_exits_and_keeps_original(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_exit_unit_")))
        target = tmp / "settings.json"
        original = json.dumps({"keep": True, "n": 1})
        target.write_text(original, encoding="utf-8")

        class BoomHandler(_StatusHandler):
            def do_GET(self) -> None:
                controller = getattr(self.server, "exit_controller", None)
                if controller is not None:
                    controller.begin_write()
                try:
                    time.sleep(0.2)
                    raise RuntimeError("simulated write failure")
                finally:
                    if controller is not None:
                        controller.end_write()

        port = self._start_http(BoomHandler)

        def _call() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                conn.request("GET", "/save")
                conn.getresponse().read()
            except Exception:
                pass
            finally:
                conn.close()

        worker = threading.Thread(target=_call)
        worker.start()
        time.sleep(0.05)
        self.controller.request_exit(wait=True, timeout=3)
        worker.join(2)
        self.assertTrue(self.exit_event.wait(1))
        self.assertEqual(self.exits, [0])
        self.assertEqual(target.read_text(encoding="utf-8"), original)

    def test_tracked_write_without_http_delays_exit_until_done(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_exit_unit_")))
        target = tmp / "settings.json"
        target.write_text(json.dumps({"n": 1}), encoding="utf-8")
        started_write = threading.Event()

        def _slow_write() -> None:
            self.controller.begin_write()
            started_write.set()
            try:
                time.sleep(0.8)
                target.write_text(json.dumps({"n": 2}), encoding="utf-8")
            finally:
                self.controller.end_write()

        worker = threading.Thread(target=_slow_write)
        worker.start()
        self.assertTrue(started_write.wait(1))
        self.controller.request_exit(wait=True, timeout=3)
        worker.join(2)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["n"], 2)
        self.assertEqual(self.exits, [0])

    def test_concurrent_exit_during_write_is_idempotent(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_exit_unit_")))
        target = tmp / "settings.json"
        target.write_text(json.dumps({"n": 1}), encoding="utf-8")

        class SlowWriteHandler(_StatusHandler):
            def do_GET(self) -> None:
                controller = getattr(self.server, "exit_controller", None)
                if controller is not None:
                    controller.begin_write()
                try:
                    time.sleep(0.7)
                    target.write_text(json.dumps({"n": 2}), encoding="utf-8")
                    super().do_GET()
                finally:
                    if controller is not None:
                        controller.end_write()

        port = self._start_http(SlowWriteHandler)
        result: dict[str, object] = {}

        def _call() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", "/save")
                resp = conn.getresponse()
                result["status"] = resp.status
                resp.read()
            except Exception as exc:
                result["error"] = str(exc)
            finally:
                conn.close()

        worker = threading.Thread(target=_call)
        worker.start()
        time.sleep(0.05)
        threads = [
            threading.Thread(target=lambda: self.controller.request_exit(wait=False)),
            threading.Thread(target=lambda: self.controller.request_exit(wait=False)),
            threading.Thread(target=lambda: self.controller.request_exit(wait=True, timeout=3)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(3)
        worker.join(3)
        self.assertTrue(self.exit_event.wait(1))
        self.assertEqual(self.exits, [0])
        self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["n"], 2)
        self.assertEqual(result.get("status"), 200)

    def test_hung_readonly_request_does_not_block_exit_forever(self) -> None:
        started = threading.Event()

        class HungHandler(_StatusHandler):
            def do_GET(self) -> None:
                started.set()
                time.sleep(30)
                super().do_GET()

        port = self._start_http(HungHandler)

        def _call() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=1)
            try:
                conn.request("GET", "/status")
                conn.getresponse().read()
            except Exception:
                pass
            finally:
                conn.close()

        worker = threading.Thread(target=_call, daemon=True)
        worker.start()
        self.assertTrue(started.wait(1))
        begin = time.time()
        self.controller.request_exit(wait=True, timeout=3)
        self.assertTrue(self.exit_event.wait(2.5))
        self.assertLess(time.time() - begin, 2.5)
        self.assertEqual(self.exits, [0])

    def test_hung_readonly_does_not_truncate_active_write(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_exit_unit_")))
        target = tmp / "settings.json"
        target.write_text(json.dumps({"n": 1}), encoding="utf-8")
        hung_started = threading.Event()
        write_started = threading.Event()

        class MixedHandler(_StatusHandler):
            def do_GET(self) -> None:
                if self.path.startswith("/hang"):
                    hung_started.set()
                    time.sleep(30)
                    super().do_GET()
                    return
                controller = getattr(self.server, "exit_controller", None)
                if controller is not None:
                    controller.begin_write()
                write_started.set()
                try:
                    time.sleep(0.8)
                    target.write_text(json.dumps({"n": 2}), encoding="utf-8")
                    super().do_GET()
                finally:
                    if controller is not None:
                        controller.end_write()

        port = self._start_http(MixedHandler)

        def _hang() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=1)
            try:
                conn.request("GET", "/hang")
                conn.getresponse().read()
            except Exception:
                pass
            finally:
                conn.close()

        def _save() -> None:
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", "/save")
                conn.getresponse().read()
            except Exception:
                pass
            finally:
                conn.close()

        hang_thread = threading.Thread(target=_hang, daemon=True)
        save_thread = threading.Thread(target=_save)
        hang_thread.start()
        self.assertTrue(hung_started.wait(1))
        save_thread.start()
        self.assertTrue(write_started.wait(1))
        self.controller.request_exit(wait=True, timeout=3)
        save_thread.join(2)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["n"], 2)
        self.assertEqual(self.exits, [0])

    def test_sealed_exit_refuses_new_write(self) -> None:
        self.controller.request_exit(wait=True, timeout=2)
        self.assertTrue(self.controller.writes_sealed())
        self.assertFalse(self.controller.begin_write())
        self.assertEqual(self.exits, [0])


if __name__ == "__main__":
    unittest.main()
