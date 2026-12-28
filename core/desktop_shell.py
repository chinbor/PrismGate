# -*- coding: utf-8 -*-
"""桌面窗口、系统托盘与单实例唤醒封装。

仅负责 GUI 壳层与系统托盘交互：
- 可选依赖（PIL、pystray、webview）全部按需懒加载，导入本模块不触发 GUI 依赖。
- 复用 core.manager_exit 与 core.service_lifecycle，普通关窗隐藏与彻底退出语义分离。
- 托盘运行在守护线程；窗口主循环在调用方主线程运行；退出回调仅投递退出不阻塞。
"""
from __future__ import annotations

import ctypes
import os
import socket
import threading
import urllib.request
import webbrowser
from typing import Any, Callable

from core.service_lifecycle import SHUTDOWN_EXIT, SHUTDOWN_HIDE


def set_windows_app_user_model_id(app_id: str) -> bool:
    """在 Windows 上设置任务栏 AppUserModelID，失败或非 Windows 时静默返回 False。"""
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(app_id)
        return True
    except Exception:
        return False


def activate_existing_instance(
    port: int,
    *,
    host: str = "127.0.0.1",
    connect_timeout: float = 1.0,
    request_timeout: float = 2.0,
    opener: Callable[..., Any] | None = None,
) -> bool:
    """检测本机端口是否已有管家运行；若已运行则直连唤醒窗口并返回 True。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(connect_timeout)
        if sock.connect_ex((host, int(port))) != 0:
            return False
    try:
        req = urllib.request.Request(
            f"http://{host}:{int(port)}/api/window/show",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        if opener is not None:
            opener(req, timeout=request_timeout)
        else:
            direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with direct.open(req, timeout=request_timeout):
                pass
    except Exception:
        pass
    return True


def load_tray_image(logo_png_path: str, *, image_module: Any = None) -> Any:
    """懒加载 PIL.Image，读取托盘 PNG 图标，缺失时返回 64x64 蓝色回退图。"""
    if image_module is None:
        from PIL import Image as image_module
    if logo_png_path and os.path.isfile(logo_png_path):
        return image_module.open(logo_png_path).convert("RGBA")
    return image_module.new("RGBA", (64, 64), (37, 99, 235, 255))


def send_tray_notification(
    tray_icon: Any,
    title: str,
    message: str,
    *,
    enabled: bool = True,
) -> bool:
    """在启用通知且托盘就绪时发送系统气泡通知（截断过长标题与正文）。"""
    if not enabled or tray_icon is None:
        return False
    try:
        tray_icon.notify(str(message)[:200], str(title)[:60])
        return True
    except Exception:
        return False


def show_or_open_window(
    window: Any,
    url: str,
    *,
    browser_open: Callable[[str], Any] | None = None,
) -> str:
    """优先拉起桌面窗口，窗口不存在或失败时回退系统浏览器打开控制台。"""
    if window is not None:
        try:
            window.show()
            window.restore()
            return "window"
        except Exception:
            pass
    opener = browser_open or webbrowser.open
    try:
        opener(url)
        return "browser"
    except Exception:
        return "none"


def prepare_desktop_quit(
    *,
    exit_controller: Any,
    lifecycle: Any = None,
    tray_icon: Any = None,
    window: Any = None,
) -> None:
    """记录彻底退出意图并绑定托盘/窗口句柄，供调用方投递非阻塞退出。"""
    if lifecycle is not None:
        lifecycle.plan_shutdown(SHUTDOWN_EXIT)
    if exit_controller is not None:
        exit_controller.bind_tray(tray_icon)
        exit_controller.bind_window(window)


def handle_window_closing(
    *,
    window: Any,
    force_exit: bool,
    exit_controller: Any,
    lifecycle: Any = None,
    hide_kind: str = SHUTDOWN_HIDE,
) -> bool:
    """窗口关闭事件决策：普通关窗隐藏到托盘返回 False，退出中返回 True。"""
    exiting = bool(exit_controller is not None and exit_controller.is_exiting())
    if not force_exit and not exiting:
        if lifecycle is not None:
            lifecycle.plan_shutdown(hide_kind)
        if window is not None:
            window.hide()
        return False
    return True


def start_system_tray(
    *,
    app_title: str,
    logo_png_path: str,
    on_show: Callable[..., Any],
    on_start_all: Callable[..., Any],
    on_stop_all: Callable[..., Any],
    on_quit: Callable[..., Any],
    exit_controller: Any = None,
    pystray_module: Any = None,
    image_module: Any = None,
    icon_loader: Callable[[], Any] | None = None,
    start_thread: bool = True,
) -> tuple[Any, threading.Thread | None]:
    """懒加载 pystray，创建系统托盘并注册到退出控制器，在守护线程启动事件循环。"""
    if pystray_module is None:
        import pystray as pystray_module

    def _on_start_all(_icon: Any, _item: Any) -> None:
        on_start_all()

    def _on_stop_all(_icon: Any, _item: Any) -> None:
        on_stop_all()

    menu = pystray_module.Menu(
        pystray_module.MenuItem("打开主界面", on_show, default=True),
        pystray_module.Menu.SEPARATOR,
        pystray_module.MenuItem("一键启动全部网关", _on_start_all),
        pystray_module.MenuItem("一键停止全部网关", _on_stop_all),
        pystray_module.Menu.SEPARATOR,
        pystray_module.MenuItem("彻底退出管家", on_quit),
    )
    image = icon_loader() if icon_loader is not None else load_tray_image(logo_png_path, image_module=image_module)
    tray_icon = pystray_module.Icon("gateway_manager", image, app_title, menu)
    if exit_controller is not None:
        exit_controller.bind_tray(tray_icon)
    thread: threading.Thread | None = None
    if start_thread:
        thread = threading.Thread(target=tray_icon.run, daemon=True, name="prismgate-tray")
        thread.start()
    return tray_icon, thread


def run_desktop_window(
    *,
    app_title: str,
    url: str,
    js_api: Any,
    logo_ico_path: str,
    start_hidden: bool,
    on_closing: Callable[[], bool],
    exit_controller: Any = None,
    on_window_created: Callable[[Any], None] | None = None,
    webview_module: Any = None,
    width: int = 1360,
    height: int = 820,
    min_size: tuple[int, int] = (1100, 660),
) -> Any:
    """懒加载 webview，在主线程创建窗口、绑定关窗事件并启动主循环。"""
    if webview_module is None:
        import webview as webview_module

    window = webview_module.create_window(
        app_title,
        url,
        js_api=js_api,
        width=width,
        height=height,
        min_size=min_size,
        hidden=start_hidden,
    )
    if on_window_created is not None:
        on_window_created(window)
    if exit_controller is not None:
        exit_controller.bind_window(window)
    window.events.closing += on_closing
    icon_arg = logo_ico_path if (logo_ico_path and os.path.isfile(logo_ico_path)) else None
    webview_module.start(icon=icon_arg)
    return window
