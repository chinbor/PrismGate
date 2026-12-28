#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 便携包构建期依赖契约检查。

只读取暂存目录里的嵌入式运行时、dist-info 和 sitecustomize，不安装、不启动网关。
源码 requirements 的隔离 pin 保持不变；便携运行时按共享契约验收。
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

PYTHON_SERIES = "3.12"
PORTABLE_PYDANTIC_MIN = (2, 12, 5)
PORTABLE_PYDANTIC_MAX_EXCLUSIVE = (3, 0, 0)
REQUIRED_PACKAGES = {
    "fastapi": "==0.119.0",
    "uvicorn": "==0.32.1",
    "aiosqlite": "==0.20.0",
    "pydantic": "portable-colab",
    "curl-cffi": ">=0.13.0,<0.14.0",
    "httpx": ">=0.27.0,<1.0.0",
    "tomli": "==2.2.1",
    "bcrypt": "==4.2.1",
    "python-multipart": "==0.0.20",
    "python-dateutil": "==2.8.2",
    "playwright": ">=1.40.0",
    "nodriver": ">=0.48.0",
    "prometheus-client": "==0.22.1",
    "pillow": ">=10.0.0",
    "cryptography": ">=43.0.0",
    "patchright": "==1.64.4",
    "google-colab-cli": ">=0.1.0",
}
FORBIDDEN_ABI_MARKERS = ("cp313", "cp314")
SITECUSTOMIZE_REQUIRED = (
    "Flow2API",
    "Vids2API",
    "muse2api",
    "gateway_cwd",
    "package_root",
    "sys.executable",
    "python312.dll",
)
PLAYWRIGHT_DRIVER_FILES = (
    "playwright/driver/node.exe",
    "playwright/driver/package/cli.js",
)
IMPORT_ROOT_PARTS = (
    Path("runtime") / "python",
    Path("gateways") / "Flow2API",
    Path("gateways") / "Vids2API",
    Path("gateways") / "muse2api",
)
SITECUSTOMIZE_FORBIDDEN = (
    "sys.path.insert(0, _cwd)",
    "if _cwd and _cwd not in sys.path: sys.path.insert(0, _cwd)",
)


class DepsError(RuntimeError):
    """Portable dependency contract refused to continue."""


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def _version_tuple(text: str) -> tuple[int, ...]:
    parts: list[int] = []
    for item in text.split("."):
        digits = "".join(ch for ch in item if ch.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


def _normalize_name(name: str) -> str:
    return name.strip().lower().replace("_", "-")


def read_installed(site_packages: Path) -> dict[str, str]:
    installed: dict[str, str] = {}
    if not site_packages.is_dir():
        raise DepsError(f"缺少 site-packages: {site_packages}")
    for dist in site_packages.glob("*.dist-info"):
        metadata = dist / "METADATA"
        if not metadata.is_file():
            continue
        name = ""
        version = ""
        for raw in metadata.read_text(encoding="utf-8", errors="replace").splitlines():
            if raw.startswith("Name: ") and not name:
                name = raw[6:].strip()
            elif raw.startswith("Version: ") and not version:
                version = raw[9:].strip()
            if name and version:
                break
        if name and version:
            installed[_normalize_name(name)] = version
    return installed


def _satisfies(installed: str, spec: str) -> bool:
    version = _version_tuple(installed)
    if spec == "portable-colab":
        return PORTABLE_PYDANTIC_MIN <= version < PORTABLE_PYDANTIC_MAX_EXCLUSIVE
    if spec.startswith("=="):
        return installed == spec[2:]
    lower = None
    upper = None
    for part in spec.split(","):
        item = part.strip()
        if item.startswith(">="):
            lower = _version_tuple(item[2:])
        elif item.startswith("<"):
            upper = _version_tuple(item[1:])
    if lower is not None and version < lower:
        return False
    if upper is not None and version >= upper:
        return False
    return True


def find_foreign_binaries(site_packages: Path) -> list[str]:
    hits: list[str] = []
    for path in site_packages.rglob("*"):
        if not path.is_file():
            continue
        name = path.name.lower()
        if not (name.endswith(".pyd") or name.endswith(".dll")):
            continue
        if any(marker in name for marker in FORBIDDEN_ABI_MARKERS):
            hits.append(str(path.relative_to(site_packages)).replace("\\", "/"))
    return hits


def check_runtime(stage: Path) -> dict[str, str]:
    stage = stage.resolve()
    runtime = stage / "runtime" / "python"
    site_packages = runtime / "Lib" / "site-packages"
    problems: list[str] = []

    if not (runtime / "python.exe").is_file():
        problems.append("missing:runtime/python/python.exe")
    if not (runtime / "python312.dll").is_file():
        problems.append("missing:runtime/python/python312.dll")
    if (runtime / "python313.dll").is_file():
        problems.append("foreign:runtime/python/python313.dll")
    pth = runtime / "python312._pth"
    if not pth.is_file():
        problems.append("missing:runtime/python/python312._pth")
    else:
        pth_text = pth.read_text(encoding="utf-8", errors="replace")
        for required in ("python312.zip", "Lib\\site-packages", "import site"):
            if required not in pth_text:
                problems.append("pth-missing:" + required)

    sitecustomize = site_packages / "sitecustomize.py"
    if not sitecustomize.is_file():
        problems.append("missing:sitecustomize.py")
    else:
        text = sitecustomize.read_text(encoding="utf-8", errors="replace")
        for token in SITECUSTOMIZE_REQUIRED:
            if token not in text:
                problems.append("sitecustomize-missing:" + token)
        for token in SITECUSTOMIZE_FORBIDDEN:
            if token in text:
                problems.append("sitecustomize-unconditional-cwd")
                break
    leftover_pyc = site_packages / "__pycache__" / "sitecustomize.cpython-312.pyc"
    if leftover_pyc.is_file():
        problems.append("sitecustomize-pyc-leftover")

    installed = read_installed(site_packages)
    for name, spec in REQUIRED_PACKAGES.items():
        version = installed.get(name)
        if not version:
            problems.append("missing-pkg:" + name)
            continue
        if not _satisfies(version, spec):
            problems.append(f"pkg-mismatch:{name}=={version} spec={spec}")

    greenlet = installed.get("greenlet")
    if not greenlet:
        problems.append("missing-pkg:greenlet")
    elif not _satisfies(greenlet, ">=3.1.1,<4.0.0"):
        problems.append(f"pkg-mismatch:greenlet=={greenlet} spec=>=3.1.1,<4.0.0")
    if not installed.get("pyee"):
        problems.append("missing-pkg:pyee")
    for relative in PLAYWRIGHT_DRIVER_FILES:
        if not (site_packages / relative).is_file():
            problems.append("missing-driver:" + relative)

    foreign = find_foreign_binaries(site_packages)
    for item in foreign[:20]:
        problems.append("foreign-abi:" + item)

    if problems:
        raise DepsError("便携依赖契约失败: " + ", ".join(problems[:40]))
    return installed


def _fs_path(path: Path) -> str:
    text = os.path.abspath(str(path))
    if os.name == "nt" and not text.startswith("\\\\?\\"):
        return "\\\\?\\" + text
    return text


def remove_sitecustomize_pyc(site_packages: Path) -> None:
    pyc = site_packages / "__pycache__" / "sitecustomize.cpython-312.pyc"
    if pyc.is_file():
        pyc.unlink()
    cache = site_packages / "__pycache__"
    if cache.is_dir() and not any(cache.iterdir()):
        cache.rmdir()


def write_sitecustomize(dest: Path, source: Path | None = None) -> None:
    src = source or Path(__file__).with_name("portable_sitecustomize.py")
    if not src.is_file():
        raise DepsError(f"缺少 sitecustomize 模板: {src}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(src.read_text(encoding="utf-8"), encoding="utf-8")
    remove_sitecustomize_pyc(dest.parent)


def _copy_tree(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            "robocopy",
            str(src),
            str(dest),
            "/E",
            "/COPY:DAT",
            "/R:1",
            "/W:1",
            "/NFL",
            "/NDL",
            "/NJH",
            "/NJS",
            "/NP",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode >= 8:
        raise DepsError(f"复制导入根失败: {src} -> {dest}")


def _hardlinked_files(root: Path) -> list[str]:
    hits: list[str] = []
    prefix = _fs_path(root)
    for dirpath, dirnames, filenames in os.walk(prefix):
        current = Path(dirpath[4:] if dirpath.startswith("\\\\?\\") else dirpath)
        for name in filenames:
            path = current / name
            try:
                nlink = os.stat(_fs_path(path)).st_nlink
            except OSError as exc:
                raise DepsError(f"无法检查硬链接: {path}") from exc
            if nlink > 1:
                hits.append(str(path.relative_to(root)).replace("\\", "/"))
    return hits


def prepare_import_root(stage: Path, dest: Path) -> Path:
    stage = stage.resolve()
    dest = Path(os.path.abspath(str(dest)))
    if dest.exists():
        raise DepsError(f"导入根必须是新目录: {dest}")
    dest.mkdir(parents=True)
    try:
        for relative in IMPORT_ROOT_PARTS:
            src = stage / relative
            if not src.is_dir():
                raise DepsError(f"缺少导入所需目录: {relative.as_posix()}")
            _copy_tree(src, dest / relative)
        linked = _hardlinked_files(dest)
        if linked:
            raise DepsError("导入根出现硬链接: " + ", ".join(linked[:20]))
        embed = dest / "runtime" / "python" / "python.exe"
        if not embed.is_file():
            raise DepsError("导入根缺少 runtime/python/python.exe")
    except Exception:
        cleanup_import_root(dest, stage=stage)
        raise
    return dest


def cleanup_import_root(dest: Path, stage: Path | None = None) -> None:
    dest = Path(os.path.abspath(str(dest)))
    if stage is not None and dest.resolve() == Path(stage).resolve():
        raise DepsError("拒绝清理原始暂存目录")
    if not dest.exists():
        return
    proc = subprocess.run(
        ["cmd", "/c", "rmdir", "/s", "/q", _fs_path(dest)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if dest.exists():
        raise DepsError(f"导入根清理失败: {dest} {proc.stderr or proc.stdout}")


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    check_p = sub.add_parser("check-runtime")
    check_p.add_argument("--stage", required=True)

    write_p = sub.add_parser("write-sitecustomize")
    write_p.add_argument("--dest", required=True)

    prep_p = sub.add_parser("prepare-import-root")
    prep_p.add_argument("--stage", required=True)
    prep_p.add_argument("--dest", required=True)

    clean_p = sub.add_parser("cleanup-import-root")
    clean_p.add_argument("--dest", required=True)
    clean_p.add_argument("--stage", default="")

    args = parser.parse_args(argv)
    try:
        if args.command == "check-runtime":
            installed = check_runtime(Path(args.stage))
            print(
                "portable_deps_ok "
                f"python={PYTHON_SERIES} "
                f"pydantic={installed.get('pydantic')} "
                f"playwright={installed.get('playwright')}"
            )
        elif args.command == "write-sitecustomize":
            write_sitecustomize(Path(args.dest))
            print("sitecustomize_written")
        elif args.command == "prepare-import-root":
            prepare_import_root(Path(args.stage), Path(args.dest))
            print("import_root_ready")
        elif args.command == "cleanup-import-root":
            stage = Path(args.stage) if str(args.stage or "").strip() else None
            cleanup_import_root(Path(args.dest), stage=stage)
            print("import_root_cleaned")
        else:
            raise DepsError(f"unknown command {args.command}")
    except DepsError as exc:
        print(f"DEPS_ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
