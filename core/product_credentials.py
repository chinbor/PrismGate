"""仅供本机受信的产品适配器使用。"""
import os
import sqlite3
import subprocess

from core import admin_auth
from core.config import WORKSPACE_DIR, gateway_path

POWERSHELL_EXE = os.path.join(
    os.environ.get("SystemRoot", r"C:\Windows"),
    r"System32\WindowsPowerShell\v1.0\powershell.exe",
)

def _read_kv_env(folder_rel: str) -> dict[str, str]:
    env_map: dict[str, str] = {}
    env_path = os.path.join(WORKSPACE_DIR, folder_rel, ".env")
    if os.path.isfile(env_path):
        try:
            with open(env_path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    s = line.strip()
                    if not s or s.startswith("#") or "=" not in s:
                        continue
                    k, v = s.split("=", 1)
                    env_map[k.strip()] = v.strip().strip("'\"")
        except Exception:
            pass
    return env_map


def _read_toml_simple(path: str) -> dict[str, str]:
    res: dict[str, str] = {}
    if not os.path.isfile(path):
        return res
    section = ""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#"):
                    continue
                if s.startswith("[") and s.endswith("]"):
                    section = s[1:-1].strip()
                    continue
                if "=" in s:
                    k, v = s.split("=", 1)
                    k = k.strip()
                    v = v.split("#", 1)[0].strip().strip("'\"")
                    res[k] = v
                    if section:
                        res[f"{section}.{k}"] = v
    except Exception:
        pass
    return res


def service_key(svc_id: str) -> str:
    if svc_id == "flow2api":
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "Flow2API", "config", "setting.toml"))
        return t.get("global.api_key") or t.get("api_key", "")
    if svc_id == "vids2api":
        db_p = gateway_path(WORKSPACE_DIR, "Vids2API", "data", "vids2api.db")
        if os.path.exists(db_p):
            try:
                conn = sqlite3.connect(db_p)
                try:
                    row = conn.execute("SELECT api_key FROM admin_config LIMIT 1").fetchone()
                finally:
                    conn.close()
                if row and row[0]:
                    return str(row[0]).strip()
            except Exception:
                pass
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "Vids2API", "config", "setting.toml"))
        return t.get("global.api_key") or t.get("api_key", "han1234")
    if svc_id == "flowmusic2api":
        db_p = gateway_path(WORKSPACE_DIR, "FlowMusic2API", "data", "flowmusic2api.db")
        if os.path.exists(db_p):
            try:
                conn = sqlite3.connect(db_p)
                try:
                    row = conn.execute("SELECT api_key FROM admin_config LIMIT 1").fetchone()
                finally:
                    conn.close()
                if row and row[0]:
                    return str(row[0]).strip()
            except Exception:
                pass
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "FlowMusic2API", "config.toml"))
        return t.get("auth.api_key") or t.get("api_key", "flowmusic2api")
    if svc_id == "muse2api":
        return _read_kv_env(r"gateways\muse2api").get("MUSE2API_KEY", "")
    if svc_id == "grok2api":
        from core.grok_adapter import api_key as grok_api_key

        return grok_api_key()
    if svc_id in ("aistudio2api", "gemini2api"):
        folder = r"gateways\AIStudio2API" if svc_id == "aistudio2api" else r"gateways\Gemini2API"
        kv = _read_kv_env(folder)
        for k in ("API_KEY", "AISTUDIO_API_KEY", "GEMINI_API_KEY", "AUTH_API_KEY", "KEY"):
            if kv.get(k):
                return kv[k]
        for k, v in kv.items():
            if "KEY" in k.upper() and v:
                return v
    return ""


def grok_credentials(settings: dict, automatic: bool) -> dict[str, str]:
    cfg = settings.get("admin_auth") or {}
    if automatic and (not cfg.get("auto_login_enabled", True) or not cfg.get("password")):
        return {}
    state = admin_auth.grok_admin_state(WORKSPACE_DIR, cfg)
    if not automatic:
        return {"username": state["username"]}
    if not state["synced"]:
        return {}
    # 仅向本机随包启动的 Grok2API 提供统一密码。
    expected = gateway_path(WORKSPACE_DIR, "Grok2API", "grok2api.exe")
    try:
        actual = subprocess.check_output(
            [POWERSHELL_EXE, "-NoProfile", "-NonInteractive", "-Command",
             "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
             "$c=Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8010 -State Listen; "
             "(Get-Process -Id $c.OwningProcess).Path"],
            creationflags=subprocess.CREATE_NO_WINDOW, stderr=subprocess.DEVNULL, timeout=7,
        ).decode("utf-8-sig").strip()
        if not os.path.samefile(actual, expected):
            return {}
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return {}
    return {"username": state["username"], "password": cfg["password"]}
