# -*- coding: utf-8 -*-
"""Grok 公开 OpenAPI 说明只暴露 Web/Build，不含 Console 入口。"""
from __future__ import annotations

import json
import unittest

from core import openapi


class GrokOpenApiPublicDocsTests(unittest.TestCase):
    def test_openapi_grok_docs_hide_console_entry(self):
        spec = openapi.build_openapi_spec(port=18999)
        dumped = json.dumps(spec, ensure_ascii=False)
        description = str((spec.get("info") or {}).get("description") or "")
        self.assertIn("Web/", description)
        self.assertIn("Build/", description)
        self.assertNotIn("Console", description)
        self.assertNotIn("Console/", dumped)
        self.assertNotIn("Console/ 前缀", dumped)
        self.assertIn("/v1/models", spec["paths"])
        self.assertIn("/v1/chat/completions", spec["paths"])
        self.assertIn("/v1/audio/tasks", spec["paths"])


if __name__ == "__main__":
    unittest.main()
