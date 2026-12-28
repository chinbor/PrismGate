# -*- coding: utf-8 -*-
"""服务启停意图与恢复决策。

复用 settings.json，不另起一套运行态系统。手动停止写入
`user_stopped_services`，跨进程重启仍有效；手动启动可解除。
隐藏窗口、退出管家、停止全部服务三者语义分开。
热路径只读内存意图，不探测进程、不写盘。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping

from core.settings_store import USER_STOPPED_KEY, SettingsCorruptError, SettingsStore

SOURCE_MANUAL = "manual"
SOURCE_WATCHDOG = "watchdog"
SOURCE_LAUNCH = "launch_restore"
SOURCE_AUTOSTART = "autostart_shortcut"

SHUTDOWN_HIDE = "hide_window"
SHUTDOWN_EXIT = "exit"
SHUTDOWN_STOP_ALL = "stop_all"

ProcessInspector = Callable[[str, Mapping[str, Any]], bool]


@dataclass(frozen=True)
class LifecycleDecision:
    allow: bool
    action: str
    service_id: str
    reason: str
    source: str = ""


@dataclass(frozen=True)
class ShutdownPlan:
    kind: str
    hide_window: bool
    exit_manager: bool
    stop_services: bool
    mark_user_stopped: bool
    keep_watchdog: bool
    persist_intent: bool
    reason: str


def normalize_service_ids(values: Iterable[Any] | None) -> list[str]:
    seen: list[str] = []
    for item in values or []:
        sid = str(item or "").strip()
        if sid and sid not in seen:
            seen.append(sid)
    return seen


def managed_ids_from_catalog(services: Iterable[Mapping[str, Any]]) -> tuple[str, ...]:
    return tuple(normalize_service_ids(svc.get("id") for svc in services))


def process_belongs_to_install(cmdline: str, folder: str, workspace_dir: str = "") -> bool:
    """用命令行判断监听进程是否属于本仓网关目录，供后续接入时注入 inspector。"""
    text = str(cmdline or "").replace("/", "\\").lower()
    folder_norm = str(folder or "").replace("/", "\\").strip("\\").lower()
    root = str(workspace_dir or "").replace("/", "\\").rstrip("\\").lower()
    if not text or not folder_norm:
        return False
    if folder_norm in text:
        return True
    return bool(root) and f"{root}\\{folder_norm}" in text


class ServiceLifecycle:
    """内存意图 + 设置持久化。决策前可复查，避免启动与守护抢跑。"""

    def __init__(
        self,
        store: SettingsStore,
        managed_ids: Iterable[str],
        *,
        process_inspector: ProcessInspector | None = None,
    ) -> None:
        self.store = store
        self.managed_ids = tuple(normalize_service_ids(managed_ids))
        self._managed = set(self.managed_ids)
        self._process_inspector = process_inspector
        self._user_stopped: set[str] = set()
        self._intent_trusted = True

    def load_intent(self) -> frozenset[str]:
        data = self.store.load()
        if self.store.corrupt:
            self._intent_trusted = False
            return self.user_stopped_ids()
        self._user_stopped = set(normalize_service_ids(data.get(USER_STOPPED_KEY)))
        self._intent_trusted = True
        return self.user_stopped_ids()

    def user_stopped_ids(self) -> frozenset[str]:
        return frozenset(self._user_stopped)

    def is_user_stopped(self, service_id: str) -> bool:
        return str(service_id or "") in self._user_stopped

    def is_managed_service(self, service_id: str) -> bool:
        return str(service_id or "") in self._managed

    def should_run(self, service_id: str) -> bool:
        sid = str(service_id or "")
        return self.is_managed_service(sid) and not self.is_user_stopped(sid)

    def autostart_independent(self, shortcut_enabled: bool, service_id: str) -> dict[str, Any]:
        """既有开机自启选项保持独立，不因手动停止被本模块改写。"""
        return {
            "service_id": str(service_id or ""),
            "autostart_enabled": bool(shortcut_enabled),
            "user_stopped": self.is_user_stopped(service_id),
            "manager_should_launch": self.should_run(service_id),
        }

    def record_manual_stop(self, service_id: str) -> LifecycleDecision:
        sid = str(service_id or "").strip()
        if not self.is_managed_service(sid):
            return LifecycleDecision(False, "stop", sid, "非本程序管理的服务", SOURCE_MANUAL)
        self._persist_user_stopped(self._user_stopped | {sid})
        return LifecycleDecision(True, "stop", sid, "已记录手动停止", SOURCE_MANUAL)

    def record_manual_start(self, service_id: str) -> LifecycleDecision:
        sid = str(service_id or "").strip()
        if not self.is_managed_service(sid):
            return LifecycleDecision(False, "start", sid, "非本程序管理的服务", SOURCE_MANUAL)
        self._persist_user_stopped(self._user_stopped - {sid})
        return LifecycleDecision(True, "start", sid, "已解除手动停止", SOURCE_MANUAL)

    def record_restart(self, service_id: str) -> LifecycleDecision:
        return self.record_manual_start(service_id)

    def record_stop_all(self) -> ShutdownPlan:
        self._persist_user_stopped(set(self.managed_ids) | self._user_stopped)
        return self.plan_shutdown(SHUTDOWN_STOP_ALL)

    def record_start_all(self) -> list[LifecycleDecision]:
        remaining = {sid for sid in self._user_stopped if sid not in self._managed}
        self._persist_user_stopped(remaining)
        return [
            LifecycleDecision(True, "start", sid, "已解除手动停止", SOURCE_MANUAL)
            for sid in self.managed_ids
        ]

    def plan_shutdown(self, kind: str) -> ShutdownPlan:
        if kind == SHUTDOWN_HIDE:
            return ShutdownPlan(
                kind=SHUTDOWN_HIDE,
                hide_window=True,
                exit_manager=False,
                stop_services=False,
                mark_user_stopped=False,
                keep_watchdog=True,
                persist_intent=False,
                reason="关闭窗口仅隐藏到托盘，服务与守护继续运行",
            )
        if kind == SHUTDOWN_EXIT:
            return ShutdownPlan(
                kind=SHUTDOWN_EXIT,
                hide_window=False,
                exit_manager=True,
                stop_services=False,
                mark_user_stopped=False,
                keep_watchdog=False,
                persist_intent=True,
                reason="退出管家不停止网关，也不把服务标成手动停止",
            )
        if kind == SHUTDOWN_STOP_ALL:
            return ShutdownPlan(
                kind=SHUTDOWN_STOP_ALL,
                hide_window=False,
                exit_manager=False,
                stop_services=True,
                mark_user_stopped=True,
                keep_watchdog=True,
                persist_intent=True,
                reason="停止全部服务并持久化手动停止意图",
            )
        raise ValueError(f"未知停机类型: {kind}")

    def is_managed_runtime(self, service_id: str, runtime: Mapping[str, Any] | None) -> bool:
        if not self.is_managed_service(service_id):
            return False
        info = dict(runtime or {})
        if not info.get("running"):
            return True
        if self._process_inspector is not None:
            return bool(self._process_inspector(service_id, info))
        if "managed" in info:
            return bool(info.get("managed"))
        return True

    def decide_start(
        self,
        service_id: str,
        *,
        source: str,
        runtime: Mapping[str, Any] | None = None,
        watchdog_enabled: bool = True,
        pending: str | None = None,
        recheck: bool = True,
    ) -> LifecycleDecision:
        sid = str(service_id or "").strip()
        info = dict(runtime or {})
        if not self.is_managed_service(sid):
            return LifecycleDecision(False, "skip", sid, "非本程序管理的服务", source)
        if source == SOURCE_MANUAL:
            if recheck:
                return self.recheck_before_start(sid, source=source, runtime=info)
            return LifecycleDecision(True, "start", sid, "手动启动", source)
        if source == SOURCE_AUTOSTART:
            return LifecycleDecision(
                False,
                "skip",
                sid,
                "开机自启由既有快捷方式处理，管理器不在此路径重复拉起",
                source,
            )
        if not self._intent_trusted or self.store.corrupt:
            return LifecycleDecision(False, "skip", sid, "设置损坏，拒绝自动恢复", source)
        if pending:
            return LifecycleDecision(False, "skip", sid, "已有进行中的启停操作", source)
        if info.get("running"):
            if not self.is_managed_runtime(sid, info):
                return LifecycleDecision(False, "skip", sid, "端口被非本程序进程占用", source)
            return LifecycleDecision(False, "skip", sid, "服务已在运行", source)
        if source == SOURCE_WATCHDOG and not watchdog_enabled:
            return LifecycleDecision(False, "skip", sid, "进程守护已关闭", source)
        if not self.should_run(sid):
            return LifecycleDecision(False, "skip", sid, "用户已手动停止，保持停机", source)
        if not self.is_managed_runtime(sid, info):
            return LifecycleDecision(False, "skip", sid, "目标进程不受本程序管理", source)
        decision = LifecycleDecision(True, "start", sid, "应运行且由本程序管理", source)
        if recheck:
            return self.recheck_before_start(sid, source=source, runtime=info, prior=decision)
        return decision

    def recheck_before_start(
        self,
        service_id: str,
        *,
        source: str,
        runtime: Mapping[str, Any] | None = None,
        prior: LifecycleDecision | None = None,
    ) -> LifecycleDecision:
        """启动或守护恢复前再读一次内存意图，防止决策后被手动停止。"""
        sid = str(service_id or "").strip()
        info = dict(runtime or {})
        if source != SOURCE_MANUAL and self.is_user_stopped(sid):
            return LifecycleDecision(False, "skip", sid, "复查后确认用户已手动停止", source)
        if source != SOURCE_MANUAL and (not self._intent_trusted or self.store.corrupt):
            return LifecycleDecision(False, "skip", sid, "复查时设置仍不可信", source)
        if info.get("running") and source != SOURCE_MANUAL:
            return LifecycleDecision(False, "skip", sid, "复查时服务已在运行", source)
        if prior is not None:
            return prior
        if source == SOURCE_MANUAL:
            return LifecycleDecision(True, "start", sid, "手动启动", source)
        if self.should_run(sid):
            return LifecycleDecision(True, "start", sid, "复查通过", source)
        return LifecycleDecision(False, "skip", sid, "复查未通过", source)

    def decide_watchdog(
        self,
        service_id: str,
        runtime: Mapping[str, Any] | None,
        *,
        watchdog_enabled: bool = True,
        pending: str | None = None,
    ) -> LifecycleDecision:
        return self.decide_start(
            service_id,
            source=SOURCE_WATCHDOG,
            runtime=runtime,
            watchdog_enabled=watchdog_enabled,
            pending=pending,
            recheck=True,
        )

    def plan_launch_restore(
        self,
        runtime_map: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> list[LifecycleDecision]:
        runtime_map = runtime_map or {}
        planned: list[LifecycleDecision] = []
        for sid in self.managed_ids:
            planned.append(
                self.decide_start(
                    sid,
                    source=SOURCE_LAUNCH,
                    runtime=runtime_map.get(sid) or {},
                    recheck=True,
                )
            )
        return planned

    def services_to_restore(
        self,
        runtime_map: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> list[str]:
        return [item.service_id for item in self.plan_launch_restore(runtime_map) if item.allow]

    def _persist_user_stopped(self, stopped: set[str]) -> None:
        cleaned = [sid for sid in self.managed_ids if sid in stopped]
        extra = sorted(sid for sid in stopped if sid not in self._managed)
        payload = cleaned + extra

        def _apply(current: dict[str, Any]) -> dict[str, Any]:
            current[USER_STOPPED_KEY] = list(payload)
            return current

        try:
            self.store.update(_apply)
        except SettingsCorruptError:
            self._intent_trusted = False
            raise
        self._user_stopped = set(payload)
        self._intent_trusted = True

    def memory_status_flags(self) -> dict[str, bool]:
        """供 /api/status 热路径使用，只读内存。"""
        return {sid: sid in self._user_stopped for sid in self.managed_ids}

    def export_intent(self) -> dict[str, Any]:
        return {
            USER_STOPPED_KEY: [sid for sid in self.managed_ids if sid in self._user_stopped],
            "intent_trusted": self._intent_trusted,
            "settings_corrupt": self.store.corrupt,
        }
