"""离线桌面验收。使用真实管道、任务库及子密钥，禁止访问产品和历史数据。"""
import os

if os.environ.get("NODE_ENV") != "test":
    raise SystemExit(1)

import worker

worker.ARCHIVE = worker.HOME / "absent.db"
worker.running = lambda s: s["id"] == "flow2api" or (
    s["id"] == "vids2api" and not (worker.HOME / "offline").exists()
)
worker.model_catalog.list_service_models = lambda sid, *_: {
    "models": [{"id": "fixture" * 30 if sid == "flow2api" else "vid", "category": "video"}]
}
worker.accounts = lambda sid, *args: [] if sid == "flow2api" else [{"id": "fixture", "label": "test", "status": "ok", "enabled": True}]
worker.colab_status = lambda: {
    "id": "colab",
    "running": False,
    "account": {"total": 1, "ready": 1, "warn": 0, "disabled": 0, "state": "ok", "summary": "1/1 可用"},
}
worker.engine.proxy_chat_completions = lambda body, *_: (
    {"stream_iter": lambda: iter([b"data: [DONE]\n\n"])}
    if body.get("stream") else {"status": 200, "body": {"model": body["model"]}}
)
worker.engine.images_generations = worker.engine.create_task = lambda *_args, **_kwargs: {"status": 403, "body": {}}
worker.model_tester.run_model_test = lambda payload, *_: {
    "ok": True,
    "text": "测试响应: " + str(payload.get("prompt", "")),
    "images": [],
    "videos": [],
    "audios": [],
}
worker.log_manager.read_service_logs = lambda target, *_, **__: {
    "ok": True,
    "text": f"=== {target} 日志 ===\n[INFO] fixture ok",
}
worker.settings_backup.list_backups = lambda _sp: {"ok": True, "backups": []}
worker.settings_backup.create_backup = lambda _sp, _store, _payload: {"ok": True, "backup_id": "fixture001"}
worker.subprocess.Popen = lambda *_args, **_kwargs: None
worker.engine.list_tasks = lambda **kw: [dict(id='interrupted', status='failed', kind='video',
    model='muse', created_at=123, error='网关管理器已重启，任务中断：执行中断，上游结果未知')]
worker.serve()
