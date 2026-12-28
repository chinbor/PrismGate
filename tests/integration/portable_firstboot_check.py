# -*- coding: utf-8 -*-
"""最终 ZIP 解压后的管理器首次启动离线冒烟。

脚本只在 GITHUB_ACTIONS=true 时允许启动解压副本。该环境变量可被本地伪造，
因此宿主验收不得设置它来启动成品。
不登录、不访问真实网关、不发起外部生成。工作流 --mode no-window 只表示
CI 冒烟模式；成品参数 --no-window 才是管理器隐藏窗口开关。二者都不是真实桌面验收。
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from ctypes import wintypes
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.windows_portable_bundle import (  # noqa: E402
    BundleError,
    _unsafe_zip_name,
    _zipinfo_is_dir,
    _zipinfo_is_link,
    check_zip,
)

MANAGER_PORT = 18999
GATEWAY_PORTS = (2048, 8007, 8008, 8009, 8010, 8687, 18610)
ALL_PORTS = (MANAGER_PORT,) + GATEWAY_PORTS
GATEWAY_IDS = (
    "aistudio2api",
    "gemini2api",
    "flowmusic2api",
    "flow2api",
    "vids2api",
    "muse2api",
    "grok2api",
)
PS8_MARK = "20261226ps9"
UI_ASSETS = ("/style.css", "/app.js", "/nav.js", "/access.js")
START_TIMEOUT_SEC = 45
STOP_TIMEOUT_SEC = 15
LOG_TAIL_CHARS = 2000
TEMP_PREFIX = "prismgate-firstboot-"
TEMP_DELETE_ATTEMPTS = 8
TEMP_DELETE_BASE_DELAY = 0.25
CREATE_SUSPENDED = 0x00000004
CREATE_UNICODE_ENVIRONMENT = 0x00000400
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9
JobObjectBasicProcessIdList = 3
AF_INET = 2
TCP_TABLE_OWNER_PID_LISTENER = 3
ERROR_INSUFFICIENT_BUFFER = 122


class FirstbootError(RuntimeError):
    """First-boot smoke refused to continue."""


class ListenQueryError(FirstbootError):
    """Listen table query failed."""


def ci_allowed(env: dict[str, str] | None = None) -> bool:
    data = env if env is not None else os.environ
    return data.get("GITHUB_ACTIONS", "").strip().lower() == "true"


def refuse_host_unless_ci(env: dict[str, str] | None = None) -> None:
    if not ci_allowed(env):
        raise FirstbootError("拒绝在非 CI 环境启动最终 ZIP 中的 PrismGate.exe")


def log_byte_count(path: Path) -> int:
    if not path.is_file():
        return 0
    return int(path.stat().st_size)


def diagnostic_summary(*, stage: str, category: str, stdout_bytes: int = 0, stderr_bytes: int = 0, exit_code: int | None = None) -> str:
    parts = [f"stage={stage}", f"category={category}", f"stdout_bytes={int(stdout_bytes)}", f"stderr_bytes={int(stderr_bytes)}"]
    if exit_code is not None:
        parts.append(f"exit_code={int(exit_code)}")
    return " ".join(parts)


class MIB_TCPROW_OWNER_PID(ctypes.Structure):
    _fields_ = [
        ("dwState", wintypes.DWORD),
        ("dwLocalAddr", wintypes.DWORD),
        ("dwLocalPort", wintypes.DWORD),
        ("dwRemoteAddr", wintypes.DWORD),
        ("dwRemotePort", wintypes.DWORD),
        ("dwOwningPid", wintypes.DWORD),
    ]


def query_listen_table() -> dict[int, list[int]]:
    if os.name != "nt":
        raise ListenQueryError("监听表查询只支持 Windows")
    iphlpapi = ctypes.WinDLL("iphlpapi", use_last_error=True)
    size = wintypes.DWORD(0)
    result = iphlpapi.GetExtendedTcpTable(
        None, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0
    )
    if result not in (0, ERROR_INSUFFICIENT_BUFFER):
        raise ListenQueryError(f"GetExtendedTcpTable 预查询失败: {result}")
    buf = ctypes.create_string_buffer(size.value)
    result = iphlpapi.GetExtendedTcpTable(
        buf, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0
    )
    if result != 0:
        raise ListenQueryError(f"GetExtendedTcpTable 查询失败: {result}")
    count = ctypes.cast(buf, ctypes.POINTER(wintypes.DWORD)).contents.value
    rows = ctypes.cast(
        ctypes.byref(buf, ctypes.sizeof(wintypes.DWORD)),
        ctypes.POINTER(MIB_TCPROW_OWNER_PID),
    )
    table: dict[int, list[int]] = {}
    for index in range(count):
        row = rows[index]
        port = socket.ntohs(row.dwLocalPort & 0xFFFF)
        table.setdefault(port, []).append(int(row.dwOwningPid))
    return table


def listening_pids(port: int) -> list[int]:
    table = query_listen_table()
    return list(table.get(int(port), []))


def listening_pid(port: int) -> int | None:
    pids = listening_pids(port)
    if not pids:
        return None
    unique = sorted(set(pids))
    if len(unique) > 1:
        raise FirstbootError(f"端口 {port} 有多个监听进程: {unique}")
    return unique[0]


def assert_ports_free(ports: tuple[int, ...] = ALL_PORTS) -> None:
    table = query_listen_table()
    occupied = [port for port in ports if table.get(port)]
    if occupied:
        raise FirstbootError("启动前端口已被占用: " + ",".join(str(port) for port in occupied))


def seed_blank_settings(extract_root: Path) -> Path:
    data_dir = extract_root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = {
        "watchdog_enabled": False,
        "notify_enabled": False,
        "require_v1_auth": True,
        "v1_api_key": "",
        "user_stopped_services": list(GATEWAY_IDS),
        "admin_auth": {
            "username": "admin",
            "password": "",
            "local_no_auth": True,
            "auto_login_enabled": False,
        },
    }
    path = data_dir / "settings.json"
    path.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


def validate_zip_safety(archive: Path) -> None:
    try:
        check_zip(archive, require_release_files=False)
    except BundleError as exc:
        raise FirstbootError(f"ZIP 安全校验失败: {exc}") from exc
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            raw = getattr(info, "orig_filename", None) or info.filename
            unsafe = _unsafe_zip_name(raw)
            if unsafe:
                raise FirstbootError(f"ZIP 含不安全路径: {unsafe}:{raw}")
            if _zipinfo_is_link(info):
                raise FirstbootError(f"ZIP 含链接: {raw}")


def extract_zip(archive: Path, dest: Path) -> None:
    validate_zip_safety(archive)
    dest.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest.resolve()
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            raw = getattr(info, "orig_filename", None) or info.filename
            if _zipinfo_is_dir(info):
                continue
            relative = raw.replace("\\", "/").lstrip("/")
            target = (dest / relative).resolve()
            if dest_resolved not in target.parents and target != dest_resolved:
                raise FirstbootError(f"解压路径越界: {raw}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as out:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
    exe = dest / "PrismGate.exe"
    if not exe.is_file():
        raise FirstbootError(f"解压后缺少 PrismGate.exe: {dest}")


def process_image_path(pid: int) -> str:
    if os.name != "nt":
        raise FirstbootError("首次启动冒烟只支持 Windows CI")
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        raise FirstbootError(f"无法打开进程 {pid}")
    try:
        size = wintypes.DWORD(32768)
        buf = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            raise FirstbootError(f"无法读取进程路径 {pid}")
        return buf.value
    finally:
        kernel32.CloseHandle(handle)


def process_alive(pid: int) -> bool:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.OpenProcess(0x1000, False, int(pid))
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return int(code.value) == 259
    finally:
        kernel32.CloseHandle(handle)


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class JOBOBJECT_BASIC_PROCESS_ID_LIST(ctypes.Structure):
    _fields_ = [
        ("NumberOfAssignedProcesses", wintypes.DWORD),
        ("NumberOfProcessIdsInList", wintypes.DWORD),
        ("ProcessIdList", ctypes.c_size_t * 64),
    ]


class JobObject:
    def __init__(self) -> None:
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.handle = self.kernel32.CreateJobObjectW(None, None)
        if not self.handle:
            raise FirstbootError("无法创建 Job Object")
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel32.SetInformationJobObject(
            self.handle,
            JobObjectExtendedLimitInformation,
            ctypes.byref(info),
            ctypes.sizeof(info),
        ):
            self.close()
            raise FirstbootError("无法设置 Job Object 退出即清理")

    def assign(self, process_handle: int) -> None:
        if not self.kernel32.AssignProcessToJobObject(self.handle, process_handle):
            raise FirstbootError("无法把启动进程加入 Job Object")

    def pids(self) -> list[int]:
        info = JOBOBJECT_BASIC_PROCESS_ID_LIST()
        if not self.kernel32.QueryInformationJobObject(
            self.handle,
            JobObjectBasicProcessIdList,
            ctypes.byref(info),
            ctypes.sizeof(info),
            None,
        ):
            raise FirstbootError("无法查询 Job Object 进程列表")
        count = int(info.NumberOfProcessIdsInList)
        return [int(info.ProcessIdList[i]) for i in range(count)]

    def terminate(self) -> None:
        if self.handle:
            self.kernel32.TerminateJobObject(self.handle, 1)

    def close(self) -> None:
        if self.handle:
            self.kernel32.CloseHandle(self.handle)
            self.handle = None


def resume_process(process_handle: int) -> None:
    ntdll = ctypes.WinDLL("ntdll")
    status = ntdll.NtResumeProcess(process_handle)
    if status != 0:
        raise FirstbootError(f"无法恢复启动进程: {status}")


def close_handle(handle: object) -> None:
    closer = getattr(handle, "close", None)
    if callable(closer):
        try:
            closer()
        except OSError:
            pass


def reap_created_process(proc: subprocess.Popen | None, timeout: float = STOP_TIMEOUT_SEC) -> None:
    if proc is None:
        return
    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            raise FirstbootError(f"本次创建进程未在时限内退出: {proc.pid}") from exc
    for name in ("stdin", "stdout", "stderr"):
        close_handle(getattr(proc, name, None))
    close_handle(getattr(proc, "_firstboot_stdout", None))
    close_handle(getattr(proc, "_firstboot_stderr", None))


def abort_start(
    proc: subprocess.Popen | None,
    job: JobObject | None,
    stdout: object,
    stderr: object,
) -> None:
    reap_created_process(proc)
    close_handle(stdout)
    close_handle(stderr)
    if job is not None:
        try:
            job.terminate()
        finally:
            job.close()


def start_in_job(command: list[str], cwd: Path, stdout_path: Path, stderr_path: Path) -> tuple[subprocess.Popen, JobObject]:
    job: JobObject | None = None
    proc: subprocess.Popen | None = None
    stdout = None
    stderr = None
    try:
        job = JobObject()
        stdout = open(stdout_path, "wb")
        stderr = open(stderr_path, "wb")
        proc = subprocess.Popen(
            command,
            cwd=str(cwd),
            stdout=stdout,
            stderr=stderr,
            creationflags=CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
        )
        job.assign(int(proc._handle))  # noqa: SLF001
        resume_process(int(proc._handle))  # noqa: SLF001
        proc._firstboot_stdout = stdout  # noqa: SLF001
        proc._firstboot_stderr = stderr  # noqa: SLF001
        return proc, job
    except Exception as original:
        cleanup_error: Exception | None = None
        try:
            abort_start(proc, job, stdout, stderr)
        except Exception as exc:  # noqa: BLE001
            cleanup_error = exc
        if cleanup_error is not None:
            raise FirstbootError(f"{original}; cleanup: {cleanup_error}") from original
        raise


def close_proc_logs(proc: subprocess.Popen) -> None:
    for attr in ("_firstboot_stdout", "_firstboot_stderr"):
        close_handle(getattr(proc, attr, None))


def read_log_tail(path: Path) -> str:
    return diagnostic_summary(
        stage="logs",
        category="bytes_only",
        stdout_bytes=log_byte_count(path),
    )


def remove_owned_tempdir(path: Path) -> None:
    if path.name.startswith(TEMP_PREFIX) is False:
        raise FirstbootError(f"拒绝删除非本次临时目录: {path.name}")
    last_error: Exception | None = None
    for attempt in range(TEMP_DELETE_ATTEMPTS):
        try:
            if path.exists():
                shutil.rmtree(path)
            if not path.exists():
                return
        except OSError as exc:
            last_error = exc
        time.sleep(TEMP_DELETE_BASE_DELAY * (attempt + 1))
    winerror = getattr(last_error, "winerror", None)
    detail = f" winerror={winerror}" if winerror is not None else ""
    raise FirstbootError(f"临时目录删除失败: {path.name}:{detail} {last_error}")


def http_get(path: str, port: int = MANAGER_PORT, timeout: float = 5.0) -> tuple[int, bytes, dict[str, str]]:
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        headers={"Host": f"127.0.0.1:{port}"},
        method="GET",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return int(resp.status), resp.read(), headers
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read(), {k.lower(): v for k, v in exc.headers.items()}


def wait_owned_listener(job: JobObject, extract_root: Path, start_pid: int, timeout: float = START_TIMEOUT_SEC) -> int:
    expected = (extract_root / "PrismGate.exe").resolve()
    start_image = Path(process_image_path(start_pid)).resolve()
    if start_image != expected:
        raise FirstbootError(f"启动进程不属于解压目录: {start_image}")
    deadline = time.time() + timeout
    last_error = "timeout"
    while time.time() < deadline:
        try:
            pid = listening_pid(MANAGER_PORT)
        except ListenQueryError:
            raise
        except FirstbootError as exc:
            last_error = str(exc)
            time.sleep(0.4)
            continue
        if not pid:
            last_error = "18999 尚未监听"
            time.sleep(0.4)
            continue
        job_pids = set(job.pids())
        if pid not in job_pids and start_pid not in job_pids:
            raise FirstbootError(f"18999 监听进程不属于本次 Job: {pid}")
        if pid not in job_pids:
            raise FirstbootError(f"18999 监听进程不在本次进程树: {pid}")
        return pid
    raise FirstbootError(f"管理器监听等待超时: {last_error}")


def assert_local_and_ps8() -> None:
    status, body, _headers = http_get("/")
    if status != 200:
        raise FirstbootError(f"控制台首页 HTTP {status}")
    text = body.decode("utf-8", "replace")
    if "PrismGate" not in text:
        raise FirstbootError("控制台首页缺少 PrismGate")
    if PS8_MARK not in text:
        raise FirstbootError("控制台首页缺少 ps8 资源版本")
    for asset in UI_ASSETS:
        asset_status, asset_body, _ = http_get(f"{asset}?v={PS8_MARK}")
        if asset_status != 200 or not asset_body:
            raise FirstbootError(f"ps8 资源不可用: {asset}")


def assert_gateways_not_started(extract_root: Path) -> None:
    table = query_listen_table()
    listening = [port for port in GATEWAY_PORTS if table.get(port)]
    if listening:
        raise FirstbootError("首次启动不应拉起已覆盖网关: " + ",".join(str(p) for p in listening))
    leftovers = []
    gateways = extract_root / "gateways"
    if gateways.is_dir():
        for folder in gateways.glob("*"):
            for name in ("service.pid", "data/service-8010.pid"):
                pid_file = folder / name
                if pid_file.is_file():
                    leftovers.append(str(pid_file))
    if leftovers:
        raise FirstbootError("发现网关 pid 文件: " + ", ".join(leftovers))


def assert_data_stays_local(extract_root: Path) -> None:
    settings = extract_root / "data" / "settings.json"
    if not settings.is_file():
        raise FirstbootError("首次启动未在解压目录写入 data/settings.json")
    appdata = Path(os.environ.get("APPDATA", "")) / "PrismGate"
    if appdata.exists():
        raise FirstbootError(f"首次启动写入了用户目录: {appdata}")


def window_titles_for_pid(pid: int) -> list[str]:
    proc = subprocess.run(
        [
            "powershell.exe",
            "-NoProfile",
            "-Command",
            f"(Get-Process -Id {int(pid)} -ErrorAction SilentlyContinue).MainWindowTitle",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise FirstbootError(
            "窗口标题查询失败: "
            + diagnostic_summary(
                stage="window_query",
                category="query_failed",
                stdout_bytes=len((proc.stdout or "").encode("utf-8", "replace")),
                stderr_bytes=len((proc.stderr or "").encode("utf-8", "replace")),
                exit_code=int(proc.returncode),
            )
        )
    title = (proc.stdout or "").strip()
    return [title] if title else []


def cleanup_job(job: JobObject, watched_pids: list[int], ports: tuple[int, ...] = (MANAGER_PORT,)) -> None:
    job.terminate()
    deadline = time.time() + STOP_TIMEOUT_SEC
    while time.time() < deadline:
        alive = [pid for pid in watched_pids if process_alive(pid)]
        still_listening = any(listening_pids(port) for port in ports)
        try:
            job_left = [pid for pid in job.pids() if process_alive(pid)]
        except FirstbootError:
            job_left = []
        if not alive and not still_listening and not job_left:
            return
        time.sleep(0.3)
    raise FirstbootError("Job Object 清理后仍有进程或目标端口监听")


def run_firstboot(archive: Path, *, mode: str = "no-window") -> dict[str, object]:
    refuse_host_unless_ci()
    if mode not in {"no-window", "desktop"}:
        raise FirstbootError(f"未知模式: {mode}")
    if mode == "desktop":
        raise FirstbootError("真实桌面首启不在本 CI 冒烟范围，请使用工作流 --mode no-window")
    assert_ports_free()

    report: dict[str, object] = {
        "mode": mode,
        "desktop_covered": False,
        "exe_flag": "--no-window",
        "archive": str(archive.name),
    }
    tmp_root = Path(tempfile.mkdtemp(prefix=TEMP_PREFIX))
    proc: subprocess.Popen | None = None
    job: JobObject | None = None
    original: Exception | None = None
    cleanup_error: Exception | None = None
    try:
        extract_root = tmp_root / "extract"
        stdout_path = tmp_root / "manager.stdout.log"
        stderr_path = tmp_root / "manager.stderr.log"
        extract_zip(archive, extract_root)
        seed_blank_settings(extract_root)
        exe = extract_root / "PrismGate.exe"
        proc, job = start_in_job(
            [str(exe), "--no-window"],
            extract_root,
            stdout_path,
            stderr_path,
        )
        watched = [proc.pid]
        owned = wait_owned_listener(job, extract_root, proc.pid)
        watched.append(owned)
        titles = window_titles_for_pid(owned)
        if titles:
            raise FirstbootError(
                "无窗口模式出现了桌面窗口: "
                + diagnostic_summary(stage="window_check", category="unexpected_window", stdout_bytes=len(titles))
            )
        assert_local_and_ps8()
        assert_gateways_not_started(extract_root)
        assert_data_stays_local(extract_root)
        report.update(
            {
                "start_pid": proc.pid,
                "listen_pid": owned,
                "local_ok": True,
                "ps8_ok": True,
                "gateways_started": False,
                "window_titles": titles,
            }
        )
    except Exception as exc:
        original = exc
        if proc is not None:
            close_proc_logs(proc)
            original = FirstbootError(
                f"{exc}\n--- diagnostics ---\n"
                + diagnostic_summary(
                    stage="firstboot",
                    category=type(exc).__name__,
                    stdout_bytes=log_byte_count(tmp_root / "manager.stdout.log"),
                    stderr_bytes=log_byte_count(tmp_root / "manager.stderr.log"),
                    exit_code=proc.poll(),
                )
            )
            original.__cause__ = exc
    finally:
        try:
            if proc is not None:
                close_proc_logs(proc)
            if job is not None:
                try:
                    cleanup_job(job, [proc.pid] if proc is not None else [], ports=ALL_PORTS)
                finally:
                    job.close()
        except Exception as exc:  # noqa: BLE001
            cleanup_error = exc
        try:
            remove_owned_tempdir(tmp_root)
        except Exception as exc:  # noqa: BLE001
            if cleanup_error is None:
                cleanup_error = exc
    if original is not None:
        if cleanup_error is not None:
            raise FirstbootError(f"{original}; cleanup: {cleanup_error}") from original
        raise original
    if cleanup_error is not None:
        raise cleanup_error
    report["cleaned"] = True
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", required=True)
    parser.add_argument("--mode", default="no-window", choices=("no-window", "desktop"))
    args = parser.parse_args(argv)
    try:
        report = run_firstboot(Path(args.zip), mode=args.mode)
    except FirstbootError as exc:
        print(f"FIRSTBOOT_ERROR: {exc}", file=sys.stderr)
        return 1
    print("firstboot_ok")
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
