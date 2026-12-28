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
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

if __name__ == "__main__" or os.environ.get("NODE_ENV") == "test":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core import account_sync, admin_auth, analytics, api_keys, asset_store, layout, model_catalog, v1_gateway as engine
from core.config import APP_DIR, PROXY_URL, load_services
from core.grok_accounts import GrokAccounts
from core.muse_accounts import MuseAccounts
from core.product_credentials import POWERSHELL_EXE, grok_credentials, service_key

HOME = Path(os.environ["PRISMGATE_NEXT_HOME"])
ARCHIVE = Path(engine._TASK_DB_PATH)
engine._TASK_DB_PATH = DB = str(HOME / "tasks.db")
GOOGLE = {"flow2api", "flowmusic2api", "aistudio2api", "gemini2api", "vids2api"}
SERVICES = {s["id"]: s for s in load_services() if s["id"] in GOOGLE | {"grok2api", "muse2api"}}
catalog = list(SERVICES.values())
account_locks = {family: threading.Lock() for family in ("google", "muse2api", "grok2api")}
output_lock = threading.Lock()


def settings():
    path = Path(layout.location(APP_DIR, "settings.json"))
    return json.loads(path.read_text("utf-8-sig")) if path.exists() else {}


@lru_cache
def client(family):
    if family == "google":
        proxy = admin_auth.AdminProxyManager(APP_DIR, settings)
        return account_sync.AccountSyncManager(
            os.path.dirname(layout.location(APP_DIR, "account-profiles.json")), APP_DIR, PROXY_URL,
            lambda sid: proxy._ensure_session(sid).get("token", ""),
        )
    if family == "muse2api":
        return MuseAccounts(api_key_getter=lambda: service_key(family), workspace_dir=APP_DIR)
    raise ValueError("未知账号类型")


@lru_cache
def grok_client():
    grok = GrokAccounts()
    credentials = grok_credentials(settings(), True)
    if not credentials or not grok.dispatch("login", credentials).get("ok"):
        raise ValueError("无法验证 Grok 本机管理身份")
    return grok


def accounts(sid, op, args):
    aid = args.get("id", "")
    if sid in GOOGLE:
        google = client("google")
        if op == "accounts":
            return [dict(id=x["email"], label=x["email"], enabled=True,
                         status=x["gateways"][sid].get("state") or x.get("last_status"))
                    for x in google.list_state()["accounts"] if x.get("gateways", {}).get(sid, {}).get("enabled")]
        aid = str(aid).strip().lower()
        if not re.fullmatch(r"[^@\s]+@[^@\s]+", aid):
            raise ValueError("请填写有效邮箱")
        if op == "login" and args.get("add"):
            flags = {} if aid in google.list_emails() else {"sync_" + k: False for k in GOOGLE}
            if not google.upsert_account({**flags, "email": aid, "sync_" + sid: True})[0]:
                raise ValueError("保存账号失败")
        if aid not in {x["id"] for x in accounts(sid, "accounts", {})}:
            raise ValueError("请先在此插件添加账号")
        if op == "login" and google.open_login_browser(aid)[0]:
            return {"status": "请在独立浏览器登录，完成后同步当前插件"}
        if op == "sync":
            flags = {"interactive_flowmusic_retry": True} if sid == "flowmusic2api" else {}
            if google.sync_account(aid, only_targets={sid}, **flags)[0]:
                return True
        if op == "removeAccount" and google.upsert_account({"email": aid, "sync_" + sid: False})[0]:
            return True
        raise ValueError("操作失败，请检查浏览器登录状态")
    action_map = {
        "accounts": "list",
        "login": "web-login-start",
        "poll": "web-login-poll",
        "toggleAccount": "toggle" if sid == "grok2api" else "enable",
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
    result = (grok_client() if sid == "grok2api" else client(sid)).dispatch(action, payload)
    if not result.get("ok"):
        if sid == "grok2api":
            grok_client.cache_clear()
        raise ValueError("插件账号操作失败")
    if op == "accounts":
        return [dict(id=x["id"], label=x.get("label") or x.get("email") or str(x["id"]),
                     status=x.get("status"), enabled=x.get("enabled")) for x in result["accounts"]]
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


def handle(op, a):
    if op == "status":
        return [dict(id=s["id"], running=running(s)) for s in catalog]
    if op == "tasks":
        return tasks()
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
    svc = SERVICES[sid]
    if op == "models":
        return [dict(id=m["id"], category=m.get("category")) for m in
                model_catalog.list_service_models(sid, catalog, service_key)["models"]
                if not m["id"].lower().startswith("console/")]
    if op == "power":
        verb = {"start": "start_target", "stop": "stop_target"}[a["op"]]
        cmd = [POWERSHELL_EXE, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
               os.path.join(APP_DIR, svc[verb])]
        proc = subprocess.Popen(cmd, cwd=os.path.join(APP_DIR, svc["folder"]), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        if verb == "stop_target" and proc.wait(timeout=20):
            raise ValueError("停止插件失败")
        return True
    with account_locks["google" if sid in GOOGLE else sid]:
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
