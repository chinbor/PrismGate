"""Flow Music 独立产品插件驱动。"""
from __future__ import annotations

from plugins._shared.google_driver import GoogleProductDriver
from plugins._shared.protocol import BasePluginDriver, PluginContext


def create_driver(ctx: PluginContext) -> BasePluginDriver:
    return GoogleProductDriver(ctx, interactive_flowmusic_retry=True)
