"""私有管道上的插件宿主执行器。

宿主自身不包含任何具体产品实现（Google / Colab / Grok / Muse 等），
启动时动态扫描根目录 `plugins/*/prism-plugin.json` 并加载各插件包声明的 `entry` 驱动。
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import threading

if __name__ == "__main__" or os.environ.get("NODE_ENV") == "test":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from core import (
    analytics,
    api_keys,
    asset_store,
    layout,
    log_manager,
    settings_backup,
    v1_gateway as engine,
)
from core.config import APP_DIR, PROXY_URL, load_services
from core.product_credentials import service_key
from core.settings_store import SettingsStore
from plugins._shared.protocol import BasePluginDriver, PluginContext, summarize_accounts

HOME = Path(os.environ["PRISMGATE_NEXT_HOME"])
ARCHIVE = Path(engine._TASK_DB_PATH)
engine._TASK_DB_PATH = DB = str(HOME / "tasks.db")

_PLUGINS_ROOT = Path(__file__).resolve().parents[1] / "plugins"
_locks_guard = threading.Lock()
_driver_locks: dict[str, threading.Lock] = {}
output_lock = threading.Lock()
shared_state: dict[str, object] = {}


def settings_path() -> str:
    return layout.location(APP_DIR, "settings.json")


def settings() -> dict:
    path = Path(settings_path())
    return json.loads(path.read_text("utf-8-sig")) if path.exists() else {}


def get_lock(key: str) -> threading.Lock:
    with _locks_guard:
        lock = _driver_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _driver_locks[key] = lock
        return lock


def _load_builtin_manifests() -> dict[str, tuple[Path, dict]]:
    discovered: dict[str, tuple[Path, dict]] = {}
    if _PLUGINS_ROOT.is_dir():
        for child in sorted(_PLUGINS_ROOT.iterdir()):
            if not child.is_dir() or child.name.startswith("_"):
                continue
            mf = child / "prism-plugin.json"
            if not mf.is_file():
                continue
            data = json.loads(mf.read_text("utf-8"))
            sid = data.get("service") or (data["id"] + "2api")
            discovered[sid] = (child, data)
    return discovered


def _load_driver(plugin_dir: Path, manifest: dict, ctx: PluginContext) -> BasePluginDriver:
    entry = manifest.get("entry") or "driver.py"
    entry_path = (plugin_dir / entry).resolve()
    if plugin_dir.resolve() not in entry_path.parents or not entry_path.is_file():
        raise ValueError(f"插件 {manifest.get('id')} 缺少合法驱动入口 {entry}")
    mod_name = f"prismgate_plugin_{manifest['id'].replace('-', '_')}"
    spec = importlib.util.spec_from_file_location(mod_name, entry_path)
    if spec is None or spec.loader is None:
        raise ValueError(f"无法加载插件驱动 {manifest.get('id')}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    factory = getattr(mod, "create_driver", None)
    if not callable(factory):
        raise ValueError(f"插件驱动 {manifest.get('id')} 缺少 create_driver(ctx)")
    return factory(ctx)


_RAW_PLUGINS = _load_builtin_manifests()
MANIFESTS = {sid: data for sid, (_, data) in _RAW_PLUGINS.items()}
SERVICES = {s["id"]: s for s in load_services() if s["id"] in MANIFESTS}
catalog = list(SERVICES.values())
DRIVERS: dict[str, BasePluginDriver] = {}

for _sid, (_pdir, _manifest) in _RAW_PLUGINS.items():
    _ctx = PluginContext(
        app_dir=APP_DIR,
        proxy_url=PROXY_URL,
        manifest=_manifest,
        service=SERVICES.get(_sid),
        catalog=catalog,
        all_manifests=MANIFESTS,
        load_settings=settings,
        get_lock=get_lock,
        shared_state=shared_state,
    )
    DRIVERS[_sid] = _load_driver(_pdir, _manifest, _ctx)


def get_driver(sid: str) -> BasePluginDriver:
    driver = DRIVERS.get(sid)
    if driver is None:
        raise ValueError(f"未找到产品插件驱动：{sid}")
    return driver


def accounts(sid: str, op: str, args: dict):
    driver = get_driver(sid)
    with get_lock(driver.lock_key):
        return driver.accounts(op, args)


def task_row(t, archived=False):
    from core.task_history import classify_task_outcome

    uncertain = t.get("pending_confirmation") or t.get("outcome_unknown")
    if t["status"] == "failed":
        uncertain = uncertain or classify_task_outcome(t).get("outcome_unknown")
    return dict(
        id=t["id"],
        kind=t["kind"],
        status=t["status"],
        model=t["model"],
        created=t["created_at"],
        archived=archived,
        uncertain=bool(uncertain),
    )


def tasks():
    rows = [task_row(t) for t in engine.list_tasks(summary=True)]
    if ARCHIVE.exists():
        with closing(sqlite3.connect(ARCHIVE.as_uri() + "?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            rows.extend(
                task_row(dict(row), archived=True)
                for row in conn.execute(
                    "SELECT id,kind,status,model,created_at,error FROM v1_tasks ORDER BY created_at DESC LIMIT 50"
                )
            )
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


def handle(op, a):
    if op == "status":
        return [driver.status() for driver in DRIVERS.values()]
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
        return [
            dict(id=k["id"], name=k["name"], prefix=k["key_prefix"], revoked=k["revoked"])
            for k in api_keys.list_keys(DB)
        ]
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
        for driver in DRIVERS.values():
            if not driver.ctx.service:
                continue
            is_run = driver.is_running()
            if (verb == "start" and not is_run) or (verb == "stop" and is_run):
                try:
                    driver.power(verb)
                except Exception:
                    pass
        return True
    if op == "clientUsage":
        days = max(1, min(365, int(a["days"])))
        with closing(sqlite3.connect(DB)) as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) FROM v1_tasks WHERE owner_principal=? AND created_at >= "
                "strftime('%s','now') - ? GROUP BY status",
                (a["principal"], days * 86400),
            ).fetchall()
        return {"days": days, "summary": {**dict(rows), "total": sum(n for _, n in rows)}}
    if op == "clientCancel":
        task = engine._lookup_task(a["task"])
        if not task or task.get("owner_principal") != a["principal"]:
            return {"status": 404, "body": {"error": "找不到任务"}}
        ok, _ = engine.cancel_task(a["task"])
        return {"status": 200 if ok else 409, "body": {"ok": ok, "cancel_scope": "local"}}
    if op == "execute":
        for driver in DRIVERS.values():
            driver.prepare_execute()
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
            return engine.audio_transcriptions(
                audio,
                str(body.get("content_type", "audio/mpeg")),
                body["model"],
                str(body.get("prompt", "")),
                catalog,
                service_key,
            )
        if kind == "chat":
            return engine.proxy_chat_completions(a["body"], catalog, service_key)
        if kind == "generate":
            return engine.images_generations(a["body"], catalog, service_key)
        return engine.create_task(
            kind,
            a["body"],
            catalog,
            service_key,
            principal=a["principal"],
            idempotency_key=a["requestId"],
        )

    driver = get_driver(a["service"])
    if op == "models":
        return driver.models()
    if op == "testModel":
        return driver.test_model(a.get("model", ""), a.get("prompt", ""))
    if op == "power":
        return driver.power(a["op"])
    with get_lock(driver.lock_key):
        return driver.accounts(op, a)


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
            if msg["action"] == "execute" and isinstance(value, dict) and value.get("stream_iter"):
                for chunk in value["stream_iter"]():
                    send(chunk=base64.b64encode(chunk).decode())
                value = None
            send(value=value)
        except Exception as exc:
            send(
                error=str(exc)
                if type(exc) is ValueError and re.match("[一-龥]", str(exc))
                else "产品执行失败"
            )

    engine._init_task_db()
    with ThreadPoolExecutor(max_workers=12) as pool:
        for line in sys.stdin.buffer:
            pool.submit(run, json.loads(line))


if __name__ == "__main__":
    serve()
