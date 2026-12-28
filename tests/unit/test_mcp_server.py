# -*- coding: utf-8 -*-
"""mcp_server.py 单元测试：工具路由、参数透传、JSON-RPC stdio 协议处理。"""
import io
import json
import unittest
from unittest.mock import patch

import mcp_server


class McpServerTests(unittest.TestCase):
    def test_list_models_filters_category_and_recommended(self):
        sample = {
            "data": [
                {"id": "auto/image-best", "category": "image", "is_alias": True, "recommended": True, "tier": "S"},
                {"id": "aistudio2api/gemini-nano-banana-3", "category": "image", "recommended": True, "tier": "S"},
                {"id": "flow2api/old-img", "category": "image", "recommended": False, "tier": "Legacy"},
                {"id": "aistudio2api/lyria-4", "category": "music", "recommended": True, "tier": "S"},
            ]
        }
        with patch.object(mcp_server, "_req_json", return_value=sample):
            res = mcp_server._handle_tool_call("list_models", {"category": "image", "only_recommended": True})
        self.assertEqual(res["count"], 2)
        self.assertEqual([m["id"] for m in res["models"]], ["auto/image-best", "aistudio2api/gemini-nano-banana-3"])

        with patch.object(mcp_server, "_req_json", return_value=sample):
            res_all = mcp_server._handle_tool_call("list_models", {"category": "image", "only_recommended": False})
        self.assertEqual(res_all["count"], 3)

    def test_generate_image_and_video_submit_and_poll(self):
        calls: list[tuple[str, str, dict | None]] = []

        def fake_req(method, path, body=None, timeout=60.0):
            calls.append((method, path, body))
            if method == "POST":
                return {"id": "t-1", "status": "queued"}
            return {"id": "t-1", "status": "succeeded", "images": ["data:image/png;base64,AAA"]}

        with patch.object(mcp_server, "_req_json", side_effect=fake_req), patch("mcp_server.time.sleep"):
            out = mcp_server._handle_tool_call(
                "generate_image",
                {"prompt": "cat", "aspect_ratio": "16:9", "negative_prompt": "blur", "n": 2},
            )
        self.assertEqual(out["status"], "succeeded")
        post = next(c for c in calls if c[0] == "POST")
        self.assertEqual(post[1], "/v1/images/tasks")
        self.assertEqual(post[2]["n"], 2)
        self.assertEqual(post[2]["negative_prompt"], "blur")

        calls.clear()
        with patch.object(mcp_server, "_req_json", side_effect=fake_req), patch("mcp_server.time.sleep"):
            mcp_server._handle_tool_call(
                "generate_video",
                {"prompt": "continue", "model": "omni-1.2-flash-extend", "video_media_id": "mid-123"},
            )
        post = next(c for c in calls if c[0] == "POST")
        self.assertEqual(post[1], "/v1/videos")
        self.assertEqual(post[2]["video_media_id"], "mid-123")

    def test_generate_music_and_tts_and_unknown_tool(self):
        with patch.object(mcp_server, "_fetch_model_entries", return_value=None), patch.object(
            mcp_server, "_submit_and_poll", return_value={"status": "succeeded"}
        ) as mock_sp:
            mcp_server._handle_tool_call("generate_music", {"prompt": "lofi"})
            self.assertEqual(mock_sp.call_args[0][0], "/v1/audio/tasks")
            self.assertEqual(mock_sp.call_args[0][2]["model"], "auto/music-best")

            mcp_server._handle_tool_call("text_to_speech", {"prompt": "你好", "voice": "Aoede"})
            self.assertEqual(mock_sp.call_args[0][2]["voice"], "Aoede")

        with self.assertRaises(RuntimeError):
            mcp_server._handle_tool_call("not_a_tool", {})

    def test_stdio_jsonrpc_protocol_loop(self):
        reqs = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "bad", "arguments": {}}}),
            json.dumps({"jsonrpc": "2.0", "id": 4, "method": "unknown/method"}),
        ]
        fake_in = io.StringIO("\n".join(reqs) + "\n")
        fake_out = io.StringIO()
        with patch("sys.stdin", fake_in), patch("sys.stdout", fake_out):
            mcp_server.main()

        lines = [json.loads(ln) for ln in fake_out.getvalue().strip().splitlines()]
        self.assertEqual([m["id"] for m in lines], [1, 2, 3, 4])
        self.assertEqual(lines[0]["result"]["serverInfo"]["name"], "gateway-manager-local")
        self.assertEqual(len(lines[1]["result"]["tools"]), 11)
        self.assertTrue(lines[2]["result"]["isError"])
        self.assertEqual(lines[3]["error"]["code"], -32601)

    def test_materialize_large_media_saves_to_disk_and_transcribe_audio_reads_file(self):
        import base64
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            big_b64 = base64.b64encode(b"\x89PNG" + b"A" * 10000).decode("ascii")
            save_target = os.path.join(td, "out.png")
            res = mcp_server._materialize_large_media(
                {"status": "succeeded", "images": [f"data:image/png;base64,{big_b64}"], "data": [{"b64_json": big_b64}]},
                save_path=save_target,
            )
            self.assertEqual(res["saved_files"], [save_target])
            self.assertEqual(res["images"], [save_target])
            self.assertEqual(res["data"], [])
            self.assertTrue(os.path.isfile(save_target))

            wav_path = os.path.join(td, "sample.wav")
            with open(wav_path, "wb") as f:
                f.write(b"RIFF_WAV_DATA")
            with patch.object(mcp_server, "_req_json", return_value={"text": "测试转写"}) as mock_req:
                out = mcp_server._handle_tool_call("transcribe_audio", {"file_path": wav_path, "prompt": "verbatim"})
            self.assertEqual(out["text"], "测试转写")
            self.assertEqual(mock_req.call_args[0][1], "/v1/audio/transcriptions")
            self.assertTrue(mock_req.call_args[0][2]["file"].startswith("data:audio/"))

    def test_list_models_accepts_desktop_v1_id_only_payload(self):
        sample = {
            "object": "list",
            "data": [
                {"object": "model", "id": "flow/imagen"},
                {"object": "model", "id": "flowmusic/lyria"},
                {"object": "model", "id": "group/demo"},
                {"object": "model", "id": "gemini/flash"},
            ],
        }
        with patch.object(mcp_server, "_req_json", return_value=sample):
            res = mcp_server._handle_tool_call("list_models", {"category": "image", "only_recommended": True})
        ids = [m["id"] for m in res["models"]]
        self.assertIn("flow/imagen", ids)
        self.assertIn("gemini/flash", ids)
        self.assertIn("group/demo", ids)
        self.assertNotIn("flowmusic/lyria", ids)

        with patch.object(mcp_server, "_req_json", return_value=sample):
            music = mcp_server._handle_tool_call("list_models", {"category": "music", "only_recommended": True})
        self.assertEqual([m["id"] for m in music["models"]], ["flowmusic/lyria", "group/demo"])

    def test_resolve_model_maps_legacy_alias_and_service_prefix(self):
        entries = [
            {"id": "flow/imagen"},
            {"id": "vids/tts-1"},
            {"id": "flowmusic/lyria"},
            {"id": "group/demo"},
        ]
        with patch.object(mcp_server, "_fetch_model_entries", return_value=entries):
            self.assertEqual(mcp_server._resolve_model("auto/image-best", "image"), "flow/imagen")
            self.assertEqual(mcp_server._resolve_model("auto/tts-best", "audio"), "vids/tts-1")
            self.assertEqual(mcp_server._resolve_model("flow2api/imagen", "image"), "flow/imagen")
            self.assertEqual(mcp_server._resolve_model("flow/imagen", "image"), "flow/imagen")

        legacy = [{"id": "auto/image-best", "is_alias": True, "category": "image"}]
        with patch.object(mcp_server, "_fetch_model_entries", return_value=legacy):
            self.assertEqual(mcp_server._resolve_model("auto/image-best", "image"), "auto/image-best")

    def test_load_api_key_prefers_subkey_and_redacts_errors(self):
        import os
        import tempfile
        from pathlib import Path

        fake_sub = "pgk-unit-test-subkey-value"
        fake_old = "gm_old_master_key_value"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "data").mkdir()
            (root / "data" / "settings.json").write_text(
                json.dumps({"v1_api_key": fake_old, "mcp_api_key": fake_sub}),
                encoding="utf-8",
            )
            key_file = root / "mcp.key"
            key_file.write_text(fake_sub, encoding="utf-8")
            with patch.object(mcp_server, "MANAGER_DIR", str(root)), patch.dict(
                os.environ, {"GM_API_KEY": "", "GM_API_KEY_FILE": ""}, clear=False
            ):
                self.assertEqual(mcp_server._load_api_key(), fake_sub)
            with patch.dict(os.environ, {"GM_API_KEY": "", "GM_API_KEY_FILE": str(key_file)}, clear=False):
                self.assertEqual(mcp_server._load_api_key(), fake_sub)
            with patch.dict(os.environ, {"GM_API_KEY": fake_sub}, clear=False):
                self.assertEqual(mcp_server._load_api_key(), fake_sub)
                redacted = mcp_server._redact_text(f"Authorization Bearer {fake_sub} leaked {fake_old}")
            self.assertNotIn(fake_sub, redacted)
            self.assertNotIn(fake_old, redacted)
            self.assertIn("[redacted]", redacted)

    def test_req_json_sends_bearer_without_origin_and_strips_v1_suffix(self):
        captured: dict[str, object] = {}

        class FakeResp:
            status = 200
            headers = {}

            def read(self):
                return b'{"object":"list","data":[{"id":"flow/imagen"}]}'

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        class FakeOpener:
            def open(self, req, timeout=60.0):
                captured["url"] = req.full_url
                captured["headers"] = {k.lower(): v for k, v in req.header_items()}
                return FakeResp()

        with patch.object(mcp_server, "BASE_URL", "http://127.0.0.1:18998/v1"), patch.object(
            mcp_server, "_load_api_key", return_value="pgk-unit-test-subkey-value"
        ), patch("mcp_server.urllib.request.build_opener", return_value=FakeOpener()):
            payload = mcp_server._req_json("GET", "/v1/models")
        self.assertEqual(payload["data"][0]["id"], "flow/imagen")
        self.assertEqual(captured["url"], "http://127.0.0.1:18998/v1/models")
        headers = captured["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer pgk-unit-test-subkey-value")
        self.assertNotIn("origin", headers)

    def test_req_json_http_error_does_not_leak_key(self):
        import urllib.error

        secret = "pgk-unit-test-subkey-value"

        class FakeOpener:
            def open(self, req, timeout=60.0):
                raise urllib.error.HTTPError(
                    req.full_url,
                    401,
                    "unauthorized",
                    hdrs=None,
                    fp=__import__("io").BytesIO(f'{{"error":"bad {secret}"}}'.encode("utf-8")),
                )

        with patch.object(mcp_server, "_load_api_key", return_value=secret), patch(
            "mcp_server.urllib.request.build_opener", return_value=FakeOpener()
        ):
            with self.assertRaises(RuntimeError) as ctx:
                mcp_server._req_json("GET", "/v1/models")
        self.assertIn("401", str(ctx.exception))
        self.assertNotIn(secret, str(ctx.exception))

    def test_get_task_and_cancel_and_legacy_management_fallback(self):
        calls: list[tuple[str, str]] = []

        def fake_req(method, path, body=None, timeout=60.0):
            calls.append((method, path))
            if path.startswith("/api/v1-gateway/"):
                raise RuntimeError("HTTP 404: missing")
            if path == "/v1/images/tasks/t-9":
                raise RuntimeError("HTTP 404: missing")
            if path == "/v1/videos/t-9":
                return {"id": "t-9", "status": "succeeded", "kind": "video"}
            if path == "/v1/tasks/t-9/cancel":
                raise RuntimeError("HTTP 404: missing")
            if path == "/v1/models":
                return {"data": [{"id": "flow/imagen"}]}
            return {"ok": True, "path": path}

        with patch.object(mcp_server, "_req_json", side_effect=fake_req):
            task = mcp_server._handle_tool_call("get_task", {"task_id": "t-9", "kind": "image"})
            self.assertEqual(task["kind"], "video")
            with self.assertRaises(RuntimeError):
                mcp_server._handle_tool_call("cancel_task", {"task_id": "t-9"})
            caps = mcp_server._handle_tool_call("get_capabilities", {})
            preview = mcp_server._handle_tool_call("route_preview", {"model": "auto/image-best"})
            analytics = mcp_server._handle_tool_call("get_analytics", {"days": 7})
        self.assertTrue(caps["legacy_unavailable"])
        self.assertEqual(preview["selected"], "flow/imagen")
        self.assertEqual(analytics["days"], 7)
        self.assertIn(("POST", "/v1/tasks/t-9/cancel"), calls)
        self.assertIn(("POST", "/api/v1-gateway/tasks/cancel"), calls)


if __name__ == "__main__":
    unittest.main()
