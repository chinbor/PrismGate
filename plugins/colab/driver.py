"""Google Colab 独立产品插件驱动。"""
from __future__ import annotations

import re
from typing import Any

from core import colab_client, colab_studio
from plugins._shared.protocol import BasePluginDriver, PluginContext, summarize_accounts


class ColabPluginDriver(BasePluginDriver):
    requires_running_for_accounts = False

    def _mgr(self):
        factory = self.ctx.shared_state.get("colab_client_factory")
        if callable(factory):
            return factory()
        mgr = self.ctx.shared_state.get("colab_client")
        if mgr is None:
            mgr = colab_client.ColabClient(self.ctx.app_dir, self.ctx.app_dir, self.ctx.proxy_url)
            colab_studio.set_colab_client(mgr)
            self.ctx.shared_state["colab_client"] = mgr
        return mgr

    def prepare_execute(self) -> None:
        try:
            self._mgr()
        except Exception:
            pass

    def guides(self) -> list[dict[str, Any]]:
        notebook_rel = "notebooks/MiniMax_H3_A100.ipynb"
        return [
            {
                "id": "colab-a100-notebook",
                "title": "A100 高阶算力 · 网页端一键打开 / 导入 Notebook",
                "description": (
                    "受 google-colab-cli 接口 503 限制无法直接新建 A100 实例。"
                    "请先在 Colab 网页端打开并连接 A100（或导入本地 notebooks/MiniMax_H3_A100.ipynb），"
                    "连上后 PrismGate 网关会自动复用该在线 A100 会话。"
                ),
                "url": colab_studio.MINIMAX_H3_COLAB_URL,
                "urlLabel": "在 Colab 网页打开 A100 Notebook",
                "localFile": notebook_rel,
                "localLabel": "定位本地 .ipynb 文件",
            }
        ]

    def status(self) -> dict[str, Any]:
        try:
            st = self._mgr().get_fast_state()
        except Exception:
            return dict(
                id="colab",
                running=False,
                account=dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="待检测"),
                guides=self.guides(),
            )
        installed = bool(st.get("installed"))
        accs = st.get("accounts") or []
        items = [
            dict(
                id=x["email"],
                label=x["email"],
                enabled=True,
                status="ok" if x.get("authenticated") else "warn",
            )
            for x in accs
        ]
        if not installed:
            acc_sum = dict(total=0, ready=0, warn=0, disabled=0, state="warn", summary="未安装 CLI")
        else:
            acc_sum = summarize_accounts(items)
        return dict(
            id="colab",
            running=bool(installed and st.get("authenticated")),
            account=acc_sum,
            guides=self.guides(),
        )

    def models(self) -> list[dict[str, Any]]:
        out = []
        for m in colab_studio.list_virtual_models():
            params = m.get("supported_params") or {}
            item: dict[str, Any] = dict(
                id=m["id"].removeprefix("colab/"),
                category=m.get("category") or "audio",
            )
            if m.get("compute_tier"):
                item["computeTier"] = str(m["compute_tier"])
            if params.get("notebook_url"):
                item["notebookUrl"] = str(params["notebook_url"])
            out.append(item)
        return out

    def test_model(self, model: str, prompt: str) -> dict[str, Any]:
        raise ValueError("Colab 开源算力模型请通过任务接口或路由预检调用")

    def power(self, op: str) -> bool:
        mgr = self._mgr()
        if op == "stop":
            ok, msg = mgr.stop_all_sessions()
            if not ok:
                raise ValueError(msg or "停止 Colab 会话失败")
            return True
        st = mgr.get_fast_state()
        if not st.get("installed"):
            ok, msg = mgr.install_cli()
            if not ok:
                raise ValueError(msg or "安装 Colab CLI 失败")
        else:
            mgr.refresh_all_accounts(force=True)
        self.invalidate_account_summary()
        return True

    def accounts(self, op: str, args: dict[str, Any]) -> Any:
        mgr = self._mgr()
        if op == "accounts":
            st = mgr.get_fast_state()
            return [
                dict(
                    id=x["email"],
                    label=x["email"],
                    enabled=True,
                    status="ok" if x.get("authenticated") else "warn",
                )
                for x in (st.get("accounts") or [])
            ]
        aid = str(args.get("id", "")).strip().lower()
        if op == "login":
            if aid and not re.fullmatch(r"[^@\s]+@[^@\s]+", aid):
                raise ValueError("请填写有效邮箱")
            ok, msg, url = mgr.start_login(aid)
            if not ok:
                raise ValueError(msg or "启动 Colab 授权失败")
            return {
                "status": "pending_code",
                "url": url or "",
                "message": msg or "请完成授权后粘贴授权码",
                "id": aid,
            }
        if op == "submitCode":
            code = str(args.get("code") or "").strip()
            if not code:
                raise ValueError("请填写授权码")
            ok, msg = mgr.submit_auth_code(code, aid)
            if not ok:
                raise ValueError(msg or "提交 Colab 授权码失败")
            self.invalidate_account_summary()
            return True
        if op == "sync":
            mgr.refresh_status(force=True, email=aid)
            self.invalidate_account_summary()
            return True
        if op == "removeAccount":
            ok, msg = mgr.logout(aid)
            if not ok:
                raise ValueError(msg or "移除 Colab 账号失败")
            self.invalidate_account_summary()
            return True
        raise ValueError("不支持的 Colab 账号操作")


def create_driver(ctx: PluginContext) -> BasePluginDriver:
    return ColabPluginDriver(ctx)
