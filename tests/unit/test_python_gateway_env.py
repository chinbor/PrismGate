# -*- coding: utf-8 -*-
"""Flow2API / Vids2API 启动前环境检查与隔离准备契约。只用临时目录，不启动真实服务。"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REAL_VENV = ROOT / ".venv"
FLOW_START = ROOT / "gateways" / "Flow2API" / "启动网关.ps1"
VIDS_START = ROOT / "gateways" / "Vids2API" / "启动网关.ps1"
FLOW_PREP = ROOT / "gateways" / "Flow2API" / "准备环境.ps1"
VIDS_PREP = ROOT / "gateways" / "Vids2API" / "准备环境.ps1"


def _run_ps(
    script: Path,
    *args: str,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    return subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(script),
            *args,
        ],
        cwd=str(cwd or script.parent),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=40,
        check=False,
        env=merged,
    )


def _copy_start(src: Path, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / src.name
    shutil.copy2(src, dest)
    return dest


def _junction(link: Path, target: Path) -> None:
    link.parent.mkdir(parents=True, exist_ok=True)
    if link.exists():
        return
    proc = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise unittest.SkipTest(f"无法创建目录联接: {proc.stderr or proc.stdout}")


def _make_portable_python(runtime_dir: Path) -> None:
    runtime_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(REAL_VENV / "pyvenv.cfg", runtime_dir / "pyvenv.cfg")
    shutil.copy2(REAL_VENV / "Scripts" / "python.exe", runtime_dir / "python.exe")


class PythonGatewayEnvTests(unittest.TestCase):
    def setUp(self):
        if os.name != "nt":
            self.skipTest("Windows PowerShell gateway scripts")
        if not (REAL_VENV / "Scripts" / "python.exe").is_file():
            self.skipTest("需要仓库 .venv 作为只读解释器样本")
        self.temp = tempfile.TemporaryDirectory(prefix="prism-gw-env-")
        self.app = Path(self.temp.name)
        (self.app / "gateways" / "Flow2API").mkdir(parents=True)
        (self.app / "gateways" / "Vids2API").mkdir(parents=True)

    def tearDown(self):
        self.temp.cleanup()

    def test_scripts_keep_prepare_hint_and_do_not_pip_install_on_start(self):
        for path in (FLOW_START, VIDS_START):
            text = path.read_text(encoding="utf-8")
            self.assertIn("CheckOnly", text)
            self.assertIn("准备环境.ps1", text)
            self.assertNotIn("pip install", text)
            self.assertIn("portable_runtime", text)
            self.assertIn("gateway_venv", text)
        for path in (FLOW_PREP, VIDS_PREP):
            text = path.read_text(encoding="utf-8")
            self.assertIn("-Prepare", text)
            self.assertIn("不会停止服务", text)
            self.assertIn("不写入管家 .venv", text)

    def test_flow_source_venv_checkonly(self):
        start = _copy_start(FLOW_START, self.app / "gateways" / "Flow2API")
        _junction(self.app / "gateways" / "Flow2API" / ".venv", REAL_VENV)
        proc = _run_ps(start, "-CheckOnly")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("gateway_venv", proc.stdout)

    def test_vids_source_venv_checkonly_accepts_playwright_fallback(self):
        start = _copy_start(VIDS_START, self.app / "gateways" / "Vids2API")
        _junction(self.app / "gateways" / "Vids2API" / ".venv", REAL_VENV)
        proc = _run_ps(start, "-CheckOnly")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("gateway_venv", proc.stdout)
        self.assertNotIn("import patchright'", VIDS_START.read_text(encoding="utf-8"))

    def test_flow_portable_runtime_checkonly(self):
        start = _copy_start(FLOW_START, self.app / "gateways" / "Flow2API")
        _make_portable_python(self.app / "runtime" / "python")
        proc = _run_ps(
            start,
            "-CheckOnly",
            env={"PYTHONPATH": str(REAL_VENV / "Lib" / "site-packages")},
        )
        combined = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, combined)
        self.assertIn("portable_runtime", proc.stdout)

    def test_flow_legacy_manager_fallback_checkonly(self):
        start = _copy_start(FLOW_START, self.app / "gateways" / "Flow2API")
        _junction(self.app / ".venv", REAL_VENV)
        proc = _run_ps(start, "-CheckOnly")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("manager_venv", proc.stdout + proc.stderr)
        self.assertIn("兼容回退", proc.stdout + proc.stderr)

    def test_vids_legacy_manager_fallback_checkonly(self):
        start = _copy_start(VIDS_START, self.app / "gateways" / "Vids2API")
        _junction(self.app / ".venv", REAL_VENV)
        proc = _run_ps(start, "-CheckOnly")
        combined = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, combined)
        self.assertIn("manager_venv", combined)
        self.assertIn("兼容回退", combined)

    def test_damaged_gateway_venv_does_not_block_healthy_fallback(self):
        start = _copy_start(FLOW_START, self.app / "gateways" / "Flow2API")
        damaged = self.app / "gateways" / "Flow2API" / ".venv" / "Scripts" / "python.exe"
        damaged.parent.mkdir(parents=True)
        damaged.write_bytes(b"not-a-python")
        _junction(self.app / ".venv", REAL_VENV)
        proc = _run_ps(start, "-CheckOnly")
        combined = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, combined)
        self.assertIn("跳过 gateway_venv", combined)
        self.assertIn("manager_venv", combined)

    def test_prepare_check_is_read_only_and_repeatable(self):
        for prep_src, folder in ((FLOW_PREP, "Flow2API"), (VIDS_PREP, "Vids2API")):
            dest_dir = self.app / "gateways" / folder
            dest = dest_dir / "准备环境.ps1"
            shutil.copy2(prep_src, dest)
            (dest_dir / "requirements.txt").write_text("tomli\n", encoding="utf-8")
            first = _run_ps(dest, "-Check")
            second = _run_ps(dest, "-Check")
            self.assertEqual(first.returncode, 1, first.stdout + first.stderr)
            self.assertEqual(second.returncode, 1, second.stdout + second.stderr)
            self.assertFalse((dest_dir / ".venv").exists())
            self.assertIn("只读", first.stdout)

    def test_temp_prepare_creates_isolated_vids_venv(self):
        src = ROOT / "gateways" / "Vids2API"
        dest = self.app / "gateways" / "Vids2API"
        for name in ("准备环境.ps1", "启动网关.ps1", "requirements.txt"):
            shutil.copy2(src / name, dest / name)
        proc = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(dest / "准备环境.ps1"),
                "-Prepare",
            ],
            cwd=str(dest),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            check=False,
        )
        combined = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, combined[-2000:])
        venv_py = dest / ".venv" / "Scripts" / "python.exe"
        self.assertTrue(venv_py.is_file())
        self.assertFalse((ROOT / "gateways" / "Vids2API" / ".venv").exists())
        check = _run_ps(dest / "启动网关.ps1", "-CheckOnly")
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
        self.assertIn("gateway_venv", check.stdout)

    def _copy_flow_prepare(self) -> Path:
        dest = self.app / "gateways" / "Flow2API"
        src = ROOT / "gateways" / "Flow2API"
        for name in ("准备环境.ps1", "启动网关.ps1", "requirements.txt"):
            shutil.copy2(src / name, dest / name)
        return dest

    def test_prepare_ignores_stale_and_reused_pid_but_blocks_owned_process(self):
        dest = self._copy_flow_prepare()
        (dest / "requirements.txt").write_text("tomli\n", encoding="utf-8")
        (dest / "service.pid").write_text("999999", encoding="ascii")
        stale = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(dest / "准备环境.ps1"), "-Prepare"],
            cwd=str(dest),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            check=False,
        )
        stale_out = stale.stdout + stale.stderr
        self.assertNotIn("正在运行", stale_out)
        self.assertTrue((dest / ".venv" / "Scripts" / "python.exe").is_file())

        outsider = subprocess.Popen(
            ["powershell", "-NoProfile", "-Command", "Start-Sleep -Seconds 40"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            (dest / "service.pid").write_text(str(outsider.pid), encoding="ascii")
            reused = _run_ps(dest / "准备环境.ps1", "-Prepare")
            # 已就绪时会再次 pip，但不得因无关 PID 误判为网关在运行。
            self.assertNotIn("正在运行", reused.stdout + reused.stderr)
        finally:
            outsider.terminate()
            outsider.wait(timeout=10)

        main_py = dest / "main.py"
        main_py.write_text("import time\ntime.sleep(40)\n", encoding="utf-8")
        owned = subprocess.Popen(
            [str(REAL_VENV / "Scripts" / "python.exe"), str(main_py)],
            cwd=str(dest),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            (dest / "service.pid").unlink(missing_ok=True)
            blocked = _run_ps(dest / "准备环境.ps1", "-Prepare")
            self.assertNotEqual(blocked.returncode, 0, blocked.stdout + blocked.stderr)
            self.assertIn("正在运行", blocked.stdout + blocked.stderr)
        finally:
            owned.terminate()
            owned.wait(timeout=10)

    def test_prepare_refuses_reparse_venv(self):
        dest = self.app / "gateways" / "Vids2API"
        src = ROOT / "gateways" / "Vids2API"
        for name in ("准备环境.ps1", "requirements.txt"):
            shutil.copy2(src / name, dest / name)
        other = self.app / "other-venv"
        subprocess.run([str(REAL_VENV / "Scripts" / "python.exe"), "-m", "venv", str(other)], check=True)
        marker = other / "Lib" / "site-packages" / "prism_marker.txt"
        marker.write_text("keep", encoding="utf-8")
        _junction(dest / ".venv", other)
        proc = _run_ps(dest / "准备环境.ps1", "-Prepare")
        combined = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, combined)
        self.assertIn("指向其他位置", combined)
        self.assertEqual(marker.read_text(encoding="utf-8"), "keep")

    def test_temp_prepare_creates_isolated_flow_venv(self):
        dest = self._copy_flow_prepare()
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(dest / "准备环境.ps1"), "-Prepare"],
            cwd=str(dest),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            check=False,
        )
        combined = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, combined[-2000:])
        venv_py = dest / ".venv" / "Scripts" / "python.exe"
        self.assertTrue(venv_py.is_file())
        self.assertFalse((ROOT / "gateways" / "Flow2API" / ".venv").exists())
        probe = subprocess.run(
            [
                str(venv_py),
                "-c",
                "import fastapi,uvicorn,pydantic,bcrypt,curl_cffi,httpx,tomli;"
                "print(pydantic.__version__); print(bcrypt.__version__)",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            check=False,
        )
        self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
        check = _run_ps(dest / "启动网关.ps1", "-CheckOnly")
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
        self.assertIn("gateway_venv", check.stdout)
        prep_check = _run_ps(dest / "准备环境.ps1", "-Check")
        self.assertEqual(prep_check.returncode, 0, prep_check.stdout + prep_check.stderr)


if __name__ == "__main__":
    unittest.main()
