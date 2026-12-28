# -*- coding: utf-8 -*-
"""Muse 免插件网页登录：按账号隔离的独立浏览器环境，只在本机采集会话并直推本机 Muse2API，绝不向页面或日志回传凭证。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import threading
import time
import urllib.request
import uuid
from typing import Any

from core.account_sync import (
    _SimpleCDPClient,
    _cdp_collect_cookies,
    _pick_free_port,
    _wait_cdp_ws_url,
    find_profile_browser,
    find_system_chrome,
)
from core.config import GATEWAYS_DIR
from core.muse_accounts import is_valid_aid

MUSE_WEB_LOGIN_URL = "https://muse.ai/"
ESSENTIAL_COOKIE_NAMES = ("hatch_sess",)
_EPHEMERAL_AUTH_COOKIES = frozenset({
    "hatch_csrf",
    "hatch_state",
    "hatch_nonce",
    "hatch_pkce",
    "hatch_verifier",
    "hatch_code_verifier",
})
_SESSION_TTL = 900.0
_PROFILE_RE = re.compile(r"^(pending-[a-f0-9]{32}|acc-[A-Za-z0-9][A-Za-z0-9._-]{0,63})$")

VISIBLE_WORKSPACE_JS = r"""
(function(){
  function vis(el){ return !!(el && el.offsetParent !== null); }
  function loginLabel(el){
    if (!vis(el)) return false;
    var t = String(el.innerText || el.getAttribute('aria-label') || '').trim();
    return /^(log in|sign in|登录|sign in to continue)$/i.test(t);
  }
  var loginVisible = !!(
    vis(document.querySelector('input[type="password"]'))
    || vis(document.querySelector('form[action*="login" i]'))
    || vis(document.querySelector('a[href*="login" i]'))
  );
  if (!loginVisible) {
    var nodes = document.querySelectorAll('button, a, h1, h2');
    for (var i = 0; i < nodes.length; i++) {
      if (loginLabel(nodes[i])) { loginVisible = true; break; }
    }
  }
  var composer = document.querySelector('textarea');
  var editable = document.querySelector('[contenteditable="true"], [role="textbox"]');
  var composerVisible = !!(
    (composer && composer.offsetParent !== null && !composer.disabled)
    || vis(editable)
  );
  return JSON.stringify({
    readyState: String(document.readyState || ''),
    loginVisible: loginVisible,
    composerVisible: composerVisible
  });
})()
"""


def _norm(path: str) -> str:
    return os.path.normcase(os.path.abspath(str(path or "").strip().strip('"')))


def personal_browser_roots() -> list[str]:
    roots: list[str] = []
    local = os.environ.get("LOCALAPPDATA", "")
    home = os.path.expanduser("~")
    for item in (
        os.path.join(local, "Google", "Chrome", "User Data") if local else "",
        os.path.join(local, "Microsoft", "Edge", "User Data") if local else "",
        os.path.join(home, "AppData", "Local", "Google", "Chrome", "User Data"),
        os.path.join(home, "AppData", "Local", "Microsoft", "Edge", "User Data"),
        os.path.join(home, ".config", "google-chrome"),
        os.path.join(home, ".config", "microsoft-edge"),
        os.path.join(home, "Library", "Application Support", "Google", "Chrome"),
        os.path.join(home, "Library", "Application Support", "Microsoft Edge"),
    ):
        if item:
            roots.append(_norm(item))
    return roots


def is_personal_browser_profile(path: str) -> bool:
    target = _norm(path)
    if not target:
        return True
    for root in personal_browser_roots():
        if target == root or target.startswith(root + os.sep):
            return True
    return False


def restrict_profile_dir(path: str) -> None:
    if not path:
        return
    os.makedirs(path, exist_ok=True)
    try:
        os.chmod(path, stat.S_IRWXU)
    except OSError:
        pass


def profiles_root() -> str:
    override = os.environ.get("PRISMGATE_MUSE_PROFILES", "").strip()
    if override:
        return override
    return os.path.join(GATEWAYS_DIR, "muse2api", "data", "web-profiles")


def extract_muse_cookies(cookies: list[dict[str, Any]] | None) -> tuple[dict[str, str], dict[str, int]]:
    """仅从 muse.ai 域提取会话 Cookie 与正整数过期时间，过滤临时握手项。"""
    jar: dict[str, str] = {}
    exp: dict[str, int] = {}
    for item in cookies or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        value = str(item.get("value") or "").strip()
        domain = str(item.get("domain") or "").strip().lower().lstrip(".")
        if not name or not value or name in _EPHEMERAL_AUTH_COOKIES:
            continue
        if domain != "muse.ai" and not domain.endswith(".muse.ai"):
            continue
        jar[name] = value
        raw_exp = item.get("expires")
        if isinstance(raw_exp, (int, float)) and not isinstance(raw_exp, bool) and raw_exp > 0:
            exp[name] = int(raw_exp)
    return jar, exp


def has_essential_muse_cookies(cookies: dict[str, str] | None) -> bool:
    if not isinstance(cookies, dict):
        return False
    return all(bool(str(cookies.get(name) or "").strip()) for name in ESSENTIAL_COOKIE_NAMES)


def _hash_value(val: str) -> str:
    return hashlib.sha256(val.encode("utf-8")).hexdigest() if val else ""


def _loopback_json(url: str, timeout: float = 1.5) -> Any:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _cdp_alive(port: int) -> bool:
    try:
        _loopback_json(f"http://127.0.0.1:{int(port)}/json/version", timeout=1.2)
        return True
    except Exception:
        return False


def inspect_visible_workspace(port: int) -> dict[str, Any]:
    """只读检查当前 Muse 标签页是否已进入工作区（绝不读取任何页面文本或凭证）。"""
    ws_url = _wait_cdp_ws_url(port, timeout=6.0)
    cdp = _SimpleCDPClient(ws_url, timeout=6.0)
    try:
        result = cdp.call(
            "Runtime.evaluate",
            {"expression": VISIBLE_WORKSPACE_JS, "returnByValue": True},
            timeout=6.0,
        )
        raw = ((result.get("result") or {}).get("value")) if isinstance(result, dict) else ""
        data = json.loads(raw) if isinstance(raw, str) and raw else {}
        return data if isinstance(data, dict) else {}
    finally:
        cdp.close()


class MuseWebLogin:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def start(self, account_id: str = "", label: str = "", headless: bool = False) -> dict[str, Any]:
        chrome = find_system_chrome()
        if not chrome:
            return {"ok": False, "error": "未找到 Chrome 或 Edge，无法打开 Muse 网页登录"}
        self._gc()
        wanted = str(account_id or "").strip()
        if wanted and not is_valid_aid(wanted):
            return {"ok": False, "error": "账号 ID 无效"}
        clean_label = str(label or "").strip()[:80]

        if not wanted:
            pending = self._pending_session()
            if pending:
                self._focus_session(pending)
                return {
                    "ok": True,
                    "session_id": pending["session_id"],
                    "status": "pending",
                    "account_id": "",
                    "reused": True,
                }

        profile_name = self._profile_name_for(wanted)
        existing = self._session_for_profile(profile_name)
        if existing:
            self._focus_session(existing)
            return {
                "ok": True,
                "session_id": existing["session_id"],
                "status": "pending",
                "account_id": wanted or str(existing.get("account_id") or ""),
                "reused": True,
            }

        root = profiles_root()
        profile = os.path.join(root, profile_name)
        if is_personal_browser_profile(profile):
            return {"ok": False, "error": "拒绝使用个人浏览器资料目录"}
        restrict_profile_dir(root)
        restrict_profile_dir(profile)

        alive, existing_port = find_profile_browser(profile)
        if alive and existing_port:
            session_id = uuid.uuid4().hex
            session = {
                "session_id": session_id,
                "proc": None,
                "port": existing_port,
                "profile": profile,
                "profile_name": profile_name,
                "account_id": wanted,
                "label": clean_label,
                "started_at": time.time(),
                "initial_sess_hash": "",
            }
            with self._lock:
                self._sessions[session_id] = session
            self._focus_session(session)
            return {
                "ok": True,
                "session_id": session_id,
                "status": "pending",
                "account_id": wanted,
                "reused": True,
            }

        return self._launch(chrome, profile, profile_name, wanted, clean_label, headless)

    def poll(self, session_id: str) -> dict[str, Any]:
        session = self._get(session_id)
        if not session:
            return {"ok": False, "error": "Muse 网页登录会话无效或已过期"}
        if not self._browser_alive(session):
            time.sleep(0.5)
            if not self._browser_alive(session):
                self.cancel(session_id)
                return {"ok": True, "status": "expired", "account_id": str(session.get("account_id") or "")}

        port = int(session["port"])
        try:
            raw_cookies = _cdp_collect_cookies(port)
        except Exception:
            return {"ok": True, "status": "pending", "account_id": str(session.get("account_id") or "")}

        cookies, expires = extract_muse_cookies(raw_cookies)
        if not has_essential_muse_cookies(cookies):
            return {"ok": True, "status": "pending", "account_id": str(session.get("account_id") or "")}

        try:
            visible = inspect_visible_workspace(port)
        except Exception:
            visible = {}
        composer_visible = bool(visible.get("composerVisible"))
        login_visible = bool(visible.get("loginVisible"))

        # 必须确认工作区输入框可见且未停留在登录页，避免验证码未填完或旧失效会话被提前捕获
        if not composer_visible or (login_visible and not composer_visible):
            return {"ok": True, "status": "pending", "account_id": str(session.get("account_id") or "")}

        return {
            "ok": True,
            "status": "captured",
            "cookies": cookies,
            "expires": expires,
            "account_id": str(session.get("account_id") or ""),
            "label": str(session.get("label") or ""),
        }

    def bind(self, session_id: str, account_id: str) -> dict[str, Any]:
        wanted = str(account_id or "").strip()
        if not is_valid_aid(wanted):
            return {"ok": False, "error": "账号 ID 无效"}
        session = self._pop(session_id)
        if not session:
            self._write_index(wanted, f"acc-{wanted}")
            return {"ok": True, "account_id": wanted}
        self._stop(session)
        source = str(session.get("profile") or "")
        target_name = f"acc-{wanted}"
        target = os.path.join(profiles_root(), target_name)
        if source and os.path.isdir(source) and os.path.abspath(source) != os.path.abspath(target):
            if os.path.isdir(target):
                shutil.rmtree(target, ignore_errors=True)
            try:
                os.replace(source, target)
            except OSError:
                target_name = os.path.basename(source)
        self._write_index(wanted, target_name if _PROFILE_RE.match(target_name) else f"acc-{wanted}")
        return {"ok": True, "account_id": wanted}

    def cancel(self, session_id: str) -> dict[str, Any]:
        session = self._pop(session_id)
        if session:
            self._stop(session)
            profile = str(session.get("profile") or "")
            name = str(session.get("profile_name") or "")
            if name.startswith("pending-") and profile and os.path.isdir(profile):
                shutil.rmtree(profile, ignore_errors=True)
        return {"ok": True, "status": "cancelled"}

    def cancel_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for session in sessions:
            self._stop(session)

    def forget_profile(self, account_id: str) -> None:
        wanted = str(account_id or "").strip()
        if not is_valid_aid(wanted):
            return
        profile_name = self._profile_name_for(wanted)
        session = self._session_for_profile(profile_name)
        if session:
            self._pop(str(session.get("session_id") or ""))
            self._stop(session)
        index = self._read_index()
        recorded = index.pop(wanted, None)
        self._save_index(index)
        for name in {f"acc-{wanted}", str(recorded or "")}:
            if name and _PROFILE_RE.match(name):
                path = os.path.join(profiles_root(), name)
                if os.path.isdir(path):
                    shutil.rmtree(path, ignore_errors=True)

    def has_profile(self, account_id: str) -> bool:
        wanted = str(account_id or "").strip()
        if not is_valid_aid(wanted):
            return False
        name = self._read_index().get(wanted) or f"acc-{wanted}"
        return bool(_PROFILE_RE.match(name)) and os.path.isdir(os.path.join(profiles_root(), name))

    def login_in_progress(self) -> bool:
        self._gc()
        with self._lock:
            return bool(self._sessions)

    def _launch(
        self,
        chrome: str,
        profile: str,
        profile_name: str,
        account_id: str,
        label: str,
        headless: bool,
    ) -> dict[str, Any]:
        port = _pick_free_port()
        cmd = [
            chrome,
            f"--user-data-dir={profile}",
            f"--remote-debugging-port={port}",
            "--remote-debugging-address=127.0.0.1",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-mode",
            "--disable-sync",
            "--remote-allow-origins=*",
        ]
        if headless:
            cmd.extend(["--headless=new", "--disable-gpu"])
        else:
            cmd.extend(["--new-window", "--window-position=80,80", "--window-size=1280,900"])
        cmd.append(MUSE_WEB_LOGIN_URL)
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            return {"ok": False, "error": "启动 Muse 网页登录浏览器失败"}
        try:
            _wait_cdp_ws_url(port, timeout=20.0, proc=proc)
        except Exception:
            self._stop({"proc": proc, "port": port})
            return {"ok": False, "error": "Muse 网页登录浏览器未就绪，请重试"}

        session_id = uuid.uuid4().hex
        session = {
            "session_id": session_id,
            "proc": proc,
            "port": port,
            "profile": profile,
            "profile_name": profile_name,
            "account_id": account_id,
            "label": label,
            "started_at": time.time(),
            "initial_sess_hash": "",
        }
        with self._lock:
            self._sessions[session_id] = session
        if not headless:
            self._focus_session(session)
        return {
            "ok": True,
            "session_id": session_id,
            "status": "pending",
            "account_id": account_id,
            "reused": False,
        }

    def _profile_name_for(self, account_id: str) -> str:
        if not account_id:
            return f"pending-{uuid.uuid4().hex}"
        recorded = self._read_index().get(account_id)
        if recorded and _PROFILE_RE.match(recorded):
            return recorded
        return f"acc-{account_id}"

    def _index_path(self) -> str:
        return os.path.join(profiles_root(), "index.json")

    def _read_index(self) -> dict[str, str]:
        path = self._index_path()
        try:
            with open(path, encoding="utf-8") as handle:
                data = json.load(handle)
            raw = data.get("accounts") if isinstance(data, dict) else None
            if not isinstance(raw, dict):
                return {}
            return {
                str(k): str(v)
                for k, v in raw.items()
                if is_valid_aid(str(k)) and _PROFILE_RE.match(str(v))
            }
        except Exception:
            return {}

    def _save_index(self, accounts: dict[str, str]) -> None:
        root = profiles_root()
        restrict_profile_dir(root)
        path = self._index_path()
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump({"accounts": accounts}, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(tmp, path)

    def _write_index(self, account_id: str, profile_name: str) -> None:
        if not is_valid_aid(account_id) or not _PROFILE_RE.match(profile_name):
            return
        index = self._read_index()
        index[account_id] = profile_name
        self._save_index(index)

    def _pending_session(self) -> dict[str, Any] | None:
        with self._lock:
            for session in self._sessions.values():
                if not str(session.get("account_id") or "") and self._browser_alive(session):
                    return dict(session)
        return None

    def _session_for_profile(self, profile_name: str) -> dict[str, Any] | None:
        with self._lock:
            for session in self._sessions.values():
                if str(session.get("profile_name") or "") == profile_name and self._browser_alive(session):
                    return dict(session)
        return None

    def _get(self, session_id: str) -> dict[str, Any] | None:
        self._gc()
        with self._lock:
            session = self._sessions.get(str(session_id or ""))
            return dict(session) if session else None

    def _pop(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._sessions.pop(str(session_id or ""), None)

    def _gc(self) -> None:
        now = time.time()
        stale: list[str] = []
        with self._lock:
            for sid, session in self._sessions.items():
                if now - float(session.get("started_at") or 0) > _SESSION_TTL:
                    stale.append(sid)
        for sid in stale:
            self.cancel(sid)

    def _browser_alive(self, session: dict[str, Any] | None) -> bool:
        if not session:
            return False
        proc = session.get("proc")
        if proc is not None and proc.poll() is None:
            return True
        profile = str(session.get("profile") or "")
        if profile:
            alive, port = find_profile_browser(profile)
            if alive:
                if port:
                    session["port"] = port
                return True
        port = int(session.get("port") or 0)
        return port > 0 and _cdp_alive(port)

    def _focus_session(self, session: dict[str, Any]) -> None:
        port = int(session.get("port") or 0)
        if port > 0:
            try:
                ws_url = _wait_cdp_ws_url(port, timeout=2.0)
                cdp = _SimpleCDPClient(ws_url, timeout=3.0)
                try:
                    cdp.call("Page.bringToFront", {}, timeout=3.0)
                finally:
                    cdp.close()
            except Exception:
                pass

    def _stop(self, session: dict[str, Any]) -> None:
        port = int(session.get("port") or 0)
        if port > 0:
            try:
                ws_url = _wait_cdp_ws_url(port, timeout=1.5)
                cdp = _SimpleCDPClient(ws_url, timeout=3.0)
                try:
                    cdp.call("Browser.close", {}, timeout=3.0)
                finally:
                    cdp.close()
            except Exception:
                pass
        proc = session.get("proc")
        if proc is None:
            time.sleep(0.5)
            return
        try:
            proc.wait(timeout=8)
            time.sleep(0.3)
            return
        except Exception:
            pass
        try:
            if os.name == "nt" and proc.pid:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=8,
                    check=False,
                )
            else:
                proc.terminate()
                proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


_MANAGER = MuseWebLogin()


def manager() -> MuseWebLogin:
    return _MANAGER
