# -*- coding: utf-8 -*-
"""隔离端到端：合成素材 + 真实 FFmpeg 拼接，并拉起临时 Muse2API 校验健康检查与扩展包。

不触碰在线 18610 实例、真实账号、浏览器资料或付费上游。本机请求直连 127.0.0.1。
"""
from __future__ import annotations

import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from http.client import HTTPConnection
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener


REPO_ROOT = Path(__file__).resolve().parents[2]
MUSE_ROOT = REPO_ROOT / "gateways" / "muse2api"
MUSE_PY = MUSE_ROOT / ".venv" / "Scripts" / "python.exe"
FALLBACK_PY = REPO_ROOT / ".venv" / "Scripts" / "python.exe"


def _unused_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _direct_get(host: str, port: int, path: str, headers: dict[str, str] | None = None, timeout: float = 8.0):
    conn = HTTPConnection(host, port, timeout=timeout)
    try:
        conn.request("GET", path, headers=headers or {})
        resp = conn.getresponse()
        body = resp.read()
        return resp.status, body
    finally:
        conn.close()


def _which(name: str) -> str | None:
    from shutil import which
    return which(name)


class Muse2ApiFfmpegStitchE2E(unittest.TestCase):
    def test_synthetic_ffmpeg_concat_and_thumbnail(self) -> None:
        ffmpeg = _which("ffmpeg")
        ffprobe = _which("ffprobe")
        self.assertTrue(ffmpeg, "未找到 ffmpeg，无法做真实拼接验收")
        self.assertTrue(ffprobe, "未找到 ffprobe，无法读取合成成片时长")
        with tempfile.TemporaryDirectory(prefix="muse-e2e-ffmpeg-") as tmp:
            work = Path(tmp)
            media = work / "media"
            cache = work / "thumbnails"
            media.mkdir()
            clips = []
            for idx, seconds in enumerate((10, 15), start=1):
                clip = work / f"seg{idx}.mp4"
                subprocess.run(
                    [ffmpeg, "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
                     "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
                     "-f", "lavfi", "-i", "sine=frequency=523:sample_rate=44100",
                     "-t", str(seconds), "-c:v", "libx264", "-threads", "1",
                     "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(clip)],
                    check=True,
                )
                clips.append(clip)
            listing = work / "concat.txt"
            listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in clips), encoding="utf-8")
            stitched = media / "stitched-25s.mp4"
            subprocess.run(
                [ffmpeg, "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "concat", "-safe", "0", "-i", str(listing),
                 "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(stitched)],
                check=True,
            )
            probe = subprocess.run(
                [ffprobe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", str(stitched)],
                check=True, capture_output=True, text=True,
            )
            duration = float(probe.stdout.strip())
            self.assertGreaterEqual(duration, 24.5)
            self.assertLessEqual(duration, 25.6)
            python = str(MUSE_PY if MUSE_PY.is_file() else FALLBACK_PY)
            thumb_script = (
                "import sys\n"
                "from pathlib import Path\n"
                "sys.path.insert(0, sys.argv[1])\n"
                "import thumbnails\n"
                "thumb = thumbnails.video_thumbnail(sys.argv[2], sys.argv[3], sys.argv[4])\n"
                "data = Path(thumb).read_bytes()\n"
                "assert data.startswith(b'\\xff\\xd8') and len(data) > 100\n"
                "print(thumb)\n"
            )
            proc = subprocess.run(
                [python, "-c", thumb_script, str(MUSE_ROOT), str(media), str(cache), stitched.name],
                cwd=str(MUSE_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=40,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            thumb = Path(proc.stdout.strip().splitlines()[-1])
            self.assertTrue(thumb.is_file())
            self.assertTrue(thumb.read_bytes().startswith(b"\xff\xd8"))

    def test_isolated_muse_http_health_and_extension_zip(self) -> None:
        python = str(MUSE_PY if MUSE_PY.is_file() else FALLBACK_PY)
        self.assertTrue(Path(python).is_file(), "缺少可用于启动临时 Muse2API 的 Python")
        port = _unused_port()
        with tempfile.TemporaryDirectory(prefix="muse-e2e-http-") as home:
            env = os.environ.copy()
            env.update({
                "MUSE2API_HOME": home,
                "MUSE2API_PROFILE_ROOT": home,
                "MUSE2API_KEY": "fixture-e2e-only",
                "MUSE2API_HOST": "127.0.0.1",
                "MUSE2API_PORT": str(port),
                "MUSE2API_PUBLIC_BASE": f"http://127.0.0.1:{port}",
                "PYTHONUTF8": "1",
            })
            proc = subprocess.Popen(
                [python, "-m", "uvicorn", "app:app", "--app-dir", str(MUSE_ROOT),
                 "--host", "127.0.0.1", "--port", str(port)],
                cwd=str(MUSE_ROOT),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.time() + 25
                last_error = None
                while time.time() < deadline:
                    if proc.poll() is not None:
                        self.fail(f"临时 Muse2API 提前退出，exit={proc.returncode}")
                    try:
                        status, body = _direct_get("127.0.0.1", port, "/healthz")
                        if status == 200:
                            payload = json.loads(body.decode("utf-8"))
                            self.assertEqual(payload.get("status"), "ok")
                            break
                    except OSError as exc:
                        last_error = exc
                        time.sleep(0.3)
                else:
                    self.fail(f"临时 Muse2API /healthz 超时: {last_error}")

                status, body = _direct_get("127.0.0.1", port, "/admin/extension")
                self.assertEqual(status, 200)
                with zipfile.ZipFile(io.BytesIO(body)) as archive:
                    manifest = json.loads(archive.read("muse2api-extension/manifest.json"))
                source_manifest = json.loads((MUSE_ROOT / "extension" / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest.get("version"), source_manifest.get("version"))

                opener = build_opener(ProxyHandler({}))
                req = Request(f"http://127.0.0.1:{port}/v1/models")
                req.add_header("Authorization", "Bearer fixture-e2e-only")
                with opener.open(req, timeout=8) as resp:
                    models = json.loads(resp.read().decode("utf-8"))
                ids = {item["id"] for item in models.get("data") or []}
                self.assertIn("muse-video-2.0", ids)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
