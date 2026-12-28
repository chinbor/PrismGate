# -*- coding: utf-8 -*-
"""管家进程的幂等有界退出与 HTTP 收口。

只结束当前管家进程：停止接受新请求，从非 serve_forever 线程
shutdown / server_close，GUI 与托盘清理限时等待。已开始的落盘
写入会等到结束，不被当成 GUI 卡死；只读阻塞请求限时等待后可
中止，不得无限等所有 HTTP。封印后拒绝新写入，避免与最后退出
检查竞态。超时兜底只 os._exit 自身，不结束网关或其他进程。
普通关窗隐藏不得走本模块。
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

ExitFn = Callable[[int], Any]
CleanupFn = Callable[[], Any]

DEFAULT_INFLIGHT_WAIT_SEC = 1.5
DEFAULT_COMPONENT_WAIT_SEC = 0.5
DEFAULT_HTTP_JOIN_SEC = 0.8
DEFAULT_WATCHDOG_SEC = 4.0
DEFAULT_SERVE_POLL_SEC = 0.1
_IO_POLL_SEC = 0.05


def gate_begin_request(controller: "ManagerExitController | None") -> bool:
    """请求开始时登记在途写入。退出中返回 False，调用方应拒绝处理。"""
    if controller is None:
        return True
    return controller.begin_request()


def gate_end_request(controller: "ManagerExitController | None") -> None:
    if controller is not None:
        controller.end_request()


def gate_begin_write(controller: "ManagerExitController | None") -> bool:
    if controller is None:
        return True
    return bool(controller.begin_write())


def gate_end_write(controller: "ManagerExitController | None") -> None:
    if controller is not None:
        controller.end_write()


class ManagerExitController:
    """线程安全的管家退出控制器。可在启动未完成时调用。"""

    def __init__(
        self,
        *,
        inflight_wait_sec: float = DEFAULT_INFLIGHT_WAIT_SEC,
        component_wait_sec: float = DEFAULT_COMPONENT_WAIT_SEC,
        http_join_sec: float = DEFAULT_HTTP_JOIN_SEC,
        watchdog_sec: float = DEFAULT_WATCHDOG_SEC,
        exit_fn: ExitFn | None = None,
    ) -> None:
        self.inflight_wait_sec = max(0.0, float(inflight_wait_sec))
        self.component_wait_sec = max(0.0, float(component_wait_sec))
        self.http_join_sec = max(0.0, float(http_join_sec))
        self.watchdog_sec = max(0.05, float(watchdog_sec))
        self._exit_fn: ExitFn = exit_fn or os._exit
        self._lock = threading.Lock()
        self._inflight_cv = threading.Condition(self._lock)
        self._accepting = True
        self._exiting = False
        self._finished = False
        self._inflight = 0
        self._writes = 0
        self._writes_sealed = False
        self._server: Any = None
        self._serve_thread: threading.Thread | None = None
        self._window: Any = None
        self._tray: Any = None
        self._cleanup_hooks: list[CleanupFn] = []
        self._worker: threading.Thread | None = None
        self._watchdog: threading.Thread | None = None
        self._done = threading.Event()
        self._http_closed = threading.Event()
        self.shutdown_thread_name = ""
        self.shutdown_from_serve_thread = False

    def bind_http(self, server: Any, serve_thread: threading.Thread | None) -> None:
        with self._lock:
            self._server = server
            self._serve_thread = serve_thread
            if server is not None:
                setattr(server, "exit_controller", self)

    def bind_window(self, window: Any) -> None:
        with self._lock:
            self._window = window

    def bind_tray(self, tray: Any) -> None:
        with self._lock:
            self._tray = tray

    def add_cleanup(self, hook: CleanupFn) -> None:
        if hook is None:
            return
        with self._lock:
            if hook not in self._cleanup_hooks:
                self._cleanup_hooks.append(hook)

    def is_exiting(self) -> bool:
        with self._lock:
            return self._exiting

    def accepting_requests(self) -> bool:
        with self._lock:
            return self._accepting and not self._exiting

    def http_closed(self) -> bool:
        return self._http_closed.is_set()

    def begin_request(self) -> bool:
        with self._lock:
            if (not self._accepting) or self._exiting:
                return False
            self._inflight += 1
            return True

    def end_request(self) -> None:
        with self._inflight_cv:
            if self._inflight > 0:
                self._inflight -= 1
            if self._inflight == 0 and self._writes == 0:
                self._inflight_cv.notify_all()

    def begin_write(self) -> bool:
        """登记一次落盘。退出开始后仍允许尚未封印的写入完成登记。"""
        with self._lock:
            if self._writes_sealed:
                return False
            self._writes += 1
            return True

    def end_write(self) -> None:
        with self._inflight_cv:
            if self._writes > 0:
                self._writes -= 1
            if self._inflight == 0 and self._writes == 0:
                self._inflight_cv.notify_all()

    def io_active(self) -> bool:
        with self._lock:
            return self._inflight > 0 or self._writes > 0

    def writes_active(self) -> bool:
        with self._lock:
            return self._writes > 0

    def writes_sealed(self) -> bool:
        with self._lock:
            return self._writes_sealed

    def request_hide(self) -> bool:
        """普通关窗只隐藏。返回 False 表示不得退出进程。"""
        return False

    def request_exit(self, *, wait: bool = False, timeout: float | None = None) -> None:
        """明确彻底退出管家。重复调用保持幂等。默认不阻塞调用线程。"""
        start_worker = False
        with self._lock:
            if not self._exiting:
                self._exiting = True
                self._accepting = False
                start_worker = True
        if start_worker:
            self._arm_watchdog()
            worker = threading.Thread(
                target=self._run_exit,
                name="prismgate-manager-exit",
                daemon=True,
            )
            self._worker = worker
            worker.start()
        if wait:
            if timeout is None:
                self._done.wait()
            else:
                self._done.wait(max(0.0, float(timeout)))

    def _arm_watchdog(self) -> None:
        def _watch() -> None:
            deadline = time.monotonic() + self.watchdog_sec
            while not self._done.is_set():
                if self.writes_active():
                    # 已开始的落盘不是 GUI 卡死，推迟兜底截止时间。
                    # 只读阻塞请求不得无限推迟退出。
                    deadline = time.monotonic() + self.watchdog_sec
                    time.sleep(_IO_POLL_SEC)
                    continue
                if time.monotonic() >= deadline:
                    if self._finish(0):
                        return
                    deadline = time.monotonic() + self.watchdog_sec
                time.sleep(_IO_POLL_SEC)

        thread = threading.Thread(target=_watch, name="prismgate-manager-exit-watchdog", daemon=True)
        self._watchdog = thread
        thread.start()

    def _run_exit(self) -> None:
        self.shutdown_thread_name = threading.current_thread().name
        try:
            self._wait_inflight()
            self._close_http()
            self._run_cleanup_hooks()
            self._stop_tray_bounded()
            self._destroy_window_bounded()
        finally:
            self._finish(0)

    def _close_http(self) -> None:
        with self._lock:
            server = self._server
            serve_thread = self._serve_thread
        if server is None:
            self._http_closed.set()
            return

        current = threading.current_thread()
        serve_alive = serve_thread is not None and serve_thread.is_alive()
        if serve_alive and current is serve_thread:
            # shutdown() 不能在 serve_forever 线程调用，否则会死锁。
            self.shutdown_from_serve_thread = True
            helper = threading.Thread(
                target=self._shutdown_server,
                args=(server, serve_thread),
                name="prismgate-http-shutdown",
                daemon=True,
            )
            helper.start()
            helper.join(self.http_join_sec + 0.4)
        else:
            self._shutdown_server(server, serve_thread if serve_alive else None)
        self._http_closed.set()

    def _shutdown_server(self, server: Any, serve_thread: threading.Thread | None) -> None:
        if serve_thread is not None and serve_thread.is_alive():
            try:
                server.shutdown()
            except Exception:
                pass
            serve_thread.join(self.http_join_sec)
        closed = threading.Event()

        def _close() -> None:
            try:
                server.server_close()
            except Exception:
                pass
            finally:
                closed.set()

        closer = threading.Thread(target=_close, name="prismgate-http-close", daemon=True)
        closer.start()
        closed.wait(max(0.0, float(self.http_join_sec)))

    def _wait_inflight(self) -> None:
        """只读在途请求限时等待；已开始的落盘等到结束，然后封印新写入。"""
        deadline = time.monotonic() + self.inflight_wait_sec
        with self._inflight_cv:
            while self._inflight > 0 and time.monotonic() < deadline:
                remaining = deadline - time.monotonic()
                self._inflight_cv.wait(min(_IO_POLL_SEC, max(remaining, 0.0)))
            while True:
                while self._writes > 0:
                    self._inflight_cv.wait(_IO_POLL_SEC)
                self._writes_sealed = True
                if self._writes == 0:
                    return

    def _run_cleanup_hooks(self) -> None:
        with self._lock:
            hooks = list(self._cleanup_hooks)
        for hook in hooks:
            self._call_bounded(hook, self.component_wait_sec)

    def _stop_tray_bounded(self) -> None:
        with self._lock:
            tray = self._tray
        if tray is None:
            return
        stop = getattr(tray, "stop", None)
        if callable(stop):
            self._call_bounded(stop, self.component_wait_sec)

    def _destroy_window_bounded(self) -> None:
        with self._lock:
            window = self._window
        if window is None:
            return
        destroy = getattr(window, "destroy", None)
        if callable(destroy):
            # 不在托盘线程同步等待 GUI 销毁；此处已在退出工作线程，仍限时。
            self._call_bounded(destroy, self.component_wait_sec)

    def _call_bounded(self, fn: Callable[[], Any], timeout: float) -> None:
        done = threading.Event()

        def _runner() -> None:
            try:
                fn()
            except Exception:
                pass
            finally:
                done.set()

        thread = threading.Thread(target=_runner, name="prismgate-exit-cleanup", daemon=True)
        thread.start()
        done.wait(max(0.0, float(timeout)))

    def _finish(self, code: int) -> bool:
        with self._lock:
            if self._finished:
                return True
            if self._writes > 0:
                return False
            self._writes_sealed = True
            self._finished = True
        try:
            self._exit_fn(int(code))
        finally:
            self._done.set()
        return True
