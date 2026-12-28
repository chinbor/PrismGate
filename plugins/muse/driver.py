"""Muse 独立产品插件驱动。"""
from __future__ import annotations

from typing import Any

from core.muse_accounts import MuseAccounts
from core.product_credentials import service_key
from plugins._shared.protocol import BasePluginDriver, PluginContext


class MusePluginDriver(BasePluginDriver):
    def _client(self):
        factory = self.ctx.shared_state.get("muse_client_factory")
        if callable(factory):
            return factory()
        cli = self.ctx.shared_state.get("muse_client")
        if cli is None:
            cli = MuseAccounts(
                api_key_getter=lambda: service_key("muse2api"),
                workspace_dir=self.ctx.app_dir,
            )
            self.ctx.shared_state["muse_client"] = cli
        return cli

    def accounts(self, op: str, args: dict[str, Any]) -> Any:
        action_map = {
            "accounts": "list",
            "login": "web-login-start",
            "poll": "web-login-poll",
            "toggleAccount": "enable",
            "removeAccount": "delete",
        }
        action = action_map.get(op)
        if not action:
            raise ValueError("不支持的 Muse 账号操作")
        aid = args.get("id", "")
        if op == "poll":
            payload = {"session_id": args["sid"]}
        elif op == "toggleAccount":
            payload = {"id": aid, "enabled": bool(args.get("enabled"))}
        elif aid:
            payload = {"id": aid}
        else:
            payload = {}
        result = self._client().dispatch(action, payload)
        if not result.get("ok"):
            raise ValueError("插件账号操作失败")
        if op == "accounts":
            return [
                dict(
                    id=x["id"],
                    label=x.get("label") or x.get("email") or str(x["id"]),
                    status=x.get("status"),
                    enabled=x.get("enabled"),
                )
                for x in result["accounts"]
            ]
        self.invalidate_account_summary()
        if op in ("toggleAccount", "removeAccount"):
            return True
        return dict(status=result.get("status", "pending"), sid=result.get("session_id"))


def create_driver(ctx: PluginContext) -> BasePluginDriver:
    return MusePluginDriver(ctx)
