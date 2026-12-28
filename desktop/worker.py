"""私有管道上的产品执行器。只接受后台构造的操作，不提供 HTTP 管理接口。"""
import base64
from contextlib import closing
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

if __name__ == "__main__" or os.environ.get("NODE_ENV") == "test":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core import (
    account_sync,
    admin_auth,
    analytics,
    api_keys,
    asset_store,
    colab_client,
    colab_studio,
    layout,
    log_manager,
    model_catalog,
    model_tester,
    settings_backup,
    v1_gateway as engine,
)
from core.config import APP_DIR, PROXY_URL, load_services
from core.grok_accounts import GrokAccounts
from core.muse_accounts import MuseAccounts
from core.product_credentials import POWERSHELL_EXE, grok_credentials, service_key
from core.settings_store import SettingsStore

HOME = Path(os.environ["PRISMGATE_NEXT_HOME"])
ARCHIVE = Path(engine._TASK_DB_PATH)
engine._TASK_DB_PATH = DB = str(HOME / "tasks.db")


def _load_builtin_manifests():
    products_dir = Path(__file__).resolve().parents[1] / "plugins"
    manifests = {}
    if products_dir.is_dir():
        for child in sorted(products_dir.iterdir()):
            mf = child / "prism-plugin.json"
            if mf.is_file():
                data = json.loads(mf.read_text("utf-8"))
                sid = data.get("service") or (data["id"] + "2api")
                manifests[sid] = data
    return manifests


MANIFESTS = _load_builtin_manifests()
GOOGLE = {sid for sid, m in MANIFESTS.items() if m.get("accountDriver", "google") == "google"}
SERVICE_DRIVER = {sid: m.get("accountDriver", "google") for sid, m in MANIFESTS.items()}
SERVICES = {s["id"]: s for s in load_services() if s["id"] in MANIFESTS}
catalog = list(SERVICES.values())
account_locks = {driver: threading.Lock() for driver in set(SERVICE_DRIVER.values()) | {"google", "grok", "muse"}}
output_lock = threading.Lock()
_account_summary_cache = {}
_account_summary_lock = threading.Lock()
_SUMMARY_TTL_SEC = 15.0


def settings_path():
    return layout.location(APP_DIR, "settings.json")


def settings():
    path = Path(settings_path())
    return json.loads(path.read_text("utf-8-sig")) if path.exists() else {}


@lru_cache
def client(family):
    if family == "google":
        proxy = admin_auth.AdminProxyManager(APP_DIR, settings)
        return account_sync.AccountSyncManager(
            os.path.dirname(layout.location(APP_DIR, "account-profiles.json")), APP_DIR, PROXY_URL,
            lambda sid: proxy._ensure_session(sid).get("token", ""),
        )
    if family in ("muse", "muse2api"):
        return MuseAccounts(api_key_getter=lambda: service_key("muse2api"), workspace_dir=APP_DIR)
    raise ValueError("未知账号类型")


@lru_cache
def grok_client():
    grok = GrokAccounts()
    credentials = grok_credentials(settings(), True)
    if not credentials or not grok.dispatch("login", credentials).get("ok"):
        raise ValueError("无法验证 Grok 本机管理身份")
    return grok


@lru_cache
def colab_mgr():
    mgr = colab_client.ColabClient(APP_DIR, APP_DIR, PROXY_URL)
    colab_studio.set_colab_client(mgr)
    return mgr


def colab_status():
    try:
        st = colab_mgr().get_fast_state()
    except Exception:
        return dict(
            id="colab",
            running=False,
            account=dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="待检测"),
        )
    installed = bool(st.get("installed"))
    accs = st.get("accounts") or []
    items = [dict(id=x["email"], label=x["email"], enabled=True, status="ok" if x.get("authenticated") else "warn") for x in accs]
    if not installed:
        acc_sum = dict(total=0, ready=0, warn=0, disabled=0, state="warn", summary="未安装 CLI")
    else:
        acc_sum = _summarize_account_list(items)
    return dict(id="colab", running=bool(installed and st.get("authenticated")), account=acc_sum)


def _invalidate_account_summary(sid=None):
    with _account_summary_lock:
        if sid is None:
            _account_summary_cache.clear()
        else:
            _account_summary_cache.pop(sid, None)


def _summarize_account_list(items):
    total = len(items)
    if total == 0:
        return dict(total=0, ready=0, warn=0, disabled=0, state="missing", summary="未登录")
    ready = 0
    warn = 0
    disabled = 0
    for x in items:
        if x.get("enabled") is False:
            disabled += 1
            continue
        st = str(x.get("status") or "").lower()
        if st in ("ok", "active", "ready", "valid", "healthy", "success", ""):
            ready += 1
        else:
            warn += 1
    if warn > 0:
        state = "warn"
        summary = f"{ready}/{total} 可用 · {warn} 需处理"
    elif ready > 0:
        state = "ok"
        summary = f"{ready}/{total} 可用"
    else:
        state = "warn"
        summary = f"0/{total} 可用"
    return dict(total=total, ready=ready, warn=warn, disabled=disabled, state=state, summary=summary)


def account_summary(sid, is_running):
    now = time.monotonic()
    with _account_summary_lock:
        cached = _account_summary_cache.get(sid)
        if cached and now - cached[0] < _SUMMARY_TTL_SEC:
            return cached[1]
    driver = SERVICE_DRIVER.get(sid, "google")
    if driver != "google" and not is_running:
        return dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="服务未运行")
    try:
        with account_locks[driver]:
            items = accounts(sid, "accounts", {})
        result = _summarize_account_list(items)
    except Exception:
        result = dict(total=0, ready=0, warn=0, disabled=0, state="unknown", summary="待检测")
    with _account_summary_lock:
        _account_summary_cache[sid] = (now, result)
    return result


def accounts(sid, op, args):
    aid = args.get("id", "")
    driver = SERVICE_DRIVER.get(sid, "google" if sid in GOOGLE else sid)
    if driver == "colab":
        mgr = colab_mgr()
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
        aid = str(aid).strip().lower()
        if op == "login":
            if aid and not re.fullmatch(r"[^@\s]+@[^@\s]+", aid):
                raise ValueError("请填写有效邮箱")
            ok, msg, url = mgr.start_login(aid)
            if not ok:
                raise ValueError(msg or "启动 Colab 授权失败")
            return {"status": "pending_code", "url": url or "", "message": msg or "请完成授权后粘贴授权码", "id": aid}
        if op == "submitCode":
            code = str(args.get("code") or "").strip()
            if not code:
                raise ValueError("请填写授权码")
            ok, msg = mgr.submit_auth_code(code, aid)
            if not ok:
                raise ValueError(msg or "提交 Colab 授权码失败")
            _invalidate_account_summary("colab")
            return True
        if op == "sync":
            mgr.refresh_status(force=True, email=aid)
            _invalidate_account_summary("colab")
            return True
        if op == "removeAccount":
            ok, msg = mgr.logout(aid)
            if not ok:
                raise ValueError(msg or "移除 Colab 账号失败")
            _invalidate_account_summary("colab")
            return True
        raise ValueError("不支持的 Colab 账号操作")
    if driver == "google":
        google = client("google")
        if op == "accounts":
            out = []
            for x in google.list_state()["accounts"]:
                gw = x.get("gateways", {}).get(sid, {})
                if not gw.get("enabled"):
                    continue
                st = gw.get("state")
                if not st or st == "unknown":
                    st = "warn" if gw.get("needs_action") else (gw.get("sync_status") or x.get("last_status") or "unknown")
                out.append(dict(id=x["email"], label=x["email"], enabled=True, status=st))
            return out
        aid = str(aid).strip().lower()
        if not re.fullmatch(r"[^@\s]+@[^@\s]+", aid):
            raise ValueError("请填写有效邮箱")
        if op == "login" and args.get("add"):
            flags = {} if aid in google.list_emails() else {"sync_" + k: False for k in GOOGLE}
            if not google.upsert_account({**flags, "email": aid, "sync_" + sid: True})[0]:
                raise ValueError("保存账号失败")
            _invalidate_account_summary(sid)
        if aid not in {x["id"] for x in accounts(sid, "accounts", {})}:
            raise ValueError("请先在此插件添加账号")
        if op == "login" and google.open_login_browser(aid)[0]:
            return {"status": "请在独立浏览器登录，完成后同步当前插件"}
        if op == "sync":
            flags = {"interactive_flowmusic_retry": True} if sid == "flowmusic2api" else {}
            if google.sync_account(aid, only_targets={sid}, **flags)[0]:
                _invalidate_account_summary(sid)
                return True
        if op == "removeAccount" and google.upsert_account({"email": aid, "sync_" + sid: False})[0]:
            _invalidate_account_summary(sid)
            return True
        raise ValueError("操作失败，请检查浏览器登录状态")
    action_map = {
        "accounts": "list",
        "login": "web-login-start",
        "poll": "web-login-poll",
        "toggleAccount": "toggle" if driver == "grok" else "enable",
        "removeAccount": "delete",
    }
    action = action_map[op]
    if op == "poll":
        payload = {"session_id": args["sid"]}
    elif op == "toggleAccount":
        payload = {"id": aid, "enabled": bool(args.get("enabled"))}
    elif aid:
        payload = {"id": aid}
    else:
        payload = {}
    result = (grok_client() if driver == "grok" else client(driver)).dispatch(action, payload)
    if not result.get("ok"):
        if driver == "grok":
            grok_client.cache_clear()
        raise ValueError("插件账号操作失败")
    if op == "accounts":
        return [dict(id=x["id"], label=x.get("label") or x.get("email") or str(x["id"]),
                     status=x.get("status"), enabled=x.get("enabled")) for x in result["accounts"]]
    _invalidate_account_summary(sid)
    if op in ("toggleAccount", "removeAccount"):
        return True
    return dict(status=result.get("status", "pending"), sid=result.get("session_id"))


def running(svc):
    try:
        with socket.create_connection(("127.0.0.1", svc["port"]), timeout=0.25):
            return True
    except OSError:
        return False


def task_row(t, archived=False):
    from core.task_history import classify_task_outcome

    uncertain = t.get("pending_confirmation") or t.get("outcome_unknown")
    if t["status"] == "failed":
        uncertain = uncertain or classify_task_outcome(t).get("outcome_unknown")
    return dict(id=t["id"], kind=t["kind"], status=t["status"], model=t["model"],
                created=t["created_at"], archived=archived, uncertain=bool(uncertain))


def tasks():
    rows = [task_row(t) for t in engine.list_tasks(summary=True)]
    if ARCHIVE.exists():
        with closing(sqlite3.connect(ARCHIVE.as_uri() + "?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            rows.extend(task_row(dict(row), archived=True) for row in conn.execute(
                "SELECT id,kind,status,model,created_at,error FROM v1_tasks ORDER BY created_at DESC LIMIT 50"))
    return sorted(rows, key=lambda x: x["created"], reverse=True)[:50]


def task_detail(task_id):
    row = engine._lookup_task(task_id)
    archived = False
    if not row and ARCHIVE.exists():
        with closing(sqlite3.connect(ARCHIVE.as_uri() + "?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            rec = conn.execute("SELECT * FROM v1_tasks WHERE id=?", (task_id,)).fetchone()
            if rec:
                row = dict(rec)
                archived = True
    if not row:
        raise ValueError("找不到该任务")
    media = row.get("media")
    if isinstance(media, str):
        try:
            media = json.loads(media)
        except Exception:
            media = {}
    media = media if isinstance(media, dict) else {}
    return dict(
        id=row.get("id"),
        kind=row.get("kind"),
        status=row.get("status"),
        model=row.get("model"),
        prompt=row.get("prompt") or "",
        error=row.get("error") or "",
        created=row.get("created_at"),
        archived=archived,
        images=list(media.get("images") or []),
        videos=list(media.get("videos") or []),
        audios=list(media.get("audios") or []),
    )


def _power_service(svc, op):
    verb = {"start": "start_target", "stop": "stop_target"}[op]
    cmd = [POWERSHELL_EXE, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
           os.path.join(APP_DIR, svc[verb])]
    proc = subprocess.Popen(cmd, cwd=os.path.join(APP_DIR, svc["folder"]), stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    if verb == "stop_target" and proc.wait(timeout=20):
        raise ValueError("停止插件失败")
    _invalidate_account_summary(svc["id"])
    return True


def handle(op, a):
    if op == "status":
        items = []
        for s in catalog:
            is_run = running(s)
            items.append(dict(id=s["id"], running=is_run, account=account_summary(s["id"], is_run)))
        if "colab" in MANIFESTS:
            items.append(colab_status())
        return items
    if op == "tasks":
        return tasks()
    if op == "taskDetail":
        return task_detail(a["id"])
    if op == "cancel":
        if not engine.cancel_task(a["id"])[0]:
            raise ValueError("任务无法取消")
        return True
    if op == "usage":
        data = analytics.get_task_analytics(DB, days=30)
        return dict(summary=data["summary"]["last_30d"], kinds=data["by_kind"])
    if op == "keys":
        return [dict(id=k["id"], name=k["name"], prefix=k["key_prefix"], revoked=k["revoked"])
                for k in api_keys.list_keys(DB)]
    if op == "issueKey":
        name = str(a["name"]).strip()
        if not 0 < len(name) <= 64:
            raise ValueError("请输入客户端名称，最多 64 个字符")
        return api_keys.create_key(DB, name=name)["api_key"]
    if op == "revoke":
        return api_keys.revoke_key(DB, a["id"])
    if op == "verify":
        key = api_keys.verify_key(DB, a["token"])
        return api_keys.principal_for_subkey(key["id"]) if key else None
    if op == "asset":
        root = engine._task_assets_dir()
        if not asset_store.check_reuse_eligibility(root, DB, a["id"], a["principal"])["eligible"]:
            return None
        found = asset_store.resolve_asset_path(root, DB, a["id"])
        return [str(found[0]), found[1]] if found else None
    if op == "logs":
        target = str(a.get("service") or "manager")
        return log_manager.read_service_logs(target, catalog, APP_DIR, max_lines=160)
    if op == "backups":
        return settings_backup.list_backups(settings_path())
    if op == "createBackup":
        sp = settings_path()
        store = SettingsStore(sp)
        store.load()
        return settings_backup.create_backup(sp, store, {})
    if op == "powerAll":
        verb = a.get("op")
        if verb not in ("start", "stop"):
            raise ValueError("操作无效")
        for s in catalog:
            is_run = running(s)
            if (verb == "start" and not is_run) or (verb == "stop" and is_run):
                try:
                    _power_service(s, verb)
                except Exception:
                    pass
        return True
    if op == "clientUsage":
        days = max(1, min(365, int(a["days"])))
        with closing(sqlite3.connect(DB)) as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) FROM v1_tasks WHERE owner_principal=? AND created_at >= "
                "strftime('%s','now') - ? GROUP BY status", (a["principal"], days * 86400)
            ).fetchall()
        return {"days": days, "summary": {**dict(rows), "total": sum(n for _, n in rows)}}
    if op == "clientCancel":
        task = engine._lookup_task(a["task"])
        if not task or task.get("owner_principal") != a["principal"]:
            return {"status": 404, "body": {"error": "找不到任务"}}
        ok, _ = engine.cancel_task(a["task"])
        return {"status": 200 if ok else 409, "body": {"ok": ok, "cancel_scope": "local"}}
    if op == "execute":
        if "colab" in MANIFESTS:
            try:
                colab_mgr()
            except Exception:
                pass
        engine.set_public_base_url_getter(lambda: "http://127.0.0.1:" + str(a["port"]))
        kind = a["kind"]
        if "task" in a:
            task = engine._lookup_task(a["task"])
            if not task or task.get("owner_principal") != a["principal"] or task["kind"] != kind:
                return {"status": 404, "body": {"error": "找不到任务"}}
            return {"status": 200, "body": engine.get_task(a["task"], kind)}
        if kind == "speech":
            result = engine.audio_speech(a["body"], catalog, service_key, principal=a["principal"])
            if "raw_bytes" in result:
                result["audio"] = base64.b64encode(result.pop("raw_bytes")).decode("ascii")
            return result
        if kind == "transcribe":
            body = a["body"]
            try:
                audio = base64.b64decode(body.get("file", ""), validate=True)
            except (TypeError, ValueError):
                return {"status": 400, "body": {"error": "音频编码无效"}}
            return engine.audio_transcriptions(audio, str(body.get("content_type", "audio/mpeg")),
                                               body["model"], str(body.get("prompt", "")), catalog, service_key)
        if kind == "chat":
            return engine.proxy_chat_completions(a["body"], catalog, service_key)
        if kind == "generate":
            return engine.images_generations(a["body"], catalog, service_key)
        return engine.create_task(kind, a["body"], catalog, service_key, principal=a["principal"],
                                  idempotency_key=a["requestId"])
    sid = a["service"]
    if sid == "colab":
        if op == "models":
            return [
                dict(id=m["id"].removeprefix("colab/"), category=m.get("category") or "audio")
                for m in colab_studio.list_virtual_models()
            ]
        if op == "power":
            mgr = colab_mgr()
            if a["op"] == "stop":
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
            _invalidate_account_summary("colab")
            return True
        if op == "testModel":
            raise ValueError("Colab 开源算力模型请通过任务接口或路由预检调用")
        with account_locks.setdefault("colab", threading.Lock()):
            return accounts(sid, op, a)
    svc = SERVICES[sid]
    if op == "models":
        return [dict(id=m["id"], category=m.get("category")) for m in
                model_catalog.list_service_models(sid, catalog, service_key)["models"]
                if not m["id"].lower().startswith("console/")]
    if op == "testModel":
        t0 = time.monotonic()
        res = model_tester.run_model_test(
            {"service_id": sid, "model": a.get("model", ""), "prompt": a.get("prompt", "")},
            catalog,
            service_key,
        )
        res["elapsed_ms"] = int((time.monotonic() - t0) * 1000)
        return res
    if op == "power":
        return _power_service(svc, a["op"])
    driver = SERVICE_DRIVER.get(sid, "google" if sid in GOOGLE else sid)
    with account_locks[driver]:
        return accounts(sid, op, a)


def serve():
    pipe = sys.stdout.buffer
    sys.stdout = sys.stderr

    def run(msg):
        def send(**data):
            line = json.dumps(dict(id=msg["id"], **data), ensure_ascii=True).encode() + b"\n"
            with output_lock:
                pipe.write(line)
                pipe.flush()
        try:
            value = handle(msg["action"], msg["args"])
            if msg["action"] == "execute" and value.get("stream_iter"):
                for chunk in value["stream_iter"]():
                    send(chunk=base64.b64encode(chunk).decode())
                value = None
            send(value=value)
        except Exception as exc:
            send(error=str(exc) if type(exc) is ValueError and re.match("[一-龥]", str(exc)) else "产品执行失败")
    engine._init_task_db()
    with ThreadPoolExecutor(max_workers=12) as pool:
        for line in sys.stdin.buffer:
            pool.submit(run, json.loads(line))


if __name__ == "__main__":
    serve()
