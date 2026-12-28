"""Offline unittest coverage for >20s Chinese speech segmentation and stitch status."""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class ChineseSpeechSegmentationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._home = tempfile.TemporaryDirectory(prefix="m2a-zh-seg-")
        os.environ.update(
            MUSE2API_HOME=cls._home.name,
            MUSE2API_PROFILE_ROOT=cls._home.name,
            MUSE2API_KEY="fixture-only",
        )
        cls.app = _load("muse_app_zh_seg", ROOT / "app.py")
        cls.engine = _load("muse_engine_zh_seg", ROOT / "engine.py")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._home.cleanup()

    def test_prompt_and_engine_status(self) -> None:
        V = self.app.VideoRequest
        built = self.app.build_video_prompt(V(
            prompt='[镜头1｜0-5s] {品牌女声画外音用中文说：“下午茶怕买到放久发硬的糕点。”}',
            duration=30, aspect_ratio="9:16",
        ))
        self.assertIn("长视频中文语音防乱码强制分段规范", built)
        self.assertIn("15s+15s", built)
        pending = "第 1 段已生成，正在继续生成第 2 段并用 ffmpeg 无缝拼接，完成后直接发给你。"
        self.assertTrue(self.engine.MuseEngine._media_progress_pending(pending))
        self.assertFalse(self.engine.MuseEngine._media_completion_claim(pending))

    def test_real_ffmpeg_stitches_synthetic_segments(self) -> None:
        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
        self.assertTrue(ffmpeg, "PATH 中需要 ffmpeg 才能验证分段拼接")
        self.assertTrue(ffprobe, "PATH 中需要 ffprobe 才能读取合成成片时长")
        with tempfile.TemporaryDirectory(prefix="m2a-ffmpeg-stitch-") as tmp:
            work = Path(tmp)
            parts = []
            for idx, seconds in enumerate((12, 13), start=1):
                clip = work / f"part{idx}.mp4"
                subprocess.run(
                    [ffmpeg, "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
                     "-f", "lavfi", "-i", f"testsrc2=size=320x240:rate=24",
                     "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
                     "-t", str(seconds), "-c:v", "libx264", "-threads", "1",
                     "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(clip)],
                    check=True,
                )
                parts.append(clip)
            listing = work / "concat.txt"
            listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in parts), encoding="utf-8")
            output = work / "stitched.mp4"
            subprocess.run(
                [ffmpeg, "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "concat", "-safe", "0", "-i", str(listing),
                 "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(output)],
                check=True,
            )
            probe = subprocess.run(
                [ffprobe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", str(output)],
                check=True, capture_output=True, text=True,
            )
            duration = float(probe.stdout.strip())
            self.assertGreaterEqual(duration, 24.5)
            self.assertLessEqual(duration, 25.6)
            self.assertGreater(output.stat().st_size, 1000)


if __name__ == "__main__":
    unittest.main()
