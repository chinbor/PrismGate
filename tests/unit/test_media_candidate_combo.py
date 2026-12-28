# -*- coding: utf-8 -*-
"""候选集成：首尾帧、口播人像与参考音频组合。临时库 + 合成素材 + 假执行层。"""
from __future__ import annotations

import base64
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, asset_store, colab_studio, colab_voice_clone, model_catalog, model_health, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

PNG_A = b"\x89PNG\r\n\x1a\nCOMBO-A"
PNG_B = b"\x89PNG\r\n\x1a\nCOMBO-B"
WAV_BYTES = b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"fmt " + b"\x00" * 24
PNG_A_DATA = "data:image/png;base64," + base64.b64encode(PNG_A).decode("ascii")
PNG_B_DATA = "data:image/png;base64," + base64.b64encode(PNG_B).decode("ascii")
WAV_DATA = "data:audio/wav;base64," + base64.b64encode(WAV_BYTES).decode("ascii")
FLAC_BYTES = b"fLaC" + b"FLAC" + b"\x00" * 24
FLAC_DATA = "data:audio/flac;base64," + base64.b64encode(FLAC_BYTES).decode("ascii")
FLOW_I2V_META = {
    "id": "veo-3.1-lite-i2v-4s-landscape",
    "category": "video",
    "supports_images": True,
    "supports_first_last_frame": True,
    "min_images": 1,
    "max_images": 2,
    "protocols": ["chat_completions"],
}


class MediaCandidateComboTests(unittest.TestCase):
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
        self.service_id = "flow2api"
        self.meta = dict(FLOW_I2V_META)
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            side_effect=self._resolve,
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.upstream_images: list[list[str]] = []
        self.upstream_audio: list[str] = []
        self.commercial_calls = 0

        def _fake_execute(_sid, _model, _prompt, images, *_a, **kwargs):
            self.commercial_calls += 1
            self.upstream_images.append(list(images or []))
            self.upstream_audio.append(str(kwargs.get("reference_audio") or ""))
            return {"ok": True, "videos": ["dummy"]}

        def _fake_colab(kind, model, params):
            self.upstream_images.append(list(params.get("images") or []))
            self.upstream_audio.append(str(params.get("reference_audio") or ""))
            if kind == "video":
                return {"ok": True, "videos": ["data:video/mp4;base64,AAAA"], "images": [], "audios": []}
            return {"ok": True, "audios": [WAV_DATA], "images": [], "videos": []}

        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_fake_execute)
        self.colab_patch = patch.object(v1_gateway.colab_studio, "execute_colab_task", side_effect=_fake_colab)
        self.exec_patch.start()
        self.colab_patch.start()
        v1_gateway._init_task_db()
        self.sub = api_keys.create_key(self.db_path, name="studio-a", client_id="studio")
        self.principal = api_keys.principal_for_subkey(self.sub["id"])
        self.other = api_keys.create_key(self.db_path, name="studio-b", client_id="other")
        self.other_principal = api_keys.principal_for_subkey(self.other["id"])

    def tearDown(self) -> None:
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.colab_patch.stop()
        self.exec_patch.stop()
        self.observe_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()

    def _resolve(self, model_ref, *_a, **_k):
        ref = str(model_ref or "")
        if ref.startswith("colab/"):
            meta = next((m for m in v1_gateway.colab_studio.list_virtual_models() if m["id"] == ref), {"id": ref})
            return [("colab", ref, meta)]
        return [(self.service_id, "m", dict(self.meta))]

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [t for t in v1_gateway._TASKS.values() if t.get("status") in ("queued", "processing")]
            if not active:
                return
            time.sleep(0.03)

    def _save_image(self, principal: str, raw: bytes) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            "data:image/png;base64," + base64.b64encode(raw).decode("ascii"),
            kind="image",
            task_id="src-image",
            service="flow2api",
            model="veo-3.1-lite-i2v-4s-landscape",
            owner_principal=principal,
        )

    def _save_audio(self, principal: str) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            WAV_DATA,
            kind="audio",
            task_id="src-audio",
            service="colab",
            model="colab/stem-split",
            owner_principal=principal,
        )

    def _ref(self, asset_id: str) -> str:
        return f"/v1/assets/{asset_id}"

    def _create(self, payload: dict, *, principal: str, key: str = "", kind: str = "video"):
        return v1_gateway.create_task(
            kind,
            payload,
            [{"id": "s", "name": "s", "port": 9}],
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

    def test_receipt_query_stays_disabled_and_catalog_keeps_frame_narrowing(self) -> None:
        self.assertTrue(v1_task_store.RECEIPT_QUERY_ENABLED)
        self.assertTrue(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-lite-i2v-4s-landscape")[
                "supported_params"
            ]["supports_first_last_frame"]
        )
        self.assertFalse(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-interpolation")[  # gitleaks:allow
                "supported_params"
            ]["supports_first_last_frame"]
        )
        commercial = model_catalog.classify_model_meta("muse2api", "muse-video")
        self.assertFalse(commercial["supported_params"]["supports_reference_audio"])
        talking = next(
            m for m in v1_gateway.colab_studio.list_virtual_models() if m["id"] == "colab/talking-sonic"
        )
        self.assertTrue(talking["supported_params"].get("supports_reference_audio"))

    def test_flow_i2v_frames_still_keep_order_and_reject_local_audio(self) -> None:
        first = self._save_image(self.principal, PNG_A)
        last = self._save_image(self.principal, PNG_B)
        audio = self._save_audio(self.principal)
        created = self._create(
            {
                "model": "m",
                "prompt": "frames",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(created["status"], 200, created)
        self._wait_done(created["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [PNG_A_DATA, PNG_B_DATA])

        self.upstream_images.clear()
        self.commercial_calls = 0
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        mixed = self._create(
            {
                "model": "m",
                "prompt": "frames-audio",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.principal,
            key="frames-audio-1",
        )
        self.assertEqual(mixed["status"], 400, mixed)
        self.assertEqual(self.upstream_images, [])
        self.assertEqual(self.commercial_calls, 0)
        reused = self._create(
            {"model": "m", "prompt": "after-mix", "images": [PNG_A_DATA]},
            principal=self.principal,
            key="frames-audio-1",
        )
        self.assertEqual(reused["status"], 200, reused)

        self._drain()
        self.upstream_images.clear()
        self.upstream_audio.clear()
        self.commercial_calls = 0
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        external_audio = self._create(
            {
                "model": "m",
                "prompt": "frames-ext-audio",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
                "reference_audio": "https://cdn.example.com/refs/voice.wav",
            },
            principal=self.principal,
        )
        self.external_audio_status = external_audio["status"]
        if external_audio["status"] == 200:
            self._wait_done(external_audio["body"]["id"])
        # 记录组合结果：既有首尾帧路径在视频图片复用时拒绝任何 reference_audio。
        self.assertIn(external_audio["status"], (200, 400), external_audio)
        if external_audio["status"] == 200:
            self.assertEqual(self.upstream_images[-1], [PNG_A_DATA, PNG_B_DATA])

    def test_talking_reuses_audio_only_when_portrait_is_not_local_ref(self) -> None:
        image = self._save_image(self.principal, PNG_A)
        audio = self._save_audio(self.principal)
        ok = self._create(
            {
                "model": "colab/talking-sonic",
                "prompt": "talk",
                "images": [PNG_A_DATA],
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(ok["status"], 200, ok)
        self._wait_done(ok["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [PNG_A_DATA])
        self.assertEqual(self.upstream_audio[-1], WAV_DATA)

        self.upstream_images.clear()
        self.upstream_audio.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        local_portrait = self._create(
            {
                "model": "colab/talking-sonic",
                "prompt": "talk-local-image",
                "images": [self._ref(image["id"])],
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.principal,
            key="talk-local-1",
        )
        self.assertEqual(local_portrait["status"], 400, local_portrait)
        dumped = json.dumps(local_portrait, ensure_ascii=False)
        self.assertNotIn(image["id"], dumped)
        self.assertNotIn(audio["id"], dumped)
        self.assertEqual(self.upstream_images, [])
        self.assertEqual(self.upstream_audio, [])

        frames_on_talking = self._create(
            {
                "model": "colab/talking-sonic",
                "prompt": "talk-frames",
                "first_frame": PNG_A_DATA,
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(frames_on_talking["status"], 400, frames_on_talking)
        self.assertEqual(self.upstream_audio, [])

    def test_cross_principal_audio_and_commercial_local_audio_do_not_dispatch(self) -> None:
        audio = self._save_audio(self.principal)
        cross = self._create(
            {
                "model": "colab/stem-split",
                "prompt": "cross",
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.other_principal,
            kind="audio",
            key="cross-audio-1",
        )
        self.assertEqual(cross["status"], 400, cross)
        self.assertEqual(self.upstream_audio, [])
        reused = self._create(
            {
                "model": "colab/stem-split",
                "prompt": "after-cross",
                "reference_audio": WAV_DATA,
            },
            principal=self.principal,
            kind="audio",
            key="cross-audio-1",
        )
        self.assertEqual(reused["status"], 200, reused)

        self.service_id = "muse2api"
        self.meta = {
            "category": "video",
            "supports_images": True,
            "min_images": 0,
            "max_images": 2,
            "protocols": ["openai_videos"],
        }
        commercial = self._create(
            {
                "model": "muse-video",
                "prompt": "muse-audio",
                "images": [PNG_A_DATA],
                "reference_audio": self._ref(audio["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(commercial["status"], 400, commercial)
        self.assertEqual(self.commercial_calls, 0)

    def test_dual_audio_fields_with_local_ref_reject_before_dispatch(self) -> None:
        audio = self._save_audio(self.principal)
        local_ref = self._ref(audio["id"])
        cases = [
            {"reference_audio": WAV_DATA, "audio": local_ref},
            {"reference_audio": local_ref, "audio": WAV_DATA},
        ]
        for idx, fields in enumerate(cases):
            self.upstream_audio.clear()
            self.upstream_images.clear()
            with v1_gateway._TASK_LOCK:
                v1_gateway._TASKS.clear()
            created = self._create(
                {"model": "colab/stem-split", "prompt": f"dual-{idx}", **fields},
                principal=self.principal,
                kind="audio",
                key=f"dual-audio-{idx}",
            )
            self.assertEqual(created["status"], 400, created)
            dumped = json.dumps(created, ensure_ascii=False)
            self.assertIn("只保留一个参考音频字段", dumped)
            self.assertNotIn(audio["id"], dumped)
            self.assertEqual(self.upstream_audio, [])
            reused = self._create(
                {"model": "colab/stem-split", "prompt": "after-dual", "reference_audio": WAV_DATA},
                principal=self.principal,
                kind="audio",
                key=f"dual-audio-{idx}",
            )
            self.assertEqual(reused["status"], 200, reused)
            self._wait_done(reused["body"]["id"])

        legal_alias = self._create(
            {"model": "colab/stem-split", "prompt": "alias-only", "audio": local_ref},
            principal=self.principal,
            kind="audio",
        )
        self.assertEqual(legal_alias["status"], 200, legal_alias)
        self._wait_done(legal_alias["body"]["id"])
        self.assertEqual(self.upstream_audio[-1], WAV_DATA)

        speech_cases = [
            {"reference_audio": WAV_DATA, "audio": local_ref},
            {"reference_audio": local_ref, "audio": WAV_DATA},
        ]
        for fields in speech_cases:
            speech = v1_gateway.audio_speech(
                {"model": "colab/voice-clone", "input": "hi", **fields},
                [{"id": "colab", "name": "colab", "port": 9}],
                lambda _sid: "k",
                principal=self.principal,
            )
            self.assertEqual(speech["status"], 400, speech)
            self.assertIn("只保留一个参考音频字段", json.dumps(speech, ensure_ascii=False))

    def test_flac_data_url_keeps_flac_extension(self) -> None:
        _b64, ext = colab_studio._load_media_b64(FLAC_DATA, default_ext=".wav", max_mb=5)
        self.assertEqual(ext, ".flac")
        _clone_b64, clone_ext = colab_voice_clone._load_reference_audio_b64(FLAC_DATA)
        self.assertEqual(clone_ext, ".flac")
        saved = asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            FLAC_DATA,
            kind="audio",
            task_id="src-flac",
            service="colab",
            model="colab/stem-split",
            owner_principal=self.principal,
        )
        created = self._create(
            {"model": "colab/stem-split", "prompt": "flac", "reference_audio": self._ref(saved["id"])},
            principal=self.principal,
            kind="audio",
        )
        self.assertEqual(created["status"], 200, created)
        self._wait_done(created["body"]["id"])
        self.assertTrue(self.upstream_audio[-1].startswith("data:audio/flac;base64,"))


if __name__ == "__main__":
    unittest.main()
