# -*- coding: utf-8 -*-
"""core/v1_http_security.py 单元测试：明确来源白名单、可信媒体地址与受保护下载校验。"""
import unittest

from core import v1_http_security as sec


class V1HttpSecurityUnitTests(unittest.TestCase):
    def test_normalize_origin_accepts_explicit_and_rejects_unsafe(self):
        self.assertEqual(sec.normalize_origin("http://localhost:5173"), "http://localhost:5173")
        self.assertEqual(sec.normalize_origin("HTTP://LOCALHOST:80"), "http://localhost")
        self.assertEqual(sec.normalize_origin("https://canvas.example.com:443"), "https://canvas.example.com")
        self.assertEqual(sec.normalize_origin("http://[::1]:4173"), "http://[::1]:4173")

        invalid_origins = [
            "",
            "   ",
            "*",
            "null",
            "NULL",
            "http://*",
            "http://*.example.com",
            "http://localhost:5173/",
            "http://localhost:5173/app",
            "http://localhost:5173?a=1",
            "http://localhost:5173#hash",
            "http://user:pass@localhost:5173",
            "file:///C:/index.html",
            "javascript:alert(1)",
            "chrome-extension://abcdef",
            "http://localhost:99999",
            "http://localhost:abc",
            "http://localhost:5173\r\nX-Injected: 1",
        ]
        for bad in invalid_origins:
            with self.subTest(origin=bad):
                self.assertIsNone(sec.normalize_origin(bad))

    def test_allowed_origins_default_safe_and_env_precedence(self):
        self.assertEqual(sec.get_allowed_origins({}, environ={}), ())
        self.assertEqual(
            sec.get_allowed_origins(
                {"v1_cors_allowed_origins": ["*", "null", "http://localhost:4321", "http://bad.example/path"]},
                environ={},
            ),
            ("http://localhost:4321",),
        )
        self.assertEqual(
            sec.get_allowed_origins(
                {"v1_cors_allowed_origins": ["http://localhost:4321"]},
                environ={sec.ENV_CORS_ORIGINS: "http://127.0.0.1:4173, *, null, https://canvas.local"},
            ),
            ("http://127.0.0.1:4173", "https://canvas.local"),
        )

    def test_cors_scope_isolates_admin_routes(self):
        aid = "a" * 32
        allowed_paths = [
            "/v1/models",
            "/v1/chat/completions",
            "/v1/images/generations",
            "/v1/images/tasks",
            "/v1/images/tasks/task123",
            "/v1/videos",
            "/v1/videos/vid123",
            "/v1/audio/tasks",
            "/v1/audio/tasks/aud123",
            "/v1/audio/speech",
            "/v1/audio/transcriptions",
            "/v1/tasks/task123/cancel",
            f"/v1/assets/{aid}",
            f"/api/v1-gateway/assets/{aid}",
        ]
        for path in allowed_paths:
            with self.subTest(allowed=path):
                self.assertTrue(sec.is_v1_cors_path(path))
                self.assertIsNotNone(sec.cors_allowed_methods(path))

        blocked_paths = [
            "/",
            "/index.html",
            "/openapi.json",
            "/api/status",
            "/api/settings",
            "/api/admin-auth",
            "/api/v1-gateway",
            "/api/v1-gateway/key",
            "/api/v1-gateway/keys",
            "/api/v1-gateway/assets",
            "/api/v1-gateway/assets/",
            "/api/v1-gateway/history",
            "/api/v1-gateway/diagnostics",
            "/api/account-sync",
            "/api/grok-accounts/status",
            "/v1/../api/status",
        ]
        for path in blocked_paths:
            with self.subTest(blocked=path):
                self.assertFalse(sec.is_v1_cors_path(path))
                self.assertIsNone(sec.cors_allowed_methods(path))

    def test_resolve_public_base_url_and_asset_rewrite(self):
        aid = "0123456789abcdef0123456789abcdef"
        self.assertEqual(sec.resolve_public_base_url({}, default_port=19001, environ={}), "http://127.0.0.1:19001")
        self.assertEqual(
            sec.resolve_public_base_url({"v1_public_base_url": "https://gate.example.com/prism/"}, default_port=18999, environ={}),
            "https://gate.example.com/prism",
        )
        self.assertEqual(
            sec.resolve_public_base_url({"v1_public_base_url": "http://u:p@evil.com?k=1"}, default_port=18999, environ={}),
            "http://127.0.0.1:18999",
        )
        self.assertEqual(
            sec.resolve_public_base_url(
                {"v1_public_base_url": "https://from-settings.example"},
                default_port=18999,
                environ={sec.ENV_PUBLIC_BASE_URL: "https://from-env.example"},
            ),
            "https://from-env.example",
        )

        base = "http://127.0.0.1:18999"
        self.assertEqual(sec.rewrite_asset_url_for_public(f"/v1/assets/{aid}", base), f"{base}/v1/assets/{aid}")
        self.assertEqual(
            sec.rewrite_asset_url_for_public(f"/api/v1-gateway/assets/{aid}", base),
            f"{base}/v1/assets/{aid}",
        )
        self.assertEqual(
            sec.rewrite_asset_url_for_public("https://cdn.example.com/a.png", base),
            "https://cdn.example.com/a.png",
        )
        self.assertEqual(
            sec.rewrite_asset_url_for_public("data:image/png;base64,AAA", base),
            "data:image/png;base64,AAA",
        )

    def test_validate_protected_asset_download_url(self):
        aid = "0123456789abcdef0123456789abcdef"
        base = "http://127.0.0.1:18999"
        prefixed_base = "https://gate.example.com/prism"

        # 合法新旧路径（绝对与相对）
        self.assertEqual(sec.validate_protected_asset_download_url(f"{base}/v1/assets/{aid}", base), (f"{base}/v1/assets/{aid}", None))
        self.assertEqual(
            sec.validate_protected_asset_download_url(f"{base}/api/v1-gateway/assets/{aid}", base),
            (f"{base}/api/v1-gateway/assets/{aid}", None),
        )
        self.assertEqual(sec.validate_protected_asset_download_url(f"/v1/assets/{aid}", base), (f"{base}/v1/assets/{aid}", None))
        self.assertEqual(
            sec.validate_protected_asset_download_url(f"/api/v1-gateway/assets/{aid}", base),
            (f"{base}/api/v1-gateway/assets/{aid}", None),
        )
        self.assertEqual(
            sec.validate_protected_asset_download_url(f"{prefixed_base}/v1/assets/{aid}", prefixed_base),
            (f"{prefixed_base}/v1/assets/{aid}", None),
        )
        self.assertEqual(
            sec.validate_protected_asset_download_url(f"/v1/assets/{aid}", prefixed_base),
            (f"{prefixed_base}/v1/assets/{aid}", None),
        )

        # 非法目标：不同源、错误前缀、非法 ID、query/fragment、路径穿越、含凭据
        rejected = [
            f"http://evil.example/v1/assets/{aid}",
            f"http://127.0.0.1:19999/v1/assets/{aid}",
            f"https://127.0.0.1:18999/v1/assets/{aid}",
            f"http://user:pass@127.0.0.1:18999/v1/assets/{aid}",
            f"{base}/v1/assets/{aid}?download=1",
            f"{base}/v1/assets/{aid}#frag",
            f"{base}/v1/assets/not-hex-32",
            f"{base}/v1/assets/{aid}/extra",
            f"{base}/v1/assets/../status",
            f"{base}/api/status",
            f"/v1/assets/{aid}?token=1",
            "/v1/assets/../settings.json",
            "file:///C:/Windows/win.ini",
        ]
        for bad in rejected:
            with self.subTest(bad=bad):
                url, err = sec.validate_protected_asset_download_url(bad, base)
                self.assertIsNone(url)
                self.assertTrue(bool(err))

        # 带前缀基址时，缺失前缀的绝对 URL 必须拒绝
        url, err = sec.validate_protected_asset_download_url(f"https://gate.example.com/v1/assets/{aid}", prefixed_base)
        self.assertIsNone(url)
        self.assertTrue(bool(err))


if __name__ == "__main__":
    unittest.main()
