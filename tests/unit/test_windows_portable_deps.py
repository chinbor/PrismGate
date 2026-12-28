"""便携运行时依赖契约与模块搜索路径必须在构建期失败即停止。"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from scripts.portable_sitecustomize import apply, gateway_cwd, package_root
from scripts.windows_portable_deps import (
    DepsError,
    check_runtime,
    cleanup_import_root,
    prepare_import_root,
    write_sitecustomize,
)

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "windows_portable_deps.py"
SITECUSTOMIZE = ROOT / "scripts" / "portable_sitecustomize.py"


def _write_dist(site: Path, name: str, version: str) -> None:
    dist = site / f"{name.replace('-', '_')}-{version}.dist-info"
    dist.mkdir(parents=True, exist_ok=True)
    (dist / "METADATA").write_text(f"Name: {name}\nVersion: {version}\n", encoding="utf-8")


def _make_stage(root: Path, *, pydantic: str = "2.14.4", playwright: str | None = "1.66.1") -> Path:
    stage = root / "stage"
    runtime = stage / "runtime" / "python"
    site = runtime / "Lib" / "site-packages"
    site.mkdir(parents=True)
    (runtime / "python.exe").write_bytes(b"embed")
    (runtime / "python312.dll").write_bytes(b"dll")
    (runtime / "python312._pth").write_text(
        "python312.zip\n.\nLib\\site-packages\nimport site\n",
        encoding="ascii",
    )
    write_sitecustomize(site / "sitecustomize.py", SITECUSTOMIZE)
    packages = {
        "fastapi": "0.119.0",
        "uvicorn": "0.32.1",
        "aiosqlite": "0.20.0",
        "pydantic": pydantic,
        "curl_cffi": "0.13.0",
        "httpx": "0.29.0",
        "tomli": "2.2.1",
        "bcrypt": "4.2.1",
        "python-multipart": "0.0.20",
        "python-dateutil": "2.8.2",
        "nodriver": "0.50.99",
        "prometheus_client": "0.22.1",
        "pillow": "13.0.0",
        "cryptography": "51.0.1",
        "patchright": "1.64.4",
        "google-colab-cli": "0.8.1",
        "greenlet": "3.5.6",
        "pyee": "14.0.0",
    }
    if playwright:
        packages["playwright"] = playwright
        driver = site / "playwright" / "driver"
        (driver / "package").mkdir(parents=True)
        (driver / "node.exe").write_bytes(b"node")
        (driver / "package" / "cli.js").write_text("cli\n", encoding="utf-8")
    for name, version in packages.items():
        _write_dist(site, name, version)
    for gateway, marker in (("Flow2API", "main.py"), ("Vids2API", "main.py"), ("muse2api", "app.py")):
        target = stage / "gateways" / gateway
        target.mkdir(parents=True)
        (target / marker).write_text(f"# {gateway}\n", encoding="utf-8")
    return stage


class PortableSitecustomizeTests(unittest.TestCase):
    def test_only_in_package_gateway_cwd_is_promoted(self):
        with tempfile.TemporaryDirectory(prefix="prism-path-") as tmp:
            stage = _make_stage(Path(tmp))
            exe = str(stage / "runtime" / "python" / "python.exe")
            flow = stage / "gateways" / "Flow2API"
            outside = Path(tmp) / "outside" / "Flow2API"
            outside.mkdir(parents=True)
            (outside / "main.py").write_text("print('outside')\n", encoding="utf-8")
            fake_src = outside / "src" / "core"
            fake_src.mkdir(parents=True)
            (outside / "src" / "__init__.py").write_text("", encoding="utf-8")
            (fake_src / "__init__.py").write_text("", encoding="utf-8")
            (fake_src / "config.py").write_text("MARKER = 'outside-fake-config'\n", encoding="utf-8")
            path = ["site-packages"]
            apply(path, cwd=outside, executable=exe)
            self.assertEqual(path, ["site-packages"])
            self.assertIsNone(gateway_cwd(outside, exe))
            probe = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); import src.core.config as c; print(c.MARKER)",
                    str(outside),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(probe.returncode, 0, probe.stderr)
            self.assertIn("outside-fake-config", probe.stdout)
            apply(path, cwd=flow, executable=exe)
            self.assertEqual(path[0], str(flow.resolve()))
            self.assertEqual(gateway_cwd(flow, exe), str(flow.resolve()))
            self.assertEqual(package_root(exe), stage.resolve())

    def test_named_dir_without_marker_is_ignored(self):
        with tempfile.TemporaryDirectory(prefix="prism-path-miss-") as tmp:
            stage = _make_stage(Path(tmp))
            exe = str(stage / "runtime" / "python" / "python.exe")
            fake = stage / "gateways" / "Flow2API"
            (fake / "main.py").unlink()
            self.assertIsNone(gateway_cwd(fake, exe))

    def test_reparse_gateway_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="prism-path-link-") as tmp:
            stage = _make_stage(Path(tmp))
            exe = str(stage / "runtime" / "python" / "python.exe")
            outside = Path(tmp) / "escaped" / "Flow2API"
            outside.mkdir(parents=True)
            (outside / "main.py").write_text("print('escaped')\n", encoding="utf-8")
            link = stage / "gateways" / "Flow2API"
            for child in link.iterdir():
                child.unlink()
            link.rmdir()
            proc = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            if proc.returncode != 0:
                self.skipTest("cannot create junction: " + (proc.stderr or proc.stdout))
            self.assertIsNone(gateway_cwd(link, exe))
            self.assertIsNone(gateway_cwd(outside, exe))


class PortableDepsContractTests(unittest.TestCase):
    def test_valid_runtime_passes(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-ok-") as tmp:
            stage = _make_stage(Path(tmp))
            installed = check_runtime(stage)
            self.assertEqual(installed["pydantic"], "2.14.4")
            self.assertEqual(installed["playwright"], "1.66.1")
            self.assertEqual(installed["greenlet"], "3.5.6")

    def test_source_pin_pydantic_fails_portable_colab_floor(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-pyd-") as tmp:
            stage = _make_stage(Path(tmp), pydantic="2.10.4")
            with self.assertRaisesRegex(DepsError, "pkg-mismatch:pydantic==2.10.4"):
                check_runtime(stage)

    def test_missing_playwright_fails(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-pw-") as tmp:
            stage = _make_stage(Path(tmp), playwright=None)
            with self.assertRaisesRegex(DepsError, "missing-pkg:playwright"):
                check_runtime(stage)

    def test_cp313_binary_fails(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-abi-") as tmp:
            stage = _make_stage(Path(tmp))
            foreign = stage / "runtime/python/Lib/site-packages/pydantic_core/_pydantic_core.cp313-win_amd64.pyd"
            foreign.parent.mkdir(parents=True)
            foreign.write_bytes(b"cp313")
            with self.assertRaisesRegex(DepsError, "foreign-abi:"):
                check_runtime(stage)

    def test_unconditional_sitecustomize_fails(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-path-") as tmp:
            stage = _make_stage(Path(tmp))
            target = stage / "runtime/python/Lib/site-packages/sitecustomize.py"
            target.write_text(
                "import os, sys\n_cwd = os.getcwd()\n"
                "if _cwd and _cwd not in sys.path: sys.path.insert(0, _cwd)\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(DepsError, "sitecustomize-unconditional-cwd"):
                check_runtime(stage)

    def test_leftover_sitecustomize_pyc_fails_and_write_removes_it(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-pyc-") as tmp:
            stage = _make_stage(Path(tmp))
            site = stage / "runtime/python/Lib/site-packages"
            pyc = site / "__pycache__" / "sitecustomize.cpython-312.pyc"
            pyc.parent.mkdir()
            pyc.write_bytes(b"old-pyc")
            with self.assertRaisesRegex(DepsError, "sitecustomize-pyc-leftover"):
                check_runtime(stage)
            write_sitecustomize(site / "sitecustomize.py", SITECUSTOMIZE)
            self.assertFalse(pyc.exists())
            check_runtime(stage)

    def test_prepare_import_root_copies_without_hardlinks_and_cleans_up(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-import-") as tmp:
            stage = _make_stage(Path(tmp))
            dest = Path(tmp) / "import-root"
            prepare_import_root(stage, dest)
            copied = dest / "gateways" / "Flow2API" / "main.py"
            original = stage / "gateways" / "Flow2API" / "main.py"
            self.assertTrue(copied.is_file())
            self.assertEqual(copied.read_text(encoding="utf-8"), original.read_text(encoding="utf-8"))
            self.assertEqual(os.stat(copied).st_nlink, 1)
            self.assertEqual(os.stat(original).st_nlink, 1)
            (dest / "gateways" / "Flow2API" / "logs.txt").write_text("temp\n", encoding="utf-8")
            self.assertFalse((stage / "gateways" / "Flow2API" / "logs.txt").exists())
            cleanup_import_root(dest, stage=stage)
            self.assertFalse(dest.exists())
            with self.assertRaisesRegex(DepsError, "拒绝清理原始暂存目录"):
                cleanup_import_root(stage, stage=stage)

    def test_cli_fail_stop(self):
        with tempfile.TemporaryDirectory(prefix="prism-deps-cli-") as tmp:
            stage = _make_stage(Path(tmp), playwright=None)
            proc = subprocess.run(
                [sys.executable, str(SCRIPT), "check-runtime", "--stage", str(stage)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("DEPS_ERROR", proc.stderr)
            self.assertIn("playwright", proc.stderr)

    def test_workflow_keeps_playwright_and_checks_runtime(self):
        workflow = (ROOT / ".github/workflows/release-windows.yml").read_text(encoding="utf-8")
        self.assertIn("scripts/windows_portable_deps.py write-sitecustomize", workflow)
        self.assertIn("scripts/windows_portable_deps.py check-runtime", workflow)
        self.assertIn("scripts/windows_portable_deps.py prepare-import-root", workflow)
        self.assertIn("scripts/windows_portable_deps.py cleanup-import-root", workflow)
        self.assertIn('Push-Location (Join-Path $importRoot "gateways/Flow2API")', workflow)
        self.assertNotIn('Push-Location (Join-Path $stage "gateways/Flow2API")', workflow)
        self.assertIn("playwright", workflow)
        self.assertNotIn("过滤可选的 playwright", workflow)
        self.assertNotIn("sys.path.insert(0, _cwd)", workflow)
        self.assertLess(
            workflow.index("write-sitecustomize"),
            workflow.index("pip install --target"),
        )
        self.assertLess(
            workflow.index("check-runtime"),
            workflow.index("scripts/windows_portable_bundle.py check-stage"),
        )


if __name__ == "__main__":
    unittest.main()
