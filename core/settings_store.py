# -*- coding: utf-8 -*-
"""管理器 settings.json 的安全读写。

热路径只读内存快照；落盘走跨进程锁 + 读改写 + 原子替换。
损坏文件不得被默认值、空密钥或局部更新静默覆盖。
"""
from __future__ import annotations

import copy
import errno
import json
import os
import tempfile
import threading
import time
from typing import Any, Callable, Iterable

SECRET_KEYS = ("v1_api_key",)
SECRET_NESTED = (("admin_auth", "password"),)
USER_STOPPED_KEY = "user_stopped_services"


class SettingsError(Exception):
    """设置读写失败。"""


class SettingsCorruptError(SettingsError):
    """settings.json 存在但无法解析为对象。"""


class SettingsWriteError(SettingsError):
    """设置未能安全落盘。"""


class SettingsMissingError(SettingsError):
    """settings.json 不存在。"""


class SettingsTxn:
    """已持有设置锁的受限事务。禁止再次调用 store 的加锁方法。"""

    def __init__(self, store: "SettingsStore", disk: dict[str, Any], current: dict[str, Any]) -> None:
        self._store = store
        self.original_disk = copy.deepcopy(disk)
        self.disk = copy.deepcopy(disk)
        self.current = copy.deepcopy(current)
        self.wrote = False

    def write_raw(self, data: dict[str, Any]) -> dict[str, Any]:
        """按原始字段落盘，缓存写成默认值合并视图。"""
        if not isinstance(data, dict):
            raise SettingsWriteError("设置必须是对象")
        saved = preserve_secrets(self.disk, data)
        try:
            atomic_write_json(self._store.path, saved)
        except OSError as exc:
            raise SettingsWriteError(f"设置写入失败: {self._store.path}") from exc
        self.disk = copy.deepcopy(saved)
        self.current = merge_settings(self._store.defaults, saved)
        self._store._cache = copy.deepcopy(self.current)
        self._store._corrupt = False
        self._store._loaded = True
        self.wrote = True
        return copy.deepcopy(saved)

    def compensate_original(self) -> dict[str, Any]:
        """把磁盘恢复为事务开始时的原始字段，缓存回到合并视图。"""
        return self.write_raw(copy.deepcopy(self.original_disk))

    def refresh_from_disk(self) -> dict[str, Any]:
        disk = self._store._read_disk_locked()
        if disk is None:
            raise SettingsMissingError(f"设置文件缺失: {self._store.path}")
        self.disk = copy.deepcopy(disk)
        self.current = merge_settings(self._store.defaults, disk)
        self._store._cache = copy.deepcopy(self.current)
        self._store._corrupt = False
        self._store._loaded = True
        return copy.deepcopy(self.current)


def manager_settings_defaults(proxy_url: str = "") -> dict[str, Any]:
    """与 app.py 当前 `_SETTINGS` 默认结构对齐，供后续接入复用。"""
    return {
        "watchdog_enabled": True,
        "notify_enabled": True,
        "log_max_mb": 20.0,
        "low_credit_warn": 200,
        "cookie_expire_warn_days": 7,
        "colab_idle_stop_minutes": 30,
        "proxy_url": str(proxy_url or ""),
        "require_v1_auth": True,
        "v1_api_key": "",
        "v1_cors_allowed_origins": [],
        "v1_public_base_url": "",
        "v1_max_concurrent": 4,
        "admin_auth": {
            "username": "admin",
            "password": "",
            "local_no_auth": True,
            "auto_login_enabled": True,
        },
        USER_STOPPED_KEY: [],
    }


def merge_settings(base: dict[str, Any], overlay: dict[str, Any]) -> dict[str, Any]:
    """浅层键覆盖；同名 dict 递归合并，列表与标量整值替换。"""
    out = copy.deepcopy(base)
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = merge_settings(out[key], value)
        else:
            out[key] = copy.deepcopy(value)
    return out


def _secret_value(data: dict[str, Any], path: tuple[str, ...]) -> str:
    cur: Any = data
    for part in path:
        if not isinstance(cur, dict):
            return ""
        cur = cur.get(part)
    return str(cur or "").strip()


def preserve_secrets(
    previous: dict[str, Any] | None,
    incoming: dict[str, Any],
    *,
    allow_secret_reset: bool = False,
) -> dict[str, Any]:
    """局部更新若漏带或清空密钥，保留上一份非空密钥。"""
    out = copy.deepcopy(incoming)
    if allow_secret_reset or not isinstance(previous, dict):
        return out
    for key in SECRET_KEYS:
        old = str(previous.get(key) or "").strip()
        new = str(out.get(key) or "").strip()
        if old and not new:
            out[key] = previous.get(key)
    for path in SECRET_NESTED:
        old = _secret_value(previous, path)
        new = _secret_value(out, path)
        if not old or new:
            continue
        cursor = out
        for part in path[:-1]:
            nested = cursor.get(part)
            if not isinstance(nested, dict):
                nested = {}
                cursor[part] = nested
            cursor = nested
        parent = previous
        for part in path[:-1]:
            parent = parent.get(part) if isinstance(parent, dict) else {}
        cursor[path[-1]] = parent.get(path[-1]) if isinstance(parent, dict) else old
    return out


def read_settings_file(path: str) -> dict[str, Any] | None:
    """读取设置文件。缺失返回 None；损坏抛 SettingsCorruptError。"""
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError, UnicodeError) as exc:
        raise SettingsCorruptError(f"设置文件损坏，已拒绝覆盖: {path}") from exc
    if not isinstance(data, dict):
        raise SettingsCorruptError(f"设置文件不是 JSON 对象，已拒绝覆盖: {path}")
    return data


def atomic_write_json(path: str, data: dict[str, Any]) -> None:
    """先写同目录临时文件再 replace，避免半截 JSON。"""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".settings-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


_TRANSIENT_LOCK_ERRNOS = {
    errno.EACCES,
    errno.EAGAIN,
    getattr(errno, "EWOULDBLOCK", errno.EAGAIN),
    getattr(errno, "EDEADLK", -1),
}
_TRANSIENT_LOCK_WINERRORS = {32, 33}  # sharing violation, lock violation
_LOCK_RETRY_INTERVAL = 0.02


def _is_transient_open_conflict(exc: OSError) -> bool:
    """打开锁文件时仅把共享/锁冲突视为瞬态，真实权限错误立即失败。"""
    return getattr(exc, "winerror", None) in _TRANSIENT_LOCK_WINERRORS


def _is_transient_lock_conflict(exc: OSError) -> bool:
    """字节锁争用可重试；其他 OSError 原样抛出。"""
    if getattr(exc, "winerror", None) in _TRANSIENT_LOCK_WINERRORS:
        return True
    return exc.errno in _TRANSIENT_LOCK_ERRNOS


class InterProcessLock:
    """settings.json 旁路锁文件，防止并发读改写丢失更新。"""

    def __init__(self, lock_path: str, timeout: float = 8.0) -> None:
        self.lock_path = lock_path
        self.timeout = timeout
        self._fh: Any = None

    def acquire(self) -> None:
        directory = os.path.dirname(os.path.abspath(self.lock_path)) or "."
        os.makedirs(directory, exist_ok=True)
        deadline = time.monotonic() + self.timeout
        handle = None
        locked = False
        try:
            handle = self._open_lock_file(deadline)
            while True:
                try:
                    self._lock_handle(handle)
                    locked = True
                    break
                except OSError as exc:
                    if not _is_transient_lock_conflict(exc):
                        raise
                    if time.monotonic() >= deadline:
                        raise SettingsWriteError(f"获取设置锁超时: {self.lock_path}") from exc
                    time.sleep(_LOCK_RETRY_INTERVAL)
            self._ensure_lock_byte(handle)
            self._fh = handle
            handle = None
        except Exception:
            self._close_handle(handle, unlock=locked)
            self._fh = None
            raise

    def release(self) -> None:
        handle = self._fh
        self._fh = None
        self._close_handle(handle, unlock=True)

    def _open_lock_file(self, deadline: float) -> Any:
        while True:
            try:
                return open(self.lock_path, "a+b")
            except OSError as exc:
                if not _is_transient_open_conflict(exc):
                    raise
                if time.monotonic() >= deadline:
                    raise SettingsWriteError(f"获取设置锁超时: {self.lock_path}") from exc
                time.sleep(_LOCK_RETRY_INTERVAL)

    def _ensure_lock_byte(self, handle: Any) -> None:
        """在已持有同一字节锁后初始化锁文件，避免锁外写竞争。"""
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)

    def _close_handle(self, handle: Any, *, unlock: bool) -> None:
        if handle is None:
            return
        if unlock:
            try:
                self._unlock_handle(handle)
            except OSError:
                pass
        try:
            handle.close()
        except OSError:
            pass

    def _lock_handle(self, handle: Any) -> None:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            return
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def _unlock_handle(self, handle: Any) -> None:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            return
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    def __enter__(self) -> "InterProcessLock":
        self.acquire()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.release()


class SettingsStore:
    """带内存快照的设置存储。snapshot() 不访问磁盘。"""

    def __init__(
        self,
        path: str,
        defaults: dict[str, Any] | None = None,
        *,
        lock_timeout: float = 8.0,
    ) -> None:
        self.path = path
        self.defaults = copy.deepcopy(defaults or manager_settings_defaults())
        self.lock_timeout = lock_timeout
        self._thread_lock = threading.RLock()
        self._cache: dict[str, Any] | None = None
        self._corrupt = False
        self._loaded = False

    @property
    def lock_path(self) -> str:
        return self.path + ".lock"

    @property
    def corrupt(self) -> bool:
        return self._corrupt

    def snapshot(self) -> dict[str, Any]:
        """热路径读取：只返回内存副本，不打开设置文件。"""
        with self._thread_lock:
            if self._cache is None:
                return copy.deepcopy(self.defaults)
            return copy.deepcopy(self._cache)

    def load(self) -> dict[str, Any]:
        """启动时加载。损坏时保留内存/默认快照，绝不回写文件。"""
        with self._thread_lock:
            try:
                disk = read_settings_file(self.path)
            except SettingsCorruptError:
                self._corrupt = True
                if self._cache is None:
                    self._cache = copy.deepcopy(self.defaults)
                self._loaded = True
                return copy.deepcopy(self._cache)
            merged = copy.deepcopy(self.defaults) if disk is None else merge_settings(self.defaults, disk)
            self._cache = merged
            self._corrupt = False
            self._loaded = True
            return copy.deepcopy(merged)

    def save(
        self,
        data: dict[str, Any],
        *,
        allow_secret_reset: bool = False,
    ) -> dict[str, Any]:
        """整表保存。损坏文件直接拒绝。"""
        if not isinstance(data, dict):
            raise SettingsWriteError("设置必须是对象")
        return self.update(lambda _current: copy.deepcopy(data), allow_secret_reset=allow_secret_reset)

    def patch(
        self,
        updates: dict[str, Any],
        *,
        allow_secret_reset: bool = False,
    ) -> dict[str, Any]:
        if not isinstance(updates, dict):
            raise SettingsWriteError("设置补丁必须是对象")

        def _apply(current: dict[str, Any]) -> dict[str, Any]:
            return merge_settings(current, updates)

        return self.update(_apply, allow_secret_reset=allow_secret_reset)

    def _read_disk_locked(self) -> dict[str, Any] | None:
        try:
            return read_settings_file(self.path)
        except SettingsCorruptError:
            self._corrupt = True
            raise

    def _commit_locked(
        self,
        disk: dict[str, Any] | None,
        incoming: dict[str, Any],
        previous_memory: dict[str, Any] | None,
        *,
        allow_secret_reset: bool,
    ) -> dict[str, Any]:
        if not isinstance(incoming, dict):
            raise SettingsWriteError("设置更新结果必须是对象")
        baseline = disk if disk is not None else previous_memory
        saved = preserve_secrets(
            baseline if isinstance(baseline, dict) else previous_memory,
            incoming,
            allow_secret_reset=allow_secret_reset,
        )
        try:
            atomic_write_json(self.path, saved)
        except OSError as exc:
            raise SettingsWriteError(f"设置写入失败: {self.path}") from exc
        self._cache = copy.deepcopy(saved)
        self._corrupt = False
        self._loaded = True
        return copy.deepcopy(saved)

    def read_existing(self) -> dict[str, Any]:
        """加锁读取已存在的设置文件。缺失或损坏直接拒绝，不创建文件。"""
        with self._thread_lock:
            with InterProcessLock(self.lock_path, timeout=self.lock_timeout):
                disk = self._read_disk_locked()
                if disk is None:
                    raise SettingsMissingError(f"设置文件缺失: {self.path}")
                self._corrupt = False
                self._loaded = True
                return copy.deepcopy(disk)

    def update(
        self,
        mutator: Callable[[dict[str, Any]], dict[str, Any] | None],
        *,
        allow_secret_reset: bool = False,
    ) -> dict[str, Any]:
        """加锁读改写，合并磁盘最新内容后再原子替换。"""
        with self._thread_lock:
            with InterProcessLock(self.lock_path, timeout=self.lock_timeout):
                previous_memory = copy.deepcopy(self._cache) if self._cache is not None else None
                disk = self._read_disk_locked()
                if disk is None:
                    current = copy.deepcopy(previous_memory or self.defaults)
                else:
                    current = merge_settings(self.defaults, disk)
                    if previous_memory:
                        current = preserve_secrets(previous_memory, current)
                mutated = mutator(copy.deepcopy(current))
                incoming = current if mutated is None else mutated
                return self._commit_locked(
                    disk,
                    incoming,
                    previous_memory,
                    allow_secret_reset=allow_secret_reset,
                )

    def update_existing(
        self,
        mutator: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any] | None],
        *,
        allow_secret_reset: bool = False,
    ) -> dict[str, Any]:
        """仅更新已存在的设置文件。mutator(disk, current) 在同一把锁内执行。"""
        with self._thread_lock:
            with InterProcessLock(self.lock_path, timeout=self.lock_timeout):
                previous_memory = copy.deepcopy(self._cache) if self._cache is not None else None
                disk = self._read_disk_locked()
                if disk is None:
                    raise SettingsMissingError(f"设置文件缺失: {self.path}")
                current = merge_settings(self.defaults, disk)
                if previous_memory:
                    current = preserve_secrets(previous_memory, current)
                mutated = mutator(copy.deepcopy(disk), copy.deepcopy(current))
                incoming = current if mutated is None else mutated
                return self._commit_locked(
                    disk,
                    incoming,
                    previous_memory,
                    allow_secret_reset=allow_secret_reset,
                )

    def transact_existing(self, work: Callable[[SettingsTxn], Any]) -> Any:
        """同一把线程锁和进程锁内完成读盘、写盘、补偿与缓存更新。"""
        with self._thread_lock:
            with InterProcessLock(self.lock_path, timeout=self.lock_timeout):
                previous_memory = copy.deepcopy(self._cache) if self._cache is not None else None
                disk = self._read_disk_locked()
                if disk is None:
                    raise SettingsMissingError(f"设置文件缺失: {self.path}")
                current = merge_settings(self.defaults, disk)
                if previous_memory:
                    current = preserve_secrets(previous_memory, current)
                txn = SettingsTxn(self, disk, current)
                return work(txn)

    def ensure_secret(self, key: str, factory: Callable[[], str]) -> str:
        """缺失时生成密钥。文件损坏时拒绝生成，避免覆盖原密钥。"""
        if not self._loaded:
            self.load()
        if self._corrupt:
            raise SettingsCorruptError("设置文件损坏，拒绝生成或重置密钥")
        current = str(self.snapshot().get(key) or "").strip()
        if current:
            return current

        created = {"value": ""}

        def _fill(data: dict[str, Any]) -> dict[str, Any]:
            existing = str(data.get(key) or "").strip()
            if existing:
                created["value"] = existing
                return data
            value = str(factory() or "").strip()
            if not value:
                raise SettingsWriteError("密钥生成结果为空")
            data[key] = value
            created["value"] = value
            return data

        self.update(_fill)
        return created["value"]

    def replace_secret(self, key: str, value: str) -> str:
        cleaned = str(value or "").strip()
        if not cleaned:
            raise SettingsWriteError("新密钥不能为空")

        def _replace(data: dict[str, Any]) -> dict[str, Any]:
            data[key] = cleaned
            return data

        self.update(_replace, allow_secret_reset=True)
        return cleaned


def known_secret_paths() -> Iterable[tuple[str, ...]]:
    for key in SECRET_KEYS:
        yield (key,)
    yield from SECRET_NESTED
