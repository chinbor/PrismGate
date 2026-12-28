"""Grok 独立产品插件驱动。"""
from __future__ import annotations

from typing import Any

from core.grok_accounts import GrokAccounts
from core.product_credentials import grok_credentials
from plugins._shared.protocol import BasePluginDriver, PluginContext


class GrokPluginDriver(BasePluginDriver):
    def _client(self):
        factory = self.ctx.shared_state.get("grok_client_factory")
        if callable(factory):
            return factory()
        cli = self.ctx.shared_state.get("grok_client")
        if cli is None:
            grok = GrokAccounts()
            credentials = grok_credentials(self.ctx.load_settings(), True)
            if not credentials or not grok.dispatch("login", credentials).get("ok"):
                raise ValueError("无法验证 Grok 本机管理身份")
            self.ctx.shared_state["grok_client"] = grok
            cli = grok
        return cli

    def _reset_client(self) -> None:
        self.ctx.shared_state.pop("grok_client", None)

    def accounts(self, op: str, args: dict[str, Any]) -> Any:
        action_map = {
            "accounts": "list",
            "login": "web-login-start",
            "poll": "web-login-poll",
            "toggleAccount": "toggle",
            "removeAccount": "delete",
        }
        action = action_map.get(op)
        if not action:
            raise ValueError("不支持的 Grok 账号操作")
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
            self._reset_client()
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
    return GrokPluginDriver(ctx)
