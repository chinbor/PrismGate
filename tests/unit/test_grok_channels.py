# -*- coding: utf-8 -*-
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from core import grok_channels


class GrokChannelTests(unittest.TestCase):
    def test_enable_build_writes_channels_without_dropping_web(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as handle:
                json.dump({"watchdog_enabled": True}, handle)
            with patch.object(grok_channels, "_settings_path", return_value=settings), \
                 patch.dict(os.environ, {"PRISMGATE_GROK_CHANNELS": ""}, clear=False):
                os.environ.pop("PRISMGATE_GROK_CHANNELS", None)
                self.assertFalse(grok_channels.managed_build_enabled())
                result = grok_channels.enable_build()
                self.assertTrue(result["ok"])
                self.assertTrue(result["build_enabled"])
                self.assertEqual(result["channels"], ["Web", "Build"])
                with open(settings, encoding="utf-8") as handle:
                    saved = json.loads(handle.read())
                self.assertEqual(saved["grok_channels"], ["web", "build"])
                self.assertTrue(saved["watchdog_enabled"])
                self.assertTrue(grok_channels.managed_build_enabled())

    def test_console_only_history_falls_back_to_web_without_rewriting(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = os.path.join(tmp, "settings.json")
            original = {
                "watchdog_enabled": True,
                "v1_api_key": "gm_fake_keep",
                "grok_channels": ["console"],
                "admin_auth": {"username": "admin", "password": "keep-me"},
            }
            with open(settings, "w", encoding="utf-8") as handle:
                json.dump(original, handle)
            with open(settings, encoding="utf-8") as handle:
                before = handle.read()
            with patch.object(grok_channels, "_settings_path", return_value=settings), \
                 patch.dict(os.environ, {"PRISMGATE_GROK_CHANNELS": ""}, clear=False):
                os.environ.pop("PRISMGATE_GROK_CHANNELS", None)
                self.assertEqual(grok_channels.current_channels(), ("web",))
                self.assertNotIn("console", grok_channels.current_channels())
                self.assertFalse(grok_channels.managed_build_enabled())
            with open(settings, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), before)
            with open(settings, encoding="utf-8") as handle:
                saved = json.load(handle)
            self.assertEqual(saved["grok_channels"], ["console"])
            self.assertEqual(saved["v1_api_key"], "gm_fake_keep")
            self.assertEqual(saved["admin_auth"]["password"], "keep-me")

    def test_save_channels_allows_only_web_and_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = os.path.join(tmp, "settings.json")
            with open(settings, "w", encoding="utf-8") as handle:
                json.dump({
                    "watchdog_enabled": False,
                    "v1_api_key": "gm_fake_keep",
                    "grok_channels": ["console", "web"],
                    "custom_flag": "keep-me",
                }, handle)
            with patch.object(grok_channels, "_settings_path", return_value=settings), \
                 patch.dict(os.environ, {"PRISMGATE_GROK_CHANNELS": ""}, clear=False):
                os.environ.pop("PRISMGATE_GROK_CHANNELS", None)
                self.assertEqual(grok_channels.current_channels(), ("web",))
                saved = grok_channels.save_channels(["Console", "Build", "console", "web"])
                self.assertEqual(saved, ("web", "build"))
                self.assertEqual(grok_channels.current_channels(), ("web", "build"))
                result = grok_channels.enable_build()
                self.assertEqual(result["channels"], ["Web", "Build"])
                self.assertNotIn("Console", result["channels"])
            with open(settings, encoding="utf-8") as handle:
                disk = json.load(handle)
            self.assertEqual(disk["grok_channels"], ["web", "build"])
            self.assertEqual(disk["v1_api_key"], "gm_fake_keep")
            self.assertEqual(disk["custom_flag"], "keep-me")
            self.assertFalse(disk["watchdog_enabled"])
