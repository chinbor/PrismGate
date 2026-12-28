"""PrismGate 插件驱动协议 v1 公共基类与上下文定义。"""
from __future__ import annotations

import os
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from core import model_catalog, model_tester
from core.product_credentials import POWERSHELL_EXE, service_key


def summarize_accounts(items: list[dict[str, Any]]) -> dict[str, Any]:
    total = len(items)
    if total == 0:
        return dict(total=0, ready=0, warn=0, disabled=0, state="missing", summary="未登录")
    ready = 0
    warn = 0
    disabled = 0
    for x in items:
        if x.get("enabled") is False:
            disabled += 1
            continue
        st = str(x.get("status") or "").lower()
        if st in ("ok", "active", "ready", "valid", "healthy", "success", ""):
            ready += 1
        else:
            warn += 1
    if warn > 0:
        state = "warn"
        summary = f"{ready}/{total} 可用 · {warn} 需处理"
    elif ready > 0:
        state = "ok"
        summary = f"{ready}/{total} 可用"
    else:
        state = "warn"
        summary = f"0/{total} 可用"
    return dict(total=total, ready=ready, warn=warn, disabled=disabled, state=state, summary=summary)


def is_port_open(port: int, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def power_gateway_service(app_dir: str, svc: dict[str, Any], op: str) -> bool:
    verb = {"start": "start_target", "stop": "stop_target"}.get(op)
    if not verb:
        raise ValueError("不支持的启停操作")
    cmd = [
        POWERSHELL_EXE,
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        os.path.join(app_dir, svc[verb]),
    ]
    proc = subprocess.Popen(
        cmd,
        cwd=os.path.join(app_dir, svc["folder"]),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if verb == "stop_target" and proc.wait(timeout=20):
        raise ValueError("停止插件失败")
    return True


@dataclass
class PluginContext:
    """宿主注入给每个插件驱动的最小运行上下文。"""

    app_dir: str
    proxy_url: str
    manifest: dict[str, Any]
    service: dict[str, Any] | None
    catalog: list[dict[str, Any]]
    all_manifests: dict[str, dict[str, Any]]
    load_settings: Callable[[], dict[str, Any]]
    get_lock: Callable[[str], threading.Lock]
    shared_state: dict[str, Any] = field(default_factory=dict)

    @property
    def service_id(self) -> str:
        return self.manifest.get("service") or (self.manifest["id"] + "2api")


class BasePluginDriver:
    """标准插件驱动基类：提供网关型插件的默认状态、模型目录、试运行与启停实现。"""

    SUMMARY_TTL_SEC = 15.0
    requires_running_for_accounts = True

    def __init__(self, ctx: PluginContext):
        self.ctx = ctx
        self.service_id = ctx.service_id
        self.lock_key = str(ctx.manifest.get("accountDriver") or self.service_id)
        self._cache_lock = threading.Lock()
        self._summary_cache: tuple[float, dict[str, Any]] | None = None

    def invalidate_account_summary(self) -> None:
        with self._cache_lock:
            self._summary_cache = None

    def is_running(self) -> bool:
        if not self.ctx.service:
            return False
        return is_port_open(int(self.ctx.service["port"]))

    def account_summary(self, is_running: bool) -> dict[str, Any]:
        now = time.monotonic()
        with self._cache_lock:
            if self._summary_cache and now - self._summary_cache[0] < self.SUMMARY_TTL_SEC:
                return self._summary_cache[1]
        if self.requires_running_for_accounts and not is_running:
            return dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="服务未运行")
        try:
            with self.ctx.get_lock(self.lock_key):
                items = self.accounts("accounts", {})
            result = summarize_accounts(items)
        except Exception:
            result = dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="待检测")
        with self._cache_lock:
            self._summary_cache = (now, result)
        return result

    def guides(self) -> list[dict[str, Any]]:
        """返回插件自带的运维/接入指引卡片（宿主 UI 通用渲染，零产品硬编码）。"""
        return []

    def status(self) -> dict[str, Any]:
        running = self.is_running()
        out = dict(id=self.service_id, running=running, account=self.account_summary(running))
        items = self.guides()
        if items:
            out["guides"] = items
        return out

    def models(self) -> list[dict[str, Any]]:
        return [
            dict(id=m["id"], category=m.get("category"))
            for m in model_catalog.list_service_models(self.service_id, self.ctx.catalog, service_key)["models"]
            if not m["id"].lower().startswith("console/")
        ]

    def test_model(self, model: str, prompt: str) -> dict[str, Any]:
        t0 = time.monotonic()
        res = model_tester.run_model_test(
            {"service_id": self.service_id, "model": model, "prompt": prompt},
            self.ctx.catalog,
            service_key,
        )
        res["elapsed_ms"] = int((time.monotonic() - t0) * 1000)
        return res

    def power(self, op: str) -> bool:
        if not self.ctx.service:
            raise ValueError("该插件不支持本地服务启停")
        ok = power_gateway_service(self.ctx.app_dir, self.ctx.service, op)
        self.invalidate_account_summary()
        return ok

    def prepare_execute(self) -> None:
        return None

    def accounts(self, op: str, args: dict[str, Any]) -> Any:
        raise ValueError("该插件未实现账号管理协议")
