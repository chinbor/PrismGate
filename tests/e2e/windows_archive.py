"""Verify the actual Windows workflow archive before uploading it."""
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import zipfile

from scripts.windows_portable_bundle import (
    FLOWMUSIC_ENV_EXAMPLE_RELATIVE,
    FLOWMUSIC_ENV_RELATIVE,
    MCP_IMPORT_FILES,
    BundleError,
    expected_generated_flowmusic_env,
    validate_generated_flowmusic_template_bytes,
)


def _slash_name(name: str) -> str:
    return name.replace("\\", "/")


def _collision_key(name: str) -> str:
    parts: list[str] = []
    for part in _slash_name(name).split("/"):
        if part in {"", "."}:
            continue
        parts.append(part.rstrip(" .").casefold())
    return "/".join(parts)


def _unsafe_zip_name(name: str) -> str | None:
    if not name or "\x00" in name:
        return "empty"
    if "\\" in name:
        return "backslash"
    unified = _slash_name(name)
    if unified.startswith("/") or unified.startswith("//"):
        return "absolute"
    if len(unified) >= 2 and unified[1] == ":":
        return "absolute"
    if name.startswith("\\\\") or unified.startswith("//"):
        return "unc"
    if any(part in {".", ".."} for part in unified.split("/")):
        return "dot"
    return None


def _is_env_member(name: str) -> bool:
    unified = _slash_name(name).rstrip("/")
    if not unified:
        return False
    return unified.split("/")[-1].lower() == ".env"


def inspect_archive_members(archive: zipfile.ZipFile) -> None:
    """Reject runtime secrets, path anomalies, and non-template FlowMusic env files."""
    expected = expected_generated_flowmusic_env()
    seen_raw: dict[str, int] = {}
    seen_keys: dict[str, str] = {}
    found_env = False
    found_example = False
    found_mcp = {relative: False for relative in MCP_IMPORT_FILES}
    for info in archive.infolist():
        raw = getattr(info, "orig_filename", None) or info.filename
        unsafe = _unsafe_zip_name(raw)
        if unsafe:
            raise ValueError("Unexpected archive path")
        seen_raw[raw] = seen_raw.get(raw, 0) + 1
        if seen_raw[raw] > 1:
            raise ValueError("Duplicate archive path")
        unified = _slash_name(raw).rstrip("/")
        key = _collision_key(raw)
        if key:
            previous = seen_keys.get(key)
            if previous is not None and previous != raw:
                raise ValueError("Colliding archive path")
            seen_keys[key] = raw
        if info.is_dir() or raw.endswith("/") or raw.endswith("\\"):
            continue
        if unified in found_mcp:
            found_mcp[unified] = True
        lower = unified.lower()
        if _is_env_member(unified):
            if unified != FLOWMUSIC_ENV_RELATIVE:
                raise ValueError("Unexpected runtime data in Windows archive")
            try:
                validate_generated_flowmusic_template_bytes(archive.read(info), expected=expected)
            except BundleError:
                raise ValueError("FlowMusic2API env template mismatch") from None
            found_env = True
            continue
        if unified == FLOWMUSIC_ENV_EXAMPLE_RELATIVE:
            try:
                validate_generated_flowmusic_template_bytes(archive.read(info), expected=expected)
            except BundleError:
                raise ValueError("FlowMusic2API env template mismatch") from None
            found_example = True
            continue
        if lower.endswith((".db", ".db-wal", ".db-shm", ".sqlite", ".sqlite3", ".key")):
            raise ValueError("Unexpected runtime data in Windows archive")
    missing_mcp = [name for name, present in found_mcp.items() if not present]
    if missing_mcp:
        raise ValueError("Windows archive missing MCP import files")
    if not found_env or not found_example:
        raise ValueError("Windows archive missing FlowMusic2API env template")


def verify(path):
    with zipfile.ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError("Windows ZIP CRC failure")
        names = {i.filename.replace("\\", "/").lower(): i for i in archive.infolist()}
        extension = Path(__file__).resolve().parents[2] / "gateways/muse2api/extension"
        for relative in ("manifest.json", "popup.js", "popup.html", "_locales/en/messages.json",
                         "_locales/zh_CN/messages.json"):
            entry = names["gateways/muse2api/extension/" + relative.lower()]
            if archive.read(entry) != (extension / relative).read_bytes():
                raise ValueError(f"Muse extension differs from checkout: {relative}")
        print("PASS Muse extension", json.loads((extension / "manifest.json").read_bytes())["version"])
        for name in ("PrismGate.exe", "runtime/python/python.exe",
                     "gateways/AIStudio2API/aistudio2api.exe", "gateways/Gemini2API/gemini-web2api.exe",
                     "gateways/FlowMusic2API/flowmusic2api.exe", "gateways/Grok2API/grok2api.exe"):
            with archive.open(names[name.lower()]) as stream:
                if stream.read(2) != b"MZ":
                    raise ValueError(f"Invalid executable: {name}")
        inspect_archive_members(archive)
    print("PASS Windows ZIP integrity, executables and runtime data checks")


def first_boot(path):
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise RuntimeError("Requires an isolated GitHub-hosted runner")
    with socket.socket() as check:
        check.bind(("127.0.0.1", 18999))
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        root = Path(directory)
        with zipfile.ZipFile(path) as archive:
            archive.extractall(root)
        (root / "data").mkdir(exist_ok=True)
        (root / "data/settings.json").write_text(json.dumps({
            "watchdog_enabled": False, "notify_enabled": False, "require_v1_auth": True,
        }), encoding="utf-8")
        proc = subprocess.Popen([str(root / "PrismGate.exe"), "--no-window"], cwd=root)
        try:
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline and proc.poll() is None:
                conn = http.client.HTTPConnection("127.0.0.1", 18999, timeout=3)
                try:
                    conn.request("GET", "/")
                    response = conn.getresponse()
                    if response.status == 200 and b"PrismGate" in response.read():
                        time.sleep(3)
                        if proc.poll() is None:
                            print("PASS extracted PrismGate.exe --no-window on loopback")
                            return
                except OSError:
                    pass
                finally:
                    conn.close()
                time.sleep(1)
            raise RuntimeError("Extracted Windows application failed to start")
        finally:
            if proc.poll() is None:
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], check=True)
            proc.wait(timeout=15)
            time.sleep(1.0)


if __name__ == "__main__":
    verify(sys.argv[1])
    if "--first-boot" in sys.argv:
        first_boot(sys.argv[1])
