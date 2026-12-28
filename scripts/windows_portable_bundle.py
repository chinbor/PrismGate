#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 便携包的安全白名单复制与失败即停止检查。

只复制版本控制跟踪的必要源码和安全模板。真实 setting.toml、日志、临时资料、
缓存、密钥和未跟踪文件一律拒绝进入暂存目录或成品 ZIP。
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

PYTHON_GATEWAYS = ("Flow2API", "Vids2API", "muse2api")
TRACKED_STAGE_ROOTS = ("config", "assets", "notebooks")
SAFE_SOURCE_EXTRAS = (
    "scripts/build-windows-go-gateways.ps1",
    "scripts/windows_portable_bundle.py",
)
REQUIRED_PYTHON_FILES = {
    "Flow2API": (
        "main.py",
        "src/core/config.py",
        "config/setting_example.toml",
        "requirements.txt",
        "启动网关.ps1",
        "停止网关.ps1",
    ),
    "Vids2API": (
        "main.py",
        "src/core/config.py",
        "config/setting_example.toml",
        "requirements.txt",
        "启动网关.ps1",
        "停止网关.ps1",
    ),
    "muse2api": (
        "app.py",
        "config.py",
        "store.py",
        ".env.example",
        "requirements.txt",
        "启动网关.ps1",
        "停止网关.ps1",
    ),
}
REQUIRED_STAGE_FILES = (
    "PrismGate.exe",
    "plugins/_shared/protocol.py",
    "plugins/flow/prism-plugin.json",
    "plugins/flow/driver.py",
    "plugins/colab/prism-plugin.json",
    "plugins/colab/driver.py",
    "config/services.json",
    "config/settings.example.json",
    "core/__init__.py",
    "core/layout.py",
    "core/v1_http_security.py",
    "mcp_server.py",
    "gateways/AIStudio2API/aistudio2api.exe",
    "gateways/Gemini2API/gemini-web2api.exe",
    "gateways/FlowMusic2API/flowmusic2api.exe",
    "gateways/FlowMusic2API/.env.example",
    "gateways/FlowMusic2API/.env",
    "gateways/Grok2API/grok2api.exe",
    "gateways/Grok2API/frontend/dist/runtime-config.js",
    "gateways/Flow2API/config/setting_example.toml",
    "gateways/Vids2API/config/setting_example.toml",
    "gateways/muse2api/.env.example",
)
MCP_IMPORT_FILES = (
    "mcp_server.py",
    "core/__init__.py",
    "core/v1_http_security.py",
)
FLOWMUSIC_ENV_RELATIVE = "gateways/FlowMusic2API/.env"
FLOWMUSIC_ENV_EXAMPLE_RELATIVE = "gateways/FlowMusic2API/.env.example"
_FLOWMUSIC_HOST_RE = re.compile(r"^\s*FLOWMUSIC_HTTP_HOST=")
_FLOWMUSIC_PORT_RE = re.compile(r"^\s*FLOWMUSIC_HTTP_PORT=")
FORBIDDEN_DIR_NAMES = {
    ".git",
    ".venv",
    "__pycache__",
    "tests",
    "data",
    "auth",
    "tmp",
    "runtime",
    ".deps",
    ".tools",
    "profiles",
    "browser-profiles",
    ".ruff_cache",
    ".pytest_cache",
}
FORBIDDEN_FILE_NAMES = {
    "setting.toml",
    "logs.txt",
    ".env",
    "Flow模型代号抓包结论.md",
    "使用说明.md",
    "后台导入说明.json",
    "storage-state.json",
    "settings.json",
    "credentials.json",
    "accounts.json",
}
FORBIDDEN_SUFFIXES = {
    ".log",
    ".pyc",
    ".pyo",
    ".db",
    ".db-wal",
    ".db-shm",
    ".p12",
    ".pfx",
    ".exe.bak",
}
ALLOWED_ENV_PATHS = {
    "gateways/FlowMusic2API/.env",
}
SOURCE_SKIP_DIR_NAMES = FORBIDDEN_DIR_NAMES | {"build", "dist", "release_bundle"}


class BundleError(RuntimeError):
    """Packaging refused to continue."""


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def _norm(path: str) -> str:
    rel = path.replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    return rel.lstrip("/")


def _is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def _fs_path(path: Path) -> str:
    text = os.path.abspath(str(path))
    if os.name == "nt" and not text.startswith("\\\\?\\"):
        if text.startswith("\\\\"):
            return "\\\\?\\UNC\\" + text[2:]
        return "\\\\?\\" + text
    return text


def _strip_fs_prefix(path: str) -> str:
    if path.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path[8:]
    if path.startswith("\\\\?\\"):
        return path[4:]
    return path


def _is_reparse(path: Path) -> bool:
    try:
        stat = os.lstat(_fs_path(path))
    except OSError as exc:
        raise BundleError(f"无法读取路径属性: {path}") from exc
    if stat.st_mode and os.path.islink(_fs_path(path)):
        return True
    attrs = getattr(stat, "st_file_attributes", 0)
    return bool(attrs & 0x400)


def git_tracked_files(repo: Path, *pathspecs: str) -> list[str]:
    repo = repo.resolve()
    if not (repo / ".git").exists() and not (repo / ".git").is_file():
        raise BundleError(f"不是 Git 仓库，拒绝回退到目录复制: {repo}")
    cmd = ["git", "-C", str(repo), "ls-files", "-z", "--"]
    cmd.extend(pathspecs)
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        err = (proc.stderr or b"").decode("utf-8", "replace").strip()
        raise BundleError(f"git ls-files 失败: {err or proc.returncode}")
    names = [item.decode("utf-8") for item in proc.stdout.split(b"\0") if item]
    return [_norm(name) for name in names]


def is_forbidden_source_path(relative: str, *, allow_env_example: bool = True) -> bool:
    rel = _norm(relative)
    parts = [part for part in rel.split("/") if part]
    if not parts:
        return True
    if any(part in SOURCE_SKIP_DIR_NAMES for part in parts[:-1]):
        return True
    name = parts[-1]
    lower = name.lower()
    if name in FORBIDDEN_FILE_NAMES:
        if name == ".env" and allow_env_example:
            return True
        return True
    if lower.endswith(".env") and name != ".env.example":
        return True
    if any(lower.endswith(suffix) for suffix in FORBIDDEN_SUFFIXES):
        return True
    if name.endswith(".pem") or name.endswith(".key"):
        return True
    return False


def is_forbidden_bundle_path(relative: str) -> bool:
    rel = _norm(relative)
    parts = [part for part in rel.split("/") if part]
    if not parts:
        return False
    name = parts[-1]
    lower_parts = [part.lower() for part in parts]
    if name == "setting.toml":
        return True
    if name == "logs.txt" or name == "Flow模型代号抓包结论.md":
        return True
    if name in {"storage-state.json", "settings.json", "credentials.json", "使用说明.md", "后台导入说明.json"}:
        return True
    if name.lower() == ".env" and rel not in ALLOWED_ENV_PATHS:
        return True
    if "gateways" in lower_parts:
        gateway_index = lower_parts.index("gateways")
        rest = parts[gateway_index + 1 :]
        if len(rest) >= 2 and rest[1] in {"data", "auth", "tmp", ".venv"}:
            return True
        if rest and rest[0] == "Grok2API" and len(rest) >= 2 and rest[1] in {"data", "config.yaml"}:
            return True
    if name.endswith(".log") and not rel.startswith("runtime/"):
        return True
    return False


def bundle_repo_root() -> Path:
    return Path(__file__).resolve().parents[1]


def render_generated_flowmusic_env(example_bytes: bytes) -> bytes:
    """Reproduce release-windows.yml pwsh Set-Content output: UTF-8, no BOM, CRLF."""
    try:
        text = example_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise BundleError("FlowMusic2API .env.example 不是 UTF-8") from exc
    lines: list[str] = []
    saw_host = False
    saw_port = False
    for line in text.splitlines():
        if _FLOWMUSIC_HOST_RE.match(line):
            lines.append("FLOWMUSIC_HTTP_HOST=127.0.0.1")
            saw_host = True
        elif _FLOWMUSIC_PORT_RE.match(line):
            lines.append("FLOWMUSIC_HTTP_PORT=8008")
            saw_port = True
        else:
            lines.append(line)
    if not saw_host or not saw_port:
        raise BundleError("FlowMusic2API .env.example 缺少主机或端口模板行")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


def expected_generated_flowmusic_env(example_path: Path | None = None) -> bytes:
    path = Path(example_path) if example_path is not None else (
        bundle_repo_root() / "gateways/FlowMusic2API/.env.example"
    )
    if not path.is_file():
        raise BundleError("缺少 FlowMusic2API .env.example 模板")
    return render_generated_flowmusic_env(path.read_bytes())


def validate_generated_flowmusic_template_bytes(payload: bytes, *, expected: bytes | None = None) -> None:
    want = expected if expected is not None else expected_generated_flowmusic_env()
    if payload != want:
        raise BundleError("FlowMusic2API 环境模板与发布生成结果不一致")


def python_gateway_allowlist(repo: Path) -> list[str]:
    tracked = git_tracked_files(repo, *[f"gateways/{name}" for name in PYTHON_GATEWAYS])
    allowed: list[str] = []
    for relative in tracked:
        if is_forbidden_source_path(relative):
            continue
        allowed.append(relative)
    return allowed


def tracked_stage_allowlist(repo: Path, roots: tuple[str, ...] = TRACKED_STAGE_ROOTS) -> list[str]:
    tracked = git_tracked_files(repo, *roots)
    return [relative for relative in tracked if not is_forbidden_source_path(relative)]


def _copy_file(src: Path, dst: Path, repo: Path) -> None:
    if not src.exists():
        raise BundleError(f"白名单文件缺失: {src}")
    if _is_reparse(src):
        raise BundleError(f"拒绝复制重解析点: {src}")
    if not src.is_file():
        raise BundleError(f"白名单路径不是普通文件: {src}")
    if not _is_relative_to(src, repo):
        raise BundleError(f"白名单路径越界: {src}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst, follow_symlinks=False)


def stage_python_gateways(repo: Path, stage: Path) -> list[str]:
    repo = repo.resolve()
    stage = stage.resolve()
    copied: list[str] = []
    for relative in python_gateway_allowlist(repo):
        src = repo / relative
        dst = stage / relative
        if dst.exists():
            raise BundleError(f"暂存目标已存在，拒绝覆盖: {relative}")
        _copy_file(src, dst, repo)
        copied.append(relative)
    for gateway, required in REQUIRED_PYTHON_FILES.items():
        for item in required:
            path = stage / "gateways" / gateway / item
            if not path.is_file():
                raise BundleError(f"Python 网关缺少首次启动所需文件: gateways/{gateway}/{item}")
    scan_python_gateways(stage)
    return copied


def stage_tracked_roots(repo: Path, stage: Path, roots: tuple[str, ...] = TRACKED_STAGE_ROOTS) -> list[str]:
    repo = repo.resolve()
    stage = stage.resolve()
    copied: list[str] = []
    for relative in tracked_stage_allowlist(repo, roots):
        src = repo / relative
        dst = stage / relative
        if dst.exists():
            raise BundleError(f"暂存目标已存在，拒绝覆盖: {relative}")
        _copy_file(src, dst, repo)
        copied.append(relative)
    return copied


def copy_safe_source(repo: Path, dest: Path, extras: tuple[str, ...] = SAFE_SOURCE_EXTRAS) -> list[str]:
    repo = repo.resolve()
    dest = dest.resolve()
    if dest.exists() and any(dest.iterdir()):
        raise BundleError(f"隔离目录必须为空: {dest}")
    dest.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []
    tracked = git_tracked_files(repo)
    wanted = list(tracked)
    for extra in extras:
        rel = _norm(extra)
        if rel not in wanted:
            wanted.append(rel)
    for relative in wanted:
        if is_forbidden_source_path(relative):
            continue
        src = repo / relative
        if not src.exists():
            if relative in extras:
                raise BundleError(f"显式白名单附加文件缺失: {relative}")
            continue
        _copy_file(src, dest / relative, repo)
        copied.append(relative)
    return copied


def _iter_files(root: Path) -> list[Path]:
    files: list[Path] = []
    if not os.path.exists(_fs_path(root)):
        raise BundleError(f"检查目标不存在: {root}")
    if _is_reparse(root):
        raise BundleError(f"检查目标是重解析点: {root}")
    for dirpath, dirnames, filenames in os.walk(_fs_path(root), followlinks=False):
        current = Path(_strip_fs_prefix(dirpath))
        if _is_reparse(current) and current.resolve() != root.resolve():
            raise BundleError(f"发现重解析目录: {current}")
        keep: list[str] = []
        for name in dirnames:
            child = current / name
            if _is_reparse(child):
                raise BundleError(f"发现重解析目录: {child}")
            keep.append(name)
        dirnames[:] = keep
        for name in filenames:
            path = current / name
            if _is_reparse(path):
                raise BundleError(f"发现重解析文件: {path}")
            files.append(path)
    return files


def scan_python_gateways(stage: Path) -> None:
    stage = stage.resolve()
    problems: list[str] = []
    for gateway in PYTHON_GATEWAYS:
        root = stage / "gateways" / gateway
        if not root.is_dir():
            problems.append(f"缺少 Python 网关目录: gateways/{gateway}")
            continue
        for path in _iter_files(root):
            relative = _norm(str(path.relative_to(stage)))
            if is_forbidden_bundle_path(relative) or is_forbidden_source_path(
                relative[len(f"gateways/{gateway}/") :],
            ):
                problems.append(relative)
    if problems:
        raise BundleError("Python 网关暂存含禁止项: " + ", ".join(problems[:20]))


def _flowmusic_template_problem(relative: str, payload: bytes, expected: bytes) -> str | None:
    rel = _norm(relative)
    if rel in {FLOWMUSIC_ENV_RELATIVE, FLOWMUSIC_ENV_EXAMPLE_RELATIVE}:
        try:
            validate_generated_flowmusic_template_bytes(payload, expected=expected)
        except BundleError:
            return "flowmusic-template:" + rel
    return None


def check_stage(stage: Path, *, require_release_files: bool = True) -> None:
    stage = stage.resolve()
    problems: list[str] = []
    expected_env: bytes | None = None
    for path in _iter_files(stage):
        relative = _norm(str(path.relative_to(stage)))
        if is_forbidden_bundle_path(relative):
            problems.append(relative)
            continue
        if relative in {FLOWMUSIC_ENV_RELATIVE, FLOWMUSIC_ENV_EXAMPLE_RELATIVE}:
            if expected_env is None:
                expected_env = expected_generated_flowmusic_env()
            problem = _flowmusic_template_problem(relative, path.read_bytes(), expected_env)
            if problem:
                problems.append(problem)
    if require_release_files:
        for relative in REQUIRED_STAGE_FILES:
            if not (stage / relative).is_file():
                problems.append("missing:" + relative)
        scan_python_gateways(stage)
    if problems:
        raise BundleError("暂存目录检查失败: " + ", ".join(problems[:30]))


def _sha256_stream(handle) -> str:
    digest = hashlib.sha256()
    while True:
        chunk = handle.read(1024 * 1024)
        if not chunk:
            break
        digest.update(chunk)
    return digest.hexdigest()


def _sha256_file(path: Path) -> str:
    with open(_fs_path(path), "rb") as handle:
        return _sha256_stream(handle)


def _zip_slash_name(name: str) -> str:
    return name.replace("\\", "/")


def _zip_collision_key(name: str) -> str:
    parts: list[str] = []
    for part in _zip_slash_name(name).split("/"):
        if part in {"", "."}:
            continue
        parts.append(part.rstrip(" .").casefold())
    return "/".join(parts)


def _unsafe_zip_name(name: str) -> str | None:
    if not name or "\x00" in name:
        return "empty"
    unified = _zip_slash_name(name)
    if unified.startswith("/") or unified.startswith("//"):
        return "absolute"
    if len(unified) >= 2 and unified[1] == ":":
        return "absolute"
    if name.startswith("\\\\") or unified.startswith("//"):
        return "unc"
    if any(part == ".." for part in unified.split("/")):
        return "dotdot"
    return None


def _zipinfo_is_dir(info: zipfile.ZipInfo) -> bool:
    return info.is_dir() or info.filename.endswith("/") or info.filename.endswith("\\")


def _zipinfo_is_link(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0xFFFF
    if stat.S_ISLNK(mode):
        return True
    # Windows reparse attribute in the high 16 bits is uncommon, but reject it.
    return bool(info.external_attr & 0x400)


def _stage_file_map(stage: Path) -> dict[str, Path]:
    mapping: dict[str, Path] = {}
    keys: dict[str, str] = {}
    problems: list[str] = []
    for path in _iter_files(stage):
        relative = _zip_slash_name(str(path.relative_to(stage)))
        key = _zip_collision_key(relative)
        if relative in mapping:
            problems.append("stage-duplicate:" + relative)
        elif key in keys:
            problems.append("stage-collision:" + relative)
        else:
            mapping[relative] = path
            keys[key] = relative
    if problems:
        raise BundleError("暂存目录路径冲突: " + ", ".join(problems[:30]))
    return mapping


def pack_zip(stage: Path, archive: Path) -> int:
    """先检查暂存目录，再写入同目录临时 ZIP，完整校验通过后原子发布。"""
    stage = stage.resolve()
    archive = Path(os.path.abspath(str(archive)))
    check_stage(stage, require_release_files=False)
    files = _stage_file_map(stage)
    archive.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=archive.name + ".",
        suffix=".tmp",
        dir=str(archive.parent),
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    published = False
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for relative, path in files.items():
                info = zipfile.ZipInfo(filename=relative)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                with open(_fs_path(path), "rb") as src, zf.open(info, "w") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
        check_zip(tmp_path, require_release_files=False, stage=stage)
        os.replace(_fs_path(tmp_path), _fs_path(archive))
        published = True
    finally:
        if not published and os.path.exists(_fs_path(tmp_path)):
            os.remove(_fs_path(tmp_path))
    return len(files)


def check_zip(
    archive: Path,
    *,
    require_release_files: bool = True,
    stage: Path | None = None,
) -> None:
    archive = Path(os.path.abspath(str(archive)))
    if not os.path.isfile(_fs_path(archive)):
        raise BundleError(f"成品 ZIP 不存在: {archive}")
    problems: list[str] = []
    zip_files: dict[str, zipfile.ZipInfo] = {}
    zip_hashes: dict[str, str] = {}
    zip_keys: dict[str, str] = {}
    seen_raw: dict[str, int] = {}
    expected_env: bytes | None = None
    try:
        with zipfile.ZipFile(archive) as zf:
            for info in zf.infolist():
                raw = getattr(info, "orig_filename", None) or info.filename
                unsafe = _unsafe_zip_name(raw)
                if unsafe:
                    problems.append(f"zip-unsafe:{unsafe}:{raw}")
                seen_raw[raw] = seen_raw.get(raw, 0) + 1
                if seen_raw[raw] > 1:
                    problems.append("zip-duplicate:" + raw)
                relative = _zip_slash_name(raw).rstrip("/")
                key = _zip_collision_key(raw)
                if key:
                    previous = zip_keys.get(key)
                    if previous is not None and previous != raw:
                        problems.append("zip-collision:" + raw)
                    elif previous is None:
                        zip_keys[key] = raw
                if info.flag_bits & 0x1:
                    problems.append("zip-encrypted:" + raw)
                if _zipinfo_is_link(info):
                    problems.append("zip-link:" + raw)
                if _zipinfo_is_dir(info):
                    continue
                if is_forbidden_bundle_path(relative or raw):
                    problems.append(relative or raw)
                digest = ""
                try:
                    with zf.open(info, "r") as handle:
                        digest = _sha256_stream(handle)
                except (zipfile.BadZipFile, RuntimeError, OSError):
                    problems.append("zip-corrupt:" + raw)
                if relative in {FLOWMUSIC_ENV_RELATIVE, FLOWMUSIC_ENV_EXAMPLE_RELATIVE}:
                    if expected_env is None:
                        expected_env = expected_generated_flowmusic_env()
                    try:
                        payload = zf.read(info)
                    except (zipfile.BadZipFile, RuntimeError, OSError):
                        payload = b""
                        problems.append("zip-corrupt:" + raw)
                    problem = _flowmusic_template_problem(relative, payload, expected_env)
                    if problem:
                        problems.append(problem)
                if relative and relative not in zip_files and seen_raw[raw] == 1:
                    zip_files[relative] = info
                    zip_hashes[relative] = digest
            if require_release_files:
                for relative in REQUIRED_STAGE_FILES:
                    if relative not in zip_files and _zip_collision_key(relative) not in zip_keys:
                        problems.append("missing:" + relative)
                for gateway, required in REQUIRED_PYTHON_FILES.items():
                    for item in required:
                        relative = f"gateways/{gateway}/{item}"
                        if relative not in zip_files and _zip_collision_key(relative) not in zip_keys:
                            problems.append("missing:" + relative)
            if stage is not None:
                stage = stage.resolve()
                stage_files = _stage_file_map(stage)
                stage_keys = {_zip_collision_key(name): name for name in stage_files}
                zip_key_map = {_zip_collision_key(name): name for name in zip_files}
                for relative, path in stage_files.items():
                    zip_name = relative if relative in zip_files else zip_key_map.get(_zip_collision_key(relative))
                    if not zip_name or zip_name not in zip_files:
                        problems.append("zip-missing:" + relative)
                        continue
                    stage_hash = _sha256_file(path)
                    zip_hash = zip_hashes.get(zip_name, "")
                    if not zip_hash or stage_hash != zip_hash:
                        problems.append("zip-hash:" + relative)
                for relative in zip_files:
                    if relative not in stage_files and _zip_collision_key(relative) not in stage_keys:
                        problems.append("zip-extra:" + relative)
    except zipfile.BadZipFile as exc:
        raise BundleError(f"成品 ZIP 损坏: {archive}") from exc
    if problems:
        raise BundleError("成品 ZIP 检查失败: " + ", ".join(problems[:30]))


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    stage_py = sub.add_parser("stage-python-gateways")
    stage_py.add_argument("--repo", required=True)
    stage_py.add_argument("--stage", required=True)

    stage_tracked = sub.add_parser("stage-tracked")
    stage_tracked.add_argument("--repo", required=True)
    stage_tracked.add_argument("--stage", required=True)
    stage_tracked.add_argument("--roots", nargs="+", default=list(TRACKED_STAGE_ROOTS))

    copy_src = sub.add_parser("copy-safe-source")
    copy_src.add_argument("--repo", required=True)
    copy_src.add_argument("--dest", required=True)
    copy_src.add_argument("--extra", action="append", default=[])

    check_stage_p = sub.add_parser("check-stage")
    check_stage_p.add_argument("--stage", required=True)
    check_stage_p.add_argument("--python-only", action="store_true")

    pack_zip_p = sub.add_parser("pack-zip")
    pack_zip_p.add_argument("--stage", required=True)
    pack_zip_p.add_argument("--zip", required=True)

    check_zip_p = sub.add_parser("check-zip")
    check_zip_p.add_argument("--zip", required=True)
    check_zip_p.add_argument("--stage", default="")
    check_zip_p.add_argument("--python-only", action="store_true")

    args = parser.parse_args(argv)
    try:
        if args.command == "stage-python-gateways":
            copied = stage_python_gateways(Path(args.repo), Path(args.stage))
            print(f"staged_python_files={len(copied)}")
        elif args.command == "stage-tracked":
            copied = stage_tracked_roots(Path(args.repo), Path(args.stage), tuple(args.roots))
            print(f"staged_tracked_files={len(copied)}")
        elif args.command == "copy-safe-source":
            extras = tuple(args.extra) if args.extra else SAFE_SOURCE_EXTRAS
            copied = copy_safe_source(Path(args.repo), Path(args.dest), extras)
            print(f"copied_safe_source_files={len(copied)}")
        elif args.command == "check-stage":
            if args.python_only:
                scan_python_gateways(Path(args.stage))
            else:
                check_stage(Path(args.stage))
            print("stage_check_ok")
        elif args.command == "pack-zip":
            packed = pack_zip(Path(args.stage), Path(args.zip))
            print(f"packed_files={packed}")
        elif args.command == "check-zip":
            stage = Path(args.stage) if str(args.stage or "").strip() else None
            check_zip(Path(args.zip), require_release_files=not args.python_only, stage=stage)
            print("zip_check_ok")
        else:
            raise BundleError(f"unknown command {args.command}")
    except BundleError as exc:
        print(f"BUNDLE_ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
