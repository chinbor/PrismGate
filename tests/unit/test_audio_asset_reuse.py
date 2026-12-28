# -*- coding: utf-8 -*-
"""本机参考音频短引用的受控复用。临时库 + 合成音频 + 假执行层。"""
from __future__ import annotations

import base64
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, asset_store, colab_voice_clone, model_health, task_history, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

# 最小可识别合成音频：RIFF/WAVE、ID3、OggS、fLaC。
WAV_BYTES = b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"fmt " + b"\x00" * 24
MP3_BYTES = b"ID3" + b"\x03\x00\x00\x00\x00\x00\x00" + b"\xff\xfb" + b"\x00" * 16
OGG_BYTES = b"OggS" + b"\x00" * 28
FLAC_BYTES = b"fLaC" + b"\x00" * 28
PNG_BYTES = b"\x89PNG\r\n\x1a\nREUSE-IMAGE"
PNG_DATA = "data:image/png;base64," + base64.b64encode(PNG_BYTES).decode("ascii")
WAV_DATA = "data:audio/wav;base64," + base64.b64encode(WAV_BYTES).decode("ascii")
EXTERNAL_AUDIO = "https://cdn.example.com/refs/voice.wav"


def _data_url(mime: str, raw: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


class _FakeColabClient:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.wav_bytes = b"RIFF" + b"WAVEfmt " + b"\x01" * 256

    def run_script(self, script_code: str, gpu: str = "", timeout: float = 180.0, email: str = "", **_kwargs):
        self.calls.append({"script": script_code, "gpu": gpu, "timeout": timeout, "email": email})
        b64 = base64.b64encode(self.wav_bytes).decode("ascii")
        return {
            "ok": True,
            "output": f"{colab_voice_clone._MARKER_START}{b64}{colab_voice_clone._MARKER_END}",
        }


class AudioAssetReuseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = str(self.tmp / "v1-tasks.db")
        self.assets_dir = self.tmp / "assets"
        self.health_patch = patch.object(model_health, "PATH", str(self.tmp / "health.json"))
        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", self.db_path)
        self.health_patch.start()
        self.db_patch.start()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        v1_gateway._QUEUE = TaskQueue(2)
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.observe_patch.start()
        self.upstream_audio: list[str] = []
        self.upstream_images: list[list[str]] = []
        self.commercial_calls = 0

        def _fake_colab(kind, model, params):
            self.upstream_audio.append(str(params.get("reference_audio") or ""))
            self.upstream_images.append(list(params.get("images") or []))
            if kind == "video":
                return {"ok": True, "videos": ["data:video/mp4;base64,AAAA"], "images": [], "audios": []}
            out = b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"fmt " + b"\x11" * 24
            return {"ok": True, "audios": [_data_url("audio/wav", out)], "images": [], "videos": []}

        def _fake_execute(*_a, **_k):
            self.commercial_calls += 1
            return {"ok": True, "audios": [WAV_DATA], "images": [], "videos": []}

        self.colab_patch = patch.object(v1_gateway.colab_studio, "execute_colab_task", side_effect=_fake_colab)
        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_fake_execute)
        self.colab_patch.start()
        self.exec_patch.start()
        v1_gateway._init_task_db()
        self.sub = api_keys.create_key(self.db_path, name="studio-a", client_id="studio")
        self.principal = api_keys.principal_for_subkey(self.sub["id"])
        self.other = api_keys.create_key(self.db_path, name="studio-b", client_id="other")
        self.other_principal = api_keys.principal_for_subkey(self.other["id"])
        self.fake_clone = _FakeColabClient()
        colab_voice_clone.set_colab_client(self.fake_clone)

    def tearDown(self) -> None:
        self._drain()
        colab_voice_clone.set_colab_client(None)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.exec_patch.stop()
        self.colab_patch.stop()
        self.observe_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [t for t in v1_gateway._TASKS.values() if t.get("status") in ("queued", "processing")]
            if not active:
                return
            time.sleep(0.03)

    def _save_audio(self, principal: str, *, kind: str = "audio", mime: str = "audio/wav", raw: bytes = WAV_BYTES) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            _data_url(mime, raw),
            kind=kind,
            task_id="src-audio",
            service="colab",
            model="colab/stem-split",
            owner_principal=principal,
        )

    def _ref(self, asset_id: str) -> str:
        return f"/v1/assets/{asset_id}"

    def _create(self, payload: dict, *, principal: str, key: str = "", kind: str = "audio"):
        return v1_gateway.create_task(
            kind,
            payload,
            [{"id": "muse2api", "name": "muse2api", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client="studio",
            principal=principal,
        )

    def _wait_done(self, task_id: str) -> dict:
        deadline = time.time() + 4
        task = {}
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                task = dict(v1_gateway._TASKS.get(task_id) or {})
            if task.get("status") in ("succeeded", "failed"):
                return task
            time.sleep(0.03)
        return task

    def _assert_task_rejected(self, created: dict, asset_id: str = "") -> None:
        self.assertEqual(created["status"], 400, created)
        dumped = json.dumps(created, ensure_ascii=False)
        self.assertIn("重新选择素材", dumped)
        self.assertNotIn("data:audio", dumped)
        self.assertNotIn(base64.b64encode(WAV_BYTES).decode("ascii"), dumped)
        if asset_id:
            self.assertNotIn(asset_id, dumped)
        self.assertEqual(self.upstream_audio, [])
        self.assertEqual(self.commercial_calls, 0)
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

    def test_stem_split_same_principal_expands_in_memory_only(self) -> None:
        saved = self._save_audio(self.principal)
        created = self._create(
            {"model": "colab/stem-split", "prompt": "split", "reference_audio": self._ref(saved["id"])},
            principal=self.principal,
            key="audio-reuse-1",
        )
        self.assertEqual(created["status"], 200, created)
        task = self._wait_done(created["body"]["id"])
        self.assertEqual(task.get("status"), "succeeded", task)
        self.assertEqual(self.upstream_audio, [WAV_DATA])
        stored = v1_task_store.get_task_by_id(self.db_path, created["body"]["id"])
        snap = json.dumps(stored.get("request_snapshot") or {}, ensure_ascii=False)
        self.assertNotIn("data:audio", snap)
        self.assertNotIn(base64.b64encode(WAV_BYTES).decode("ascii"), snap)
        public = json.dumps(v1_gateway.get_task(created["body"]["id"], "audio"), ensure_ascii=False)
        self.assertNotIn(self._ref(saved["id"]), public)

    def test_talking_models_reuse_audio_when_portrait_is_data_url(self) -> None:
        saved = self._save_audio(self.principal)
        for model in ("colab/talking-sonic", "colab/talking-minimax-h3"):
            self.upstream_audio.clear()
            self.upstream_images.clear()
            created = self._create(
                {
                    "model": model,
                    "prompt": "talk",
                    "images": [PNG_DATA],
                    "reference_audio": self._ref(saved["id"]),
                },
                principal=self.principal,
                kind="video",
            )
            self.assertEqual(created["status"], 200, created)
            task = self._wait_done(created["body"]["id"])
            self.assertEqual(task.get("status"), "succeeded", task)
            self.assertEqual(self.upstream_audio, [WAV_DATA])
            self.assertEqual(self.upstream_images, [[PNG_DATA]])

    def test_voice_clone_speech_reuses_canonical_audio(self) -> None:
        saved = self._save_audio(self.principal)
        res = v1_gateway.audio_speech(
            {
                "model": "colab/voice-clone",
                "input": "你好",
                "reference_audio": self._ref(saved["id"]),
            },
            [],
            lambda _sid: "",
            principal=self.principal,
        )
        self.assertEqual(res["status"], 200, res)
        self.assertEqual(len(self.fake_clone.calls), 1)
        self.assertIn(base64.b64encode(WAV_BYTES).decode("ascii"), self.fake_clone.calls[0]["script"])

    def test_supported_formats_are_accepted_and_mismatch_is_rejected(self) -> None:
        cases = (
            ("audio/mpeg", MP3_BYTES, "data:audio/mpeg;base64," + base64.b64encode(MP3_BYTES).decode("ascii")),
            ("audio/ogg", OGG_BYTES, "data:audio/ogg;base64," + base64.b64encode(OGG_BYTES).decode("ascii")),
            ("audio/flac", FLAC_BYTES, "data:audio/flac;base64," + base64.b64encode(FLAC_BYTES).decode("ascii")),
        )
        for mime, raw, expected in cases:
            saved = self._save_audio(self.principal, mime=mime, raw=raw)
            loaded = asset_store.load_reusable_audio(
                self.assets_dir, self.db_path, saved["id"], self.principal, max_bytes=1024
            )
            self.assertTrue(loaded.get("ok"), loaded)
            self.assertEqual(loaded.get("mime_type"), mime)
            created = self._create(
                {"model": "colab/stem-split", "prompt": mime, "reference_audio": self._ref(saved["id"])},
                principal=self.principal,
            )
            self.assertEqual(created["status"], 200, created)
            self._wait_done(created["body"]["id"])
            self.assertEqual(self.upstream_audio[-1], expected)

        mismatched = self._save_audio(self.principal, mime="audio/wav", raw=MP3_BYTES)
        before_calls = list(self.upstream_audio)
        bad = self._create(
            {"model": "colab/stem-split", "prompt": "mismatch", "reference_audio": self._ref(mismatched["id"])},
            principal=self.principal,
        )
        self.assertEqual(bad["status"], 400, bad)
        dumped = json.dumps(bad, ensure_ascii=False)
        self.assertIn("重新选择素材", dumped)
        self.assertNotIn(mismatched["id"], dumped)
        self.assertEqual(self.upstream_audio, before_calls)

    def test_rejects_cross_principal_alias_commercial_and_local_image_on_talking(self) -> None:
        owned = self._save_audio(self.principal)
        other = self._create(
            {"model": "colab/stem-split", "prompt": "cross", "reference_audio": self._ref(owned["id"])},
            principal=self.other_principal,
        )
        self._assert_task_rejected(other, owned["id"])

        anon = self._create(
            {"model": "colab/stem-split", "prompt": "anon", "reference_audio": self._ref(owned["id"])},
            principal=api_keys.principal_for_anonymous(),
        )
        self._assert_task_rejected(anon, owned["id"])

        expired = self._save_audio(self.principal)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE generated_assets SET expires_at=? WHERE id=?",
                (time.time() - 5, expired["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        expired_res = self._create(
            {"model": "colab/stem-split", "prompt": "expired", "reference_audio": self._ref(expired["id"])},
            principal=self.principal,
        )
        self._assert_task_rejected(expired_res, expired["id"])

        missing = self._save_audio(self.principal)
        (self.assets_dir / missing["file_name"]).unlink()
        missing_res = self._create(
            {"model": "colab/stem-split", "prompt": "missing", "reference_audio": self._ref(missing["id"])},
            principal=self.principal,
        )
        self._assert_task_rejected(missing_res, missing["id"])

        alias = self._create(
            {"model": "auto/tts-best", "prompt": "alias", "reference_audio": self._ref(owned["id"])},
            principal=self.principal,
        )
        self._assert_task_rejected(alias, owned["id"])

        with patch.object(
            v1_gateway,
            "resolve_model_candidates",
            return_value=[("muse2api", "muse-video", {"category": "video", "protocols": ["openai_videos"]})],
        ):
            commercial = self._create(
                {"model": "muse-video", "prompt": "muse", "reference_audio": self._ref(owned["id"])},
                principal=self.principal,
                kind="video",
            )
        self._assert_task_rejected(commercial, owned["id"])

        image = asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            PNG_DATA,
            kind="image",
            task_id="img",
            service="s",
            model="m",
            owner_principal=self.principal,
        )
        talking_local_image = self._create(
            {
                "model": "colab/talking-sonic",
                "prompt": "talk",
                "images": [self._ref(image["id"])],
                "reference_audio": self._ref(owned["id"]),
            },
            principal=self.principal,
            kind="video",
        )
        self._assert_task_rejected(talking_local_image, owned["id"])

        speech_alias = v1_gateway.audio_speech(
            {"model": "auto/voice-clone", "input": "hi", "reference_audio": self._ref(owned["id"])},
            [],
            lambda _sid: "",
            principal=self.principal,
        )
        self.assertEqual(speech_alias["status"], 400, speech_alias)
        self.assertEqual(self.fake_clone.calls, [])

        speech_other = v1_gateway.audio_speech(
            {"model": "colab/voice-clone", "input": "hi", "reference_audio": self._ref(owned["id"])},
            [],
            lambda _sid: "",
            principal=self.other_principal,
        )
        self.assertEqual(speech_other["status"], 400, speech_other)
        self.assertNotIn(owned["id"], json.dumps(speech_other, ensure_ascii=False))
        self.assertEqual(self.fake_clone.calls, [])

    def test_noncanonical_limits_and_non_audio_assets_are_rejected(self) -> None:
        saved = self._save_audio(self.principal)
        for ref in (
            f"http://127.0.0.1:18999/v1/assets/{saved['id']}",
            f"/api/v1-gateway/assets/{saved['id']}",
            f"/v1/assets/{saved['id']}?download=1",
        ):
            created = self._create(
                {"model": "colab/stem-split", "prompt": "blocked", "reference_audio": ref},
                principal=self.principal,
            )
            self.assertEqual(created["status"], 400, created)
            self.assertNotIn(saved["id"], json.dumps(created, ensure_ascii=False))
        self.assertEqual(self.upstream_audio, [])

        image_as_audio = asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            PNG_DATA,
            kind="image",
            task_id="img",
            service="s",
            model="m",
            owner_principal=self.principal,
        )
        wrong_kind = self._create(
            {"model": "colab/stem-split", "prompt": "img", "reference_audio": self._ref(image_as_audio["id"])},
            principal=self.principal,
        )
        self._assert_task_rejected(wrong_kind, image_as_audio["id"])

        with patch.dict(v1_gateway._AUDIO_REUSE_TASK_LIMITS, {("audio", "colab/stem-split"): 8}):
            too_big = self._create(
                {"model": "colab/stem-split", "prompt": "size", "reference_audio": self._ref(saved["id"])},
                principal=self.principal,
            )
        self._assert_task_rejected(too_big, saved["id"])

    def test_reject_does_not_occupy_idempotency_key_and_external_calls_still_work(self) -> None:
        owned = self._save_audio(self.principal)
        rejected = self._create(
            {"model": "colab/stem-split", "prompt": "reuse-key", "reference_audio": self._ref(owned["id"])},
            principal=self.other_principal,
            key="same-key",
        )
        self._assert_task_rejected(rejected, owned["id"])
        accepted = self._create(
            {"model": "colab/stem-split", "prompt": "reuse-key", "reference_audio": self._ref(owned["id"])},
            principal=self.principal,
            key="same-key",
        )
        self.assertEqual(accepted["status"], 200, accepted)
        self._wait_done(accepted["body"]["id"])
        self.assertEqual(self.upstream_audio, [WAV_DATA])

        self.upstream_audio.clear()
        external = self._create(
            {"model": "colab/stem-split", "prompt": "ext", "reference_audio": EXTERNAL_AUDIO},
            principal=self.principal,
        )
        self.assertEqual(external["status"], 200, external)
        self._wait_done(external["body"]["id"])
        self.assertEqual(self.upstream_audio, [EXTERNAL_AUDIO])

        data_ok = self._create(
            {"model": "colab/stem-split", "prompt": "data", "reference_audio": WAV_DATA},
            principal=self.principal,
        )
        self.assertEqual(data_ok["status"], 200, data_ok)
        self._wait_done(data_ok["body"]["id"])
        self.assertEqual(self.upstream_audio[-1], WAV_DATA)

        speech_data = v1_gateway.audio_speech(
            {"model": "colab/voice-clone", "input": "hi", "reference_audio": WAV_DATA},
            [],
            lambda _sid: "",
        )
        self.assertEqual(speech_data["status"], 200, speech_data)

    def test_catalog_distinguishes_output_audio_from_reference_input(self) -> None:
        commercial = v1_gateway.model_catalog.classify_model_meta("flowmusic2api", "lyria-4")
        self.assertTrue(commercial["supported_params"]["supports_audio"])
        self.assertFalse(commercial["supported_params"]["supports_reference_audio"])
        models = {item["id"]: item for item in v1_gateway.colab_studio.list_virtual_models()}
        self.assertTrue(models["colab/stem-split"]["supported_params"].get("supports_reference_audio"))
        self.assertTrue(models["colab/voice-clone"]["supported_params"].get("supports_reference_audio"))
        self.assertTrue(models["colab/talking-sonic"]["supported_params"].get("supports_reference_audio"))
        self.assertTrue(models["colab/talking-minimax-h3"]["supported_params"].get("supports_reference_audio"))
        self.assertFalse(models["colab/kokoro-tts"]["supported_params"].get("supports_reference_audio"))
        self.assertFalse(models["colab/music-acestep"]["supported_params"].get("reference_audio"))


if __name__ == "__main__":
    unittest.main()
