"""Google 生态产品插件共享账号驱动（Flow / Flow Music / AI Studio / Gemini / Vids）。"""
from __future__ import annotations

import os
import re
from typing import Any

from core import account_sync, admin_auth, layout
from plugins._shared.protocol import BasePluginDriver, PluginContext


def get_google_sync_manager(ctx: PluginContext):
    factory = ctx.shared_state.get("google_client_factory")
    if callable(factory):
        return factory()
    mgr = ctx.shared_state.get("google_sync_manager")
    if mgr is None:
        proxy = admin_auth.AdminProxyManager(ctx.app_dir, ctx.load_settings)
        mgr = account_sync.AccountSyncManager(
            os.path.dirname(layout.location(ctx.app_dir, "account-profiles.json")),
            ctx.app_dir,
            ctx.proxy_url,
            lambda sid: proxy._ensure_session(sid).get("token", ""),
        )
        ctx.shared_state["google_sync_manager"] = mgr
    return mgr


class GoogleProductDriver(BasePluginDriver):
    """基于本地独立 Chrome Profile 的 Google 产品插件驱动。"""

    requires_running_for_accounts = False

    def __init__(self, ctx: PluginContext, *, interactive_flowmusic_retry: bool = False):
        super().__init__(ctx)
        self.interactive_flowmusic_retry = interactive_flowmusic_retry

    def _google_services(self) -> set[str]:
        return {
            sid
            for sid, m in self.ctx.all_manifests.items()
            if m.get("accountDriver", "google") == "google"
        }

    def accounts(self, op: str, args: dict[str, Any]) -> Any:
        google = get_google_sync_manager(self.ctx)
        sid = self.service_id
        if op == "accounts":
            out = []
            for x in google.list_state()["accounts"]:
                gw = x.get("gateways", {}).get(sid, {})
                if not gw.get("enabled"):
                    continue
                st = gw.get("state")
                if not st or st == "unknown":
                    st = (
                        "warn"
                        if gw.get("needs_action")
                        else (gw.get("sync_status") or x.get("last_status") or "unknown")
                    )
                out.append(dict(id=x["email"], label=x["email"], enabled=True, status=st))
            return out

        aid = str(args.get("id", "")).strip().lower()
        if not re.fullmatch(r"[^@\s]+@[^@\s]+", aid):
            raise ValueError("请填写有效邮箱")

        if op == "login" and args.get("add"):
            flags = {} if aid in google.list_emails() else {"sync_" + k: False for k in self._google_services()}
            if not google.upsert_account({**flags, "email": aid, "sync_" + sid: True})[0]:
                raise ValueError("保存账号失败")
            self.invalidate_account_summary()

        if aid not in {x["id"] for x in self.accounts("accounts", {})}:
            raise ValueError("请先在此插件添加账号")

        if op == "login" and google.open_login_browser(aid)[0]:
            return {"status": "请在独立浏览器登录，完成后同步当前插件"}

        if op == "sync":
            flags = {"interactive_flowmusic_retry": True} if self.interactive_flowmusic_retry else {}
            if google.sync_account(aid, only_targets={sid}, **flags)[0]:
                self.invalidate_account_summary()
                return True

        if op == "removeAccount" and google.upsert_account({"email": aid, "sync_" + sid: False})[0]:
            self.invalidate_account_summary()
            return True

        raise ValueError("操作失败，请检查浏览器登录状态")
