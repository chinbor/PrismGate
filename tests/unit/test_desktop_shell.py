# -*- coding: utf-8 -*-
"""桌面窗口与托盘封装（core.desktop_shell）隔离回归测试。

仅使用模拟窗口、模拟托盘、模拟可选依赖与临时端口，不启动或中断真实服务、
不触碰真实配置目录与真实 18999 端口。
"""
from __future__ import annotations

import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from core import desktop_shell
from core.manager_exit import ManagerExitController
from core.service_lifecycle import SHUTDOWN_EXIT, SHUTDOWN_HIDE

FORBIDDEN_PORT = 18999


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = int(sock.getsockname()[1])
    return _free_port() if port == FORBIDDEN_PORT else port


class _FakeImageObj:
    def __init__(self, tag: str) -> None:
        self.tag = tag
        self.converted = None

    def convert(self, mode: str) -> "_FakeImageObj":
        self.converted = mode
        return self


class _FakeImageModule:
    def __init__(self) -> None:
        self.opened: list[str] = []
        self.created: list[tuple] = []

    def open(self, path: str) -> _FakeImageObj:
        self.opened.append(path)
        return _FakeImageObj(f"open:{path}")

    def new(self, mode: str, size: tuple[int, int], color: tuple[int, int, int, int]) -> _FakeImageObj:
        self.created.append((mode, size, color))
        return _FakeImageObj(f"new:{mode}:{size}")


class _FakeEventSlot:
    def __init__(self) -> None:
        self.handlers: list = []

    def __iadd__(self, fn):
        self.handlers.append(fn)
        return self


class _FakeWindow:
    def __init__(self, *, fail_show: bool = False) -> None:
        self.fail_show = fail_show
        self.calls: list[str] = []
        self.events = type("Events", (), {"closing": _FakeEventSlot()})()

    def show(self) -> None:
        if self.fail_show:
            raise RuntimeError("window unavailable")
        self.calls.append("show")

    def restore(self) -> None:
        self.calls.append("restore")

    def hide(self) -> None:
        self.calls.append("hide")

    def destroy(self) -> None:
        self.calls.append("destroy")


class _FakeTrayIcon:
    def __init__(self, name: str, image, title: str, menu) -> None:
        self.name = name
        self.image = image
        self.title = title
        self.menu = menu
        self.notifications: list[tuple[str, str]] = []
        self.run_thread_name = ""
        self.run_thread_daemon = False
        self.ran = threading.Event()
        self.stopped = False

    def notify(self, message: str, title: str) -> None:
        self.notifications.append((message, title))

    def run(self) -> None:
        cur = threading.current_thread()
        self.run_thread_name = cur.name
        self.run_thread_daemon = cur.daemon
        self.ran.set()

    def stop(self) -> None:
        self.stopped = True


class _FakePystray:
    class Menu:
        SEPARATOR = object()

        def __init__(self, *items) -> None:
            self.items = list(items)

    class MenuItem:
        def __init__(self, text: str, action, default: bool = False) -> None:
            self.text = text
            self.action = action
            self.default = default

    Icon = _FakeTrayIcon


class _FakeWebview:
    def __init__(self, window: _FakeWindow) -> None:
        self.window = window
        self.create_args: list[tuple] = []
        self.create_kwargs: list[dict] = []
        self.start_kwargs: list[dict] = []
        self.start_thread_ident: int | None = None

    def create_window(self, *args, **kwargs):
        self.create_args.append(args)
        self.create_kwargs.append(kwargs)
        return self.window

    def start(self, **kwargs):
        self.start_thread_ident = threading.get_ident()
        self.start_kwargs.append(kwargs)


class _FakeLifecycle:
    def __init__(self) -> None:
        self.plans: list[str] = []

    def plan_shutdown(self, kind: str) -> None:
        self.plans.append(kind)


class DesktopShellUnitTests(unittest.TestCase):
    def test_optional_gui_dependencies_are_lazily_imported(self) -> None:
        code = (
            "import sys; import core.desktop_shell; "
            "bad = [m for m in ('PIL', 'pystray', 'webview') if m in sys.modules]; "
            "assert not bad, f'unexpected eager imports: {bad}'"
        )
        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=str(Path(__file__).resolve().parents[2]),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)

    def test_load_tray_image_file_and_fallback(self) -> None:
        fake_img = _FakeImageModule()
        with tempfile.TemporaryDirectory(prefix="pg_desk_ico_") as tmp:
            png = Path(tmp) / "logo.png"
            png.write_bytes(b"png")
            loaded = desktop_shell.load_tray_image(str(png), image_module=fake_img)
            self.assertEqual(loaded.converted, "RGBA")
            self.assertEqual(fake_img.opened, [str(png)])

            fallback = desktop_shell.load_tray_image(str(Path(tmp) / "missing.png"), image_module=fake_img)
            self.assertEqual(fallback.tag, "new:RGBA:(64, 64)")
            self.assertEqual(fake_img.created, [("RGBA", (64, 64), (37, 99, 235, 255))])

    def test_send_tray_notification_respects_enabled_and_truncates(self) -> None:
        tray = _FakeTrayIcon("n", None, "t", None)
        self.assertFalse(desktop_shell.send_tray_notification(tray, "标题", "内容", enabled=False))
        self.assertFalse(desktop_shell.send_tray_notification(None, "标题", "内容", enabled=True))
        self.assertEqual(tray.notifications, [])

        long_title = "T" * 90
        long_msg = "M" * 260
        self.assertTrue(desktop_shell.send_tray_notification(tray, long_title, long_msg, enabled=True))
        self.assertEqual(len(tray.notifications), 1)
        msg, title = tray.notifications[0]
        self.assertEqual(len(msg), 200)
        self.assertEqual(len(title), 60)

    def test_show_or_open_window_prefers_window_and_falls_back_to_browser(self) -> None:
        opened_urls: list[str] = []
        win = _FakeWindow()
        self.assertEqual(
            desktop_shell.show_or_open_window(win, "http://127.0.0.1:28999/", browser_open=opened_urls.append),
            "window",
        )
        self.assertEqual(win.calls, ["show", "restore"])
        self.assertEqual(opened_urls, [])

        broken = _FakeWindow(fail_show=True)
        self.assertEqual(
            desktop_shell.show_or_open_window(broken, "http://127.0.0.1:28999/", browser_open=opened_urls.append),
            "browser",
        )
        self.assertEqual(opened_urls, ["http://127.0.0.1:28999/"])

        self.assertEqual(
            desktop_shell.show_or_open_window(None, "http://127.0.0.1:28999/", browser_open=lambda _u: (_ for _ in ()).throw(RuntimeError("no browser"))),
            "none",
        )

    def test_activate_existing_instance_probes_and_posts_show(self) -> None:
        unused_port = _free_port()
        self.assertFalse(desktop_shell.activate_existing_instance(unused_port, connect_timeout=0.2))

        hits: list[tuple[str, str]] = []

        class _ShowHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args) -> None:
                return

            def do_POST(self) -> None:
                hits.append(("POST", self.path))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _ShowHandler)
        t = threading.Thread(target=srv.serve_forever, args=(0.05,), daemon=True)
        t.start()
        try:
            self.assertTrue(desktop_shell.activate_existing_instance(srv.server_port))
            self.assertEqual(hits, [("POST", "/api/window/show")])
        finally:
            srv.shutdown()
            srv.server_close()
            t.join(2)

    def test_start_system_tray_builds_menu_binds_exit_and_runs_in_daemon_thread(self) -> None:
        events: list[str] = []
        controller = ManagerExitController(exit_fn=lambda _c: None)
        fake_img = _FakeImageModule()

        tray, thread = desktop_shell.start_system_tray(
            app_title="PrismGate Test",
            logo_png_path="",
            on_show=lambda *_a: events.append("show"),
            on_start_all=lambda: events.append("start_all"),
            on_stop_all=lambda: events.append("stop_all"),
            on_quit=lambda *_a: events.append("quit"),
            exit_controller=controller,
            pystray_module=_FakePystray,
            image_module=fake_img,
        )
        self.assertIsNotNone(thread)
        self.assertTrue(tray.ran.wait(2.0))
        self.assertTrue(tray.run_thread_daemon)
        self.assertEqual(controller._tray, tray)

        items = [it for it in tray.menu.items if isinstance(it, _FakePystray.MenuItem)]
        self.assertEqual(
            [(it.text, it.default) for it in items],
            [
                ("打开主界面", True),
                ("一键启动全部网关", False),
                ("一键停止全部网关", False),
                ("彻底退出管家", False),
            ],
        )
        items[0].action(tray, items[0])
        items[1].action(tray, items[1])
        items[2].action(tray, items[2])
        items[3].action(tray, items[3])
        self.assertEqual(events, ["show", "start_all", "stop_all", "quit"])

    def test_window_closing_hide_vs_exit_and_prepare_quit(self) -> None:
        win = _FakeWindow()
        tray = _FakeTrayIcon("n", None, "t", None)
        lifecycle = _FakeLifecycle()
        controller = ManagerExitController(exit_fn=lambda _c: None)

        # 普通关窗：记录 SHUTDOWN_HIDE、隐藏窗口、返回 False，不进入退出
        allow_close = desktop_shell.handle_window_closing(
            window=win,
            force_exit=False,
            exit_controller=controller,
            lifecycle=lifecycle,
        )
        self.assertFalse(allow_close)
        self.assertEqual(win.calls, ["hide"])
        self.assertEqual(lifecycle.plans, [SHUTDOWN_HIDE])
        self.assertFalse(controller.is_exiting())

        # 强制退出标记：允许关窗
        self.assertTrue(
            desktop_shell.handle_window_closing(
                window=win,
                force_exit=True,
                exit_controller=controller,
                lifecycle=lifecycle,
            )
        )

        # 彻底退出准备：记录 SHUTDOWN_EXIT 并绑定句柄，不直接 destroy/stop
        desktop_shell.prepare_desktop_quit(
            exit_controller=controller,
            lifecycle=lifecycle,
            tray_icon=tray,
            window=win,
        )
        self.assertEqual(lifecycle.plans, [SHUTDOWN_HIDE, SHUTDOWN_EXIT])
        self.assertIs(controller._tray, tray)
        self.assertIs(controller._window, win)
        self.assertNotIn("destroy", win.calls)
        self.assertFalse(tray.stopped)

    def test_run_desktop_window_creates_binds_and_starts_on_caller_thread(self) -> None:
        win = _FakeWindow()
        fake_webview = _FakeWebview(win)
        controller = ManagerExitController(exit_fn=lambda _c: None)
        created: list[_FakeWindow] = []
        on_closing = lambda: False

        with tempfile.TemporaryDirectory(prefix="pg_desk_win_") as tmp:
            ico = Path(tmp) / "logo.ico"
            ico.write_bytes(b"ico")
            returned = desktop_shell.run_desktop_window(
                app_title="PrismGate Test",
                url="http://127.0.0.1:28999/",
                js_api={"bridge": True},
                logo_ico_path=str(ico),
                start_hidden=True,
                on_closing=on_closing,
                exit_controller=controller,
                on_window_created=created.append,
                webview_module=fake_webview,
            )
            self.assertIs(returned, win)
            self.assertEqual(created, [win])
            self.assertIs(controller._window, win)
            self.assertEqual(win.events.closing.handlers, [on_closing])
            self.assertEqual(fake_webview.create_kwargs[0]["hidden"], True)
            self.assertEqual(fake_webview.create_kwargs[0]["width"], 1360)
            self.assertEqual(fake_webview.create_kwargs[0]["height"], 820)
            self.assertEqual(fake_webview.create_kwargs[0]["min_size"], (1100, 660))
            self.assertEqual(fake_webview.start_kwargs[0]["icon"], str(ico))
            self.assertEqual(fake_webview.start_thread_ident, threading.get_ident())

            # 图标缺失时传 None
            win2 = _FakeWindow()
            fake_webview2 = _FakeWebview(win2)
            desktop_shell.run_desktop_window(
                app_title="PrismGate Test",
                url="http://127.0.0.1:28999/",
                js_api=None,
                logo_ico_path=str(Path(tmp) / "missing.ico"),
                start_hidden=False,
                on_closing=on_closing,
                webview_module=fake_webview2,
            )
            self.assertIsNone(fake_webview2.start_kwargs[0]["icon"])

    def test_app_thin_wrappers_preserve_entry_points_and_patch_hooks(self) -> None:
        import app

        win = _FakeWindow()
        tray = _FakeTrayIcon("n", None, "t", None)
        lifecycle = _FakeLifecycle()
        fake_exit = type(
            "FakeExit",
            (),
            {
                "tray": None,
                "window": None,
                "requests": [],
                "bind_tray": lambda self, t: setattr(self, "tray", t),
                "bind_window": lambda self, w: setattr(self, "window", w),
                "request_exit": lambda self, wait=True: self.requests.append(wait),
            },
        )()

        with (
            patch.object(app, "_WEBVIEW_WINDOW", win),
            patch.object(app, "_TRAY_ICON", tray),
            patch.object(app, "_FORCE_EXIT", False),
            patch.object(app, "_MANAGER_EXIT", fake_exit),
            patch.object(app, "_lifecycle", return_value=lifecycle),
        ):
            app.show_main_window()
            self.assertEqual(win.calls, ["show", "restore"])

            app.quit_application()
            self.assertTrue(app._FORCE_EXIT)
            self.assertEqual(lifecycle.plans, [SHUTDOWN_EXIT])
            self.assertIs(fake_exit.tray, tray)
            self.assertIs(fake_exit.window, win)
            self.assertEqual(fake_exit.requests, [False])


if __name__ == "__main__":
    unittest.main()
