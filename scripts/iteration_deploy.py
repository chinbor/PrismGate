"""在托管 Windows 运行器验收候选包，成功后才切换独立候选目录的指针。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import zipfile

from tests.e2e import windows_archive


def check_entries(path):
    """在任何解压前拒绝 Windows 路径别名、越界、链接与异常体积。"""
    seen = set()
    total = 0
    with zipfile.ZipFile(path) as z:
        for entry in z.infolist():
            name = entry.orig_filename.replace("\\", "/").removesuffix("/")
            parts = name.split("/")
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if (mode not in (0, stat.S_IFREG, stat.S_IFDIR) or entry.external_attr & 0x400
                    or name.casefold() in seen or any(
                        not part or part.endswith((" ", ".")) or re.search(r'[<>:"|?*\x00-\x1f]', part)
                        or re.fullmatch(r"con|prn|aux|nul|(?:com|lpt)[0-9¹²³]",
                                        part.split(".")[0].rstrip(), re.I)
                        for part in parts)):
                raise ValueError("不安全或重复的压缩包路径")
            seen.add(name.casefold())
            total += entry.file_size
            if len(seen) > 150_000 or total > 8 * 1024**3:
                raise ValueError("候选包超出解压限制")
        if "prismgate.exe" not in seen:
            raise ValueError("缺少 PrismGate.exe")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def deploy(archive, sha256, root):
    if not re.fullmatch("[a-fA-F0-9]{64}", sha256):
        raise ValueError("无效 SHA256")
    sha256 = sha256.lower()
    root.mkdir(parents=True, exist_ok=True)
    current = root / "current.json"
    # 每次使用独立目录。即使启动或清理失败，旧版本的指针和压缩包也保持原样。
    with tempfile.TemporaryDirectory(prefix="candidate-", dir=root) as tmp:
        staged = Path(tmp) / "candidate.zip"
        shutil.copyfile(archive, staged)
        if digest(staged) != sha256:
            raise ValueError("SHA256 不匹配")
        check_entries(staged)
        windows_archive.verify(staged)
        windows_archive.first_boot(staged)
        if digest(staged) != sha256:
            raise ValueError("验收期间候选包发生变化")
        record = {"sha256": sha256, "archive": sha256 + ".zip", "health": "passed"}
        manifest = Path(tmp) / "current.json"
        manifest.write_text(json.dumps(record), encoding="utf-8")
        os.replace(staged, root / record["archive"])
        os.replace(manifest, current)
        return record


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--zip", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    if (sys.platform != "win32" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"):
        parser.error("仅允许在隔离的 GitHub 托管 Windows 运行器启动候选包")
    print(json.dumps(deploy(args.zip, args.sha256, args.root)))


if __name__ == "__main__":
    main()
